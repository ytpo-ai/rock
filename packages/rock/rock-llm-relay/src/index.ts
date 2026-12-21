/**
 * Rock ConnectorClient LLM relay plugin (D-034). It mounts a loopback
 * OpenAI-compatible endpoint so external tools route their LLM calls through
 * Rock, which stamps each forwarded request with provenance and forwards it to
 * the Seagull cloud LLM Proxy. Inbound requests authenticate with a local
 * relay bearer key (distinct from the cloud connector key).
 *
 * ```yaml
 * - id: llm-relay
 *   name: '@ytpo-ai/rock-llm-relay'
 *   config:
 *     host: 127.0.0.1
 *     port: 4090
 *     cloudBaseUrl: http://127.0.0.1:3000
 *     connectorClientId: rock-employee-a
 *     keyPath: ~/.rock/storages/rock/relay-key.json
 * ```
 *
 * @module @ytpo-ai/rock-llm-relay
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { join } from 'node:path'
import { RotatingJsonlLog } from '@ytpo-ai/rock-log-store'
import { RelayKeyService } from './key-service.ts'
import { RelayStore } from './store.ts'
import {
  DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS,
  DEFAULT_PROJECT_TOKEN_SCAN_MESSAGES,
  DEFAULT_PROJECT_TOKEN_SKEW_MS,
  DEFAULT_PROJECT_TOKEN_TTL_MS,
  RockLlmRelay,
} from './relay.ts'
import type {
  ProjectAuth,
  ProjectBotScope,
  RelayForwardLog,
  RockLlmRelayFacts,
} from './types.ts'

export const name = 'rock-llm-relay'
export const inject = ['rockWorkspace']
export type * from './types.ts'

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 4090
const DEFAULT_KEY_PATH = dshHomePath('storages', 'rock', 'relay-key.json')
const DEFAULT_LOG_FILE = 'llm-relay-logs.jsonl'

/** Minimal structural view of the `seagull-identity` service (optional dep). */
interface IdentityRef {
  agentBotId: string
  name?: string
  no?: string
  projectId?: string
  model?: { model?: string }
}

interface IdentityLike {
  getClaims(): readonly (IdentityRef & { employeeId: string })[]
  getAssistants(): readonly IdentityRef[]
  toolBindingOf(id: string): string | undefined
}

/** Minimal structural view of the `rock-project-manager` service (optional dep). */
interface ProjectAuthSource {
  resolveProjectAuth(projectId: string): ProjectAuth | undefined
}

/** Deployment-owned relay connection facts; every field is patchable from cordis.yml. */
export interface Config {
  /** Loopback bind host. */
  host?: string
  /** Loopback bind port. */
  port?: number
  /** Seagull cloud LLM Proxy origin; the relay appends `/v1/bots/{agentBotId}<path-suffix>`. */
  cloudBaseUrl: string
  /** Rock instance identity stamped as `x-seagull-connector-client-id`. */
  connectorClientId: string
  /** Local JSON file persisting the inbound relay bearer key. */
  keyPath?: string
  /** Local JSONL file persisting the relay forward log (size-rotated). */
  logPath?: string
  /** Project token time-to-live in milliseconds. */
  projectTokenTtlMs?: number
  /** Clock skew allowed when checking token timestamps. */
  projectTokenSkewMs?: number
  /** Leading conversation messages scanned for a token marker. */
  projectTokenScanMessages?: number
  /** Requests a project bot may make before presenting a token when its identity skill is present. */
  projectTokenGraceRequests?: number
}

export const Config: z<Config> = z.object({
  host: z.string().min(1).default(DEFAULT_HOST),
  port: z.number().step(1).min(1).max(65535).default(DEFAULT_PORT),
  cloudBaseUrl: z.string().default(''),
  connectorClientId: z.string().min(1),
  keyPath: z.string().min(1).default(DEFAULT_KEY_PATH),
  logPath: z.string().min(1),
  projectTokenTtlMs: z.number().step(1).min(1).default(DEFAULT_PROJECT_TOKEN_TTL_MS),
  projectTokenSkewMs: z.number().step(1).min(0).default(DEFAULT_PROJECT_TOKEN_SKEW_MS),
  projectTokenScanMessages: z.number().step(1).min(1).default(DEFAULT_PROJECT_TOKEN_SCAN_MESSAGES),
  projectTokenGraceRequests: z.number().step(1).min(0).default(DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS),
})

/** Host-side surface exposed as `ctx.rockLlmRelay` for the bot-manager drawer. */
class RockLlmRelayService {
  constructor(
    private readonly host: string,
    private port: number,
    private readonly keyService: RelayKeyService,
    private readonly store: () => RotatingJsonlLog<RelayForwardLog> | undefined,
  ) {}

  /** The lazily-created log store, undefined before the workspace is ready. */
  private get logStore(): RotatingJsonlLog<RelayForwardLog> | undefined {
    return this.store()
  }

  /** Record the actual bound port once the server is listening. */
  setPort(port: number): void {
    this.port = port
  }

  /** Loopback facts (host/port/baseUrl/apiKey) other plugins read. */
  getFacts(): RockLlmRelayFacts {
    return {
      host: this.host,
      port: this.port,
      baseUrl: `http://${this.host}:${this.port}`,
      apiKey: this.keyService.getKey(),
    }
  }

  /** Recent relay forward logs, newest first. */
  recentLogs(): RelayForwardLog[] {
    return this.logStore?.recent() ?? []
  }

  /** Total persisted forward-log entries, optionally scoped to one agent bot. */
  logCount(botId?: string): Promise<number> {
    return this.logStore?.count(botId) ?? Promise.resolve(0)
  }

  /** One newest-first page of persisted forward logs; `offset` is a 0-based skip and `botId` narrows to one bot. */
  logPage(offset: number, limit: number, botId?: string): Promise<RelayForwardLog[]> {
    return this.logStore?.page(offset, limit, botId) ?? Promise.resolve([])
  }

  /** Distinct agent bot ids present in the persisted forward log, for the console's bot filter. */
  logBotIds(): Promise<string[]> {
    return this.logStore?.keys() ?? Promise.resolve([])
  }
}

/** Mount the relay, its local key, and the host-side facts service, and dispose with the fiber. */
export function apply(ctx: Context, config: Config): void {
  const host = config.host ?? DEFAULT_HOST
  const port = config.port ?? DEFAULT_PORT
  const keyService = new RelayKeyService(config.keyPath ?? DEFAULT_KEY_PATH)
  if (keyService.generatedOnBoot) {
    void keyService.persist().catch((error: unknown) => {
      ctx.logger.warn(`rock-llm-relay: failed to persist relay key: ${messageOf(error)}`)
    })
  }

  // The forward log lives under `<workspace>/.rock`, so the store is created
  // only once the workspace is initialized; forwards before that are dropped.
  const workspace = ctx.get('rockWorkspace') as { onReady(listener: () => void): () => void } | undefined
  let logStore: RotatingJsonlLog<RelayForwardLog> | undefined

  ctx.effect(() => {
    if (workspace === undefined) return () => {}
    return workspace.onReady(() => {
      logStore = new RotatingJsonlLog<RelayForwardLog>({
        path: config.logPath ?? resolveRockDataFile(ctx, DEFAULT_LOG_FILE),
        keyOf: log => log.agentBotId,
        onError: (error: unknown) => {
          ctx.logger.warn(`rock-llm-relay: failed to persist forward log: ${messageOf(error)}`)
        },
      })
      void logStore.load()
    })
  }, 'rock-llm-relay: workspace-ready log store')

  const relay = new RockLlmRelay({
    host,
    port,
    localKey: keyService.getKey(),
    cloudBaseUrl: config.cloudBaseUrl,
    store: new RelayStore(() => {
      const dir = rockDataDirOrUndefined(ctx)
      if (dir === undefined) return {}
      return {
        sessionsPath: join(dir, 'relay-sessions.json'),
        authPath: join(dir, 'relay-session-auth.json'),
        infoPath: join(dir, 'relay-session-info.json'),
      }
    }),
    onPersistError: (error) => {
      ctx.logger.warn(`rock-llm-relay: failed to persist relay state: ${messageOf(error)}`)
    },
    resolveCloudBaseUrl: () => {
      const onboarding = ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string } | null } | undefined
      return onboarding?.getRecord()?.baseUrl
    },
    resolveConnectorKey: () => {
      const onboarding = ctx.get('rockOnboarding') as { getRecord(): { key: string } | null } | undefined
      return onboarding?.getRecord()?.key
    },
    connectorClientId: config.connectorClientId,
    resolveEmployeeId: (agentBotId) => {
      const identity = ctx.get('seagullIdentity') as IdentityLike | undefined
      return identity?.getClaims().find(claim => claim.agentBotId === agentBotId)?.employeeId
    },
    resolveAgentBotId: (routeKey) => {
      const identity = ctx.get('seagullIdentity') as IdentityLike | undefined
      if (identity === undefined) return routeKey
      const ref = [...identity.getClaims(), ...identity.getAssistants()]
        .find(item => item.agentBotId === routeKey || item.no === routeKey)
      return ref?.agentBotId ?? routeKey
    },
    resolveBotScope: (agentBotId): ProjectBotScope | undefined => {
      const identity = ctx.get('seagullIdentity') as IdentityLike | undefined
      if (identity === undefined) return undefined
      const ref = [...identity.getClaims(), ...identity.getAssistants()]
        .find(item => item.agentBotId === agentBotId)
      if (ref === undefined) return undefined
      return {
        ...(ref.projectId === undefined || ref.projectId === '' ? {} : { projectId: ref.projectId }),
        ...(ref.no === undefined || ref.no === '' ? {} : { no: ref.no }),
      }
    },
    resolveProjectAuth: (projectId) => {
      const projects = ctx.get('rockProjects') as ProjectAuthSource | undefined
      return projects?.resolveProjectAuth(projectId)
    },
    projectTokenTtlMs: config.projectTokenTtlMs ?? DEFAULT_PROJECT_TOKEN_TTL_MS,
    projectTokenSkewMs: config.projectTokenSkewMs ?? DEFAULT_PROJECT_TOKEN_SKEW_MS,
    projectTokenScanMessages: config.projectTokenScanMessages ?? DEFAULT_PROJECT_TOKEN_SCAN_MESSAGES,
    projectTokenGraceRequests: config.projectTokenGraceRequests ?? DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS,
    onForward: (log) => { logStore?.append(enrichForwardLog(log, ctx.get('seagullIdentity') as IdentityLike | undefined)) },
  })

  const service = new RockLlmRelayService(host, port, keyService, () => logStore)
  ctx.provide('rockLlmRelay', service)

  void relay.start().then((boundPort) => {
    service.setPort(boundPort)
    ctx.logger.info(`rock-llm-relay listening on http://${host}:${boundPort}`)
  }, (error: unknown) => {
    ctx.logger.error(`rock-llm-relay: failed to start: ${messageOf(error)}`)
  })
  ctx.effect(() => () => { void relay.stop() }, 'rock-llm-relay.stop()')
}

/** A safe, secret-free diagnostic for an unknown thrown value. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

/** Resolve one runtime-data file path under `<workspaceRoot>/.rock/`. */
function resolveRockDataFile(ctx: Context, filename: string): string {
  const workspace = ctx.get('rockWorkspace') as { rockDataDir(): string } | undefined
  if (workspace === undefined) throw new Error('rockWorkspace service unavailable')
  return join(workspace.rockDataDir(), filename)
}

/** Resolve the Rock data dir, or undefined until the workspace is initialized. */
function rockDataDirOrUndefined(ctx: Context): string | undefined {
  const workspace = ctx.get('rockWorkspace') as { isInitialized(): boolean; rockDataDir(): string } | undefined
  if (workspace === undefined || !workspace.isInitialized()) return undefined
  return workspace.rockDataDir()
}

/**
 * Attach the bot's name, bound model, and bound tool from the identity, when resolvable.
 * @param log - the relay record to enrich in place of a copy.
 * @param identity - the `seagull-identity` service surface, or `undefined` when absent.
 * @returns a new record carrying any resolvable `botName`, `boundModel`, and `toolType`.
 */
export function enrichForwardLog(log: RelayForwardLog, identity: IdentityLike | undefined): RelayForwardLog {
  if (identity === undefined) return log
  const ref = [...identity.getClaims(), ...identity.getAssistants()].find(item => item.agentBotId === log.agentBotId)
  const boundModel = ref?.model?.model
  const toolType = identity.toolBindingOf(log.agentBotId)
  return {
    ...log,
    ...(ref?.name === undefined ? {} : { botName: ref.name }),
    ...(boundModel === undefined ? {} : { boundModel }),
    ...(toolType === undefined ? {} : { toolType }),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The loopback LLM relay facts service (host/port/baseUrl/local key). */
    rockLlmRelay: RockLlmRelayService
  }
}
