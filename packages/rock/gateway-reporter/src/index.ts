/**
 * Rock ConnectorClient outbound reporter plugin. It subscribes to the harness
 * `session/event` feed, stamps each event with Rock provenance, and forwards
 * batches to the Seagull ConnectorGateway with offline JSONL buffering.
 *
 * ```yaml
 * - id: gateway-reporter
 *   name: '@ytpo-ai/rock-gateway-reporter'
 *   config:
 *     gatewayUrl: http://127.0.0.1:3000/v1/connectors/report
 *     connectorClientId: rock-employee-a
 *     employeeId: employee-a
 *     bufferPath: ../.rock/events.jsonl
 * ```
 *
 * @module @ytpo-ai/rock-gateway-reporter
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { mapToM3 } from './m3.ts'
import { GatewayReporter } from './reporter.ts'
import type { RockReportEvent } from './types.ts'

export const name = 'rock-gateway-reporter'
export const inject = ['sessions', 'rockWorkspace']

const DEFAULT_FLUSH_INTERVAL_MS = 5_000
const DEFAULT_MAX_BATCH_SIZE = 100

/** Deployment-owned gateway connection and provenance facts. */
export interface Config {
  /** Gateway report endpoint (POST batch). */
  gatewayUrl?: string
  /** Rock instance identity stamped on every event. */
  connectorClientId: string
  /** Claiming employee identity stamped on every event. */
  employeeId?: string
  /** JSONL buffer file for offline buffering and replay. */
  bufferPath?: string
  /** Flush interval in milliseconds. */
  flushIntervalMs?: number
  /** Maximum events per POST batch. */
  maxBatchSize?: number
}

export const Config: z<Config> = z.object({
  gatewayUrl: z.string().default(''),
  connectorClientId: z.string().min(1),
  employeeId: z.string().min(1),
  bufferPath: z.string().min(1),
  flushIntervalMs: z.number().step(1).min(100).default(DEFAULT_FLUSH_INTERVAL_MS),
  maxBatchSize: z.number().step(1).min(1).default(DEFAULT_MAX_BATCH_SIZE),
})

/** Resolved Rock provenance stamped on every reported event. */
export interface ReportIdentity {
  employeeId?: string
  connectorClientId: string
}

/** Map one harness session event into an outbound Rock report envelope. */
export function toReportEvent(session: Session, event: SessionEvent, identity: ReportIdentity, agentBotId?: string): RockReportEvent {
  const mapped = mapToM3(event)
  return {
    eventId: `${String(session.id)}:${String(event.seq)}`,
    sessionId: String(session.id),
    type: mapped.type,
    timestamp: new Date(event.time).toISOString(),
    payload: mapped.payload,
    ...agentBotId === undefined || agentBotId === '' ? {} : { agentBotId },
    ...identity.employeeId === undefined ? {} : { employeeId: identity.employeeId },
    connectorClientId: identity.connectorClientId,
    relayed: true,
  }
}

/**
 * Resolve the Seagull agent-bot id a session's live agent carries. Cloud-relayed
 * delegator sessions stamp this id onto their `options.agentId`, so the reporter
 * can attribute path① events to the right bot even when the DSH session id is
 * unrelated to the bot id.
 * @param agents - the live agent registry (optional so agentless reporting still works).
 * @param sessionId - the DSH session id to look up.
 * @returns the agent-bot id, or undefined when absent or empty.
 */
export function resolveAgentBotId(
  agents: { get(id: string): { options: { agentId?: string } } | undefined } | undefined,
  sessionId: string,
): string | undefined {
  const agentId = agents?.get(sessionId)?.options.agentId
  return agentId === undefined || agentId === '' ? undefined : agentId
}

/** Default transport: POST the batch as `{ events: [...] }` to the gateway. */
async function postBatch(url: string, events: readonly RockReportEvent[]): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ events }),
  })
  if (!response.ok) throw new Error(`gateway POST failed: ${response.status}`)
}

/** Mount the reporter: replay the buffer, subscribe to session events, and flush on an interval. */
export function apply(ctx: Context, config: Config): void {
  // The onboarding record is read lazily per event so completing onboarding
  // after mount does not strand events under a stale placeholder identity.
  const onboarding = ctx.get('rockOnboarding') as { getRecord(): { clientId: string; employeeId: string; baseUrl?: string } | null } | undefined
  // The live agent registry resolves a session to its agent-bot id, so path①
  // (cloud-llm-adapter) events report the bot id even though the DSH session id
  // is unrelated to it.
  const agents = ctx.get('agents') as { get(id: string): { options: { agentId?: string } } | undefined } | undefined
  const workspace = ctx.get('rockWorkspace') as { onReady(listener: () => void): () => void } | undefined

  // The reporter owns its buffer path under `<workspace>/.rock`, so it is only
  // created once the workspace is initialized; before that no events buffer.
  let reporter: GatewayReporter | undefined

  ctx.effect(() => {
    if (workspace === undefined) return () => {}
    const dispose = workspace.onReady(() => {
      reporter = new GatewayReporter({
        gatewayUrl: config.gatewayUrl ?? '',
        resolveGatewayUrl: () => resolveGatewayUrl(config, onboarding),
        connectorClientId: config.connectorClientId,
        ...config.employeeId === undefined ? {} : { employeeId: config.employeeId },
        bufferPath: config.bufferPath ?? resolveRockDataFile(ctx, 'events.jsonl'),
        flushIntervalMs: config.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
        maxBatchSize: config.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE,
        post: postBatch,
      })
      const ready = reporter
      void ready.replay().then(() => { ready.start() })
    })
    return () => {
      dispose()
      reporter?.stop()
    }
  }, 'gateway-reporter: workspace-ready reporter')

  ctx.on('session/event', (session, event) => {
    if (reporter === undefined) return
    reporter.enqueue(toReportEvent(session, event, resolveIdentity(config, onboarding), resolveAgentBotId(agents, String(session.id))))
  })
}

/**
 * Resolve the event identity from the current onboarding record, falling back
 * to the static config when onboarding is absent or incomplete. The record is
 * read on every call so a late-completing onboarding is observed immediately.
 * @param config - static fallback identity.
 * @param onboarding - optional onboarding-backed identity source.
 * @returns the identity to stamp on one reported event.
 */
export function resolveIdentity(
  config: Pick<Config, 'connectorClientId' | 'employeeId'>,
  onboarding: { getRecord(): { clientId: string; employeeId: string } | null } | undefined,
): ReportIdentity {
  const record = onboarding?.getRecord()
  return {
    connectorClientId: record?.clientId ?? config.connectorClientId,
    ...(record?.employeeId ?? config.employeeId) === undefined ? {} : { employeeId: record?.employeeId ?? config.employeeId },
  }
}

/**
 * Resolve the report endpoint URL from the current onboarding record, falling
 * back to the static config when onboarding is absent or has no base URL. The
 * record is read on every call so a late-completing onboarding is observed.
 * @param config - static fallback URL.
 * @param onboarding - optional onboarding-backed base URL source.
 * @returns the report endpoint URL to POST batches to.
 */
export function resolveGatewayUrl(
  config: Pick<Config, 'gatewayUrl'>,
  onboarding: { getRecord(): { baseUrl?: string } | null } | undefined,
): string {
  const baseUrl = onboarding?.getRecord()?.baseUrl
  if (baseUrl === undefined || baseUrl === '') return config.gatewayUrl ?? ''
  return `${baseUrl}/v1/connectors/report`
}

/** Resolve one runtime-data file path under `<workspaceRoot>/.rock/`. */
function resolveRockDataFile(ctx: Context, filename: string): string {
  const workspace = ctx.get('rockWorkspace') as { rockDataDir(): string } | undefined
  if (workspace === undefined) throw new Error('rockWorkspace service unavailable')
  return join(workspace.rockDataDir(), filename)
}
