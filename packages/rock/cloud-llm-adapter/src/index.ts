/**
 * Rock ConnectorClient LLM adapter plugin. One instance owns many
 * OpenAI-compatible provider routes (each with its own `baseUrl + apiKey +
 * models`), so a custom agent bot can route to any official API (DeepSeek /
 * OpenAI / Qwen / ...) directly, while `seagull-cloud` remains one configured
 * route among them.
 *
 * A provider route is **relay by default** (`relay: true`): it forwards to the
 * Seagull cloud LLM Proxy via connector-key auth + `/v1/bots/{agentId}` URL,
 * which is what leaves a cloud-side `llm_logs` trace. Official-API providers
 * opt out with `relay: false` to go direct (no cloud trace).
 *
 * Every finished request is recorded to a local rotating JSONL log and exposed
 * through `ctx.rockLlmAdapter`, so the Rock console can page the adapter's own
 * request history independently of the loopback relay's forward log.
 *
 * ```yaml
 * - id: llm-cloud
 *   name: '@ytpo-ai/rock-cloud-llm-adapter'
 *   config:
 *     providers:
 *       seagull-cloud:
 *         baseUrl: http://127.0.0.1:3100
 *         defaultModel: seagull-relay
 *         # relay defaults to true: connector-key + /v1/bots/{agentId}
 *       deepseek:
 *         baseUrl: https://api.deepseek.com
 *         apiKey: sk-deepseek-xxxx
 *         models: [deepseek-chat, deepseek-reasoner]
 *         relay: false   # official API: direct, bypasses the cloud Proxy
 * ```
 *
 * @module @ytpo-ai/rock-cloud-llm-adapter
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RotatingJsonlLog } from '@ytpo-ai/rock-log-store'
import { CloudLlmAdapter } from './adapter.ts'
import type { LlmRequestLog } from './types.ts'
import { buildAssistantMcpConfig, mountAssistantMcp, type AssistantMcpConfig } from './assistant-mcp.ts'

export const name = 'rock-cloud-llm-adapter'
export const inject = ['llm', 'rockWorkspace']
export type * from './types.ts'

const DEFAULT_MODEL = 'rock-model'
const DEFAULT_LOG_FILE = 'llm-adapter-logs.jsonl'
const DEFAULT_ASSISTANT_MCP_FILE = 'assistant-mcp.json'

/** One provider route accepted from cordis.yml, mirroring `CloudProviderConfig`. */
export interface ProviderConfig {
  /** OpenAI-compatible endpoint origin; the adapter appends `/v1/chat/completions`. */
  baseUrl: string
  /** Bearer API key for this provider. */
  apiKey?: string
  /** Human-readable display name; defaults to the provider id. */
  name?: string
  /** Advertised model ids for the catalog. */
  models?: string[]
  /** Placeholder model id for catalog and omitted-request fallback. */
  defaultModel?: string
  /** Rock-relayed route: connector-key auth + `/v1/bots/{agentId}` scoped URL. Defaults to `true`. */
  relay?: boolean
}

/** Deployment-owned connection facts; every provider is patchable from cordis.yml. */
export interface Config {
  /** Provider routes keyed by the id passed to `GenerateOptions.provider`. */
  providers?: Record<string, ProviderConfig>
  /** Local JSONL file persisting the request log (size-rotated). */
  logPath?: string
}

const providerSchema = z.object({
  baseUrl: z.string().default(''),
  apiKey: z.string().role('secret').default(''),
  name: z.string().default(''),
  models: z.array(z.string().min(1)).default([]),
  defaultModel: z.string().min(1).default(DEFAULT_MODEL),
  relay: z.boolean().default(true),
})

export const Config: z<Config> = z.object({
  providers: z.dict(providerSchema).default({}),
  logPath: z.string().min(1),
})

/** Minimal structural view of the `seagull-identity` service (optional dep). */
interface IdentityLike {
  getClaims(): readonly { agentBotId: string; name?: string; model?: { model?: string } }[]
  getAssistants(): readonly { agentBotId: string; name?: string; model?: { model?: string } }[]
  toolBindingOf(id: string): string | undefined
}

/** Host-side surface exposed as `ctx.rockLlmAdapter` for the console's adapter log tab. */
export class RockLlmAdapterService {
  private mcpEnabled = false

  constructor(
    private readonly store: () => RotatingJsonlLog<LlmRequestLog> | undefined,
    private readonly resolveAssistantMcp: () => AssistantMcpConfig | undefined,
    private readonly saveMcpState: (enabled: boolean) => void,
  ) {}

  /** Whether the assistant's MCP tools are enabled. */
  isMcpEnabled(): boolean {
    return this.mcpEnabled
  }

  /** Enable/disable the assistant's MCP tools and persist the choice. */
  setMcpEnabled(enabled: boolean): void {
    this.mcpEnabled = enabled
    this.saveMcpState(enabled)
  }

  /** Restore the persisted MCP toggle at workspace-ready (no re-save). */
  restoreMcpEnabled(enabled: boolean): void {
    this.mcpEnabled = enabled
  }

  /** Mount the assistant's MCP tools into an assistant session when enabled. */
  async mountAssistantMcp(agentCtx: Context): Promise<void> {
    if (!this.mcpEnabled) return
    const config = this.resolveAssistantMcp()
    if (config !== undefined) await mountAssistantMcp(agentCtx, config)
  }

  /** The lazily-created log store, undefined before the workspace is ready. */
  private get logStore(): RotatingJsonlLog<LlmRequestLog> | undefined {
    return this.store()
  }

  /**
   * Recent request logs, newest first.
   * @returns the in-memory ring of recorded requests, newest first.
   */
  recentLogs(): LlmRequestLog[] {
    return this.logStore?.recent() ?? []
  }

  /**
   * Total persisted request-log entries, optionally scoped to one agent bot.
   * @param botId - filter to requests from this bot; omitted counts every request.
   * @returns the number of persisted entries in scope.
   */
  logCount(botId?: string): Promise<number> {
    return this.logStore?.count(botId) ?? Promise.resolve(0)
  }

  /**
   * One newest-first page of persisted request logs.
   * @param offset - 0-based number of in-scope entries to skip.
   * @param limit - maximum entries to return.
   * @param botId - filter to requests from this bot; omitted pages every request.
   * @returns the requested page, newest first.
   */
  logPage(offset: number, limit: number, botId?: string): Promise<LlmRequestLog[]> {
    return this.logStore?.page(offset, limit, botId) ?? Promise.resolve([])
  }

  /**
   * Full persisted request-log history, newest first, optionally scoped to one agent bot.
   * @param botId - filter to requests from this bot; omitted returns every request.
   * @returns every persisted request log in newest-first order.
   */
  all(botId?: string): Promise<LlmRequestLog[]> {
    return this.logStore?.all(botId) ?? Promise.resolve([])
  }
}

/** Register one adapter instance for every configured provider route. */
export function apply(ctx: Context, config: Config): void {
  const providers = Object.fromEntries(
    Object.entries(config.providers ?? {}).map(([id, route]) => [id, {
      baseUrl: route.baseUrl,
      ...route.apiKey === undefined || route.apiKey === '' ? {} : { apiKey: route.apiKey },
      ...route.name === undefined || route.name === '' ? {} : { name: route.name },
      ...route.models === undefined || route.models.length === 0 ? {} : { models: route.models },
      defaultModel: route.defaultModel ?? DEFAULT_MODEL,
      relay: route.relay === true,
    }]),
  )
  if (Object.keys(providers).length === 0) return

  // The request log and assistant-MCP state live under `<workspace>/.rock`, so
  // both are created only once the workspace is initialized.
  const workspace = ctx.get('rockWorkspace') as { onReady(listener: () => void): () => void; rockDataDir(): string } | undefined
  let logStore: RotatingJsonlLog<LlmRequestLog> | undefined

  const assistantMcpStatePath = (): string => {
    if (workspace === undefined) throw new Error('rockWorkspace service unavailable')
    return join(workspace.rockDataDir(), DEFAULT_ASSISTANT_MCP_FILE)
  }

  const resolveAssistantMcp = (): AssistantMcpConfig | undefined => {
    const onboarding = ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string; key: string } | null } | undefined
    const record = onboarding?.getRecord()
    if (record === undefined || record === null || record.baseUrl === '' || record.key === '') return undefined
    const assistant = (ctx.get('seagullIdentity') as {
      getAssistants(): readonly { agentBotId: string }[]
    } | undefined)?.getAssistants()[0]
    if (assistant === undefined) return undefined
    return buildAssistantMcpConfig(record.baseUrl, record.key, assistant.agentBotId)
  }

  const saveMcpState = (enabled: boolean): void => {
    if (workspace === undefined) return
    try {
      writeFileSync(assistantMcpStatePath(), JSON.stringify({ mcpEnabled: enabled }, null, 2))
    } catch (error) {
      ctx.logger.warn(`rock-cloud-llm-adapter: save assistant MCP state failed: ${messageOf(error)}`)
    }
  }

  const service = new RockLlmAdapterService(() => logStore, resolveAssistantMcp, saveMcpState)

  ctx.effect(() => {
    if (workspace === undefined) return () => {}
    return workspace.onReady(() => {
      logStore = new RotatingJsonlLog<LlmRequestLog>({
        path: config.logPath ?? resolveRockDataFile(ctx, DEFAULT_LOG_FILE),
        keyOf: log => log.agentBotId ?? '',
        onError: (error: unknown) => {
          ctx.logger.warn(`rock-cloud-llm-adapter: failed to persist request log: ${messageOf(error)}`)
        },
      })
      void logStore.load()
      // Restore the persisted assistant MCP toggle (missing file keeps the default off).
      try {
        const parsed = JSON.parse(readFileSync(assistantMcpStatePath(), 'utf8')) as { mcpEnabled?: boolean }
        if (typeof parsed.mcpEnabled === 'boolean') service.restoreMcpEnabled(parsed.mcpEnabled)
      } catch {
        // 首次运行无缓存 / 文件损坏：保持默认关闭。
      }
    })
  }, 'rock-cloud-llm-adapter: workspace-ready log store')

  ctx.provide('rockLlmAdapter', service)

  const adapter = new CloudLlmAdapter({
    providers,
    resolveBaseUrl: () => {
      const onboarding = ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string } | null } | undefined
      return onboarding?.getRecord()?.baseUrl
    },
    resolveConnectorKey: () => {
      const onboarding = ctx.get('rockOnboarding') as { getRecord(): { key: string } | null } | undefined
      return onboarding?.getRecord()?.key
    },
    resolveSupportedProtocols: (agentId: string) => {
      const identity = ctx.get('seagullIdentity') as { supportedProtocolsOf(agentBotId: string): string[] | undefined } | undefined
      return identity?.supportedProtocolsOf(agentId)
    },
    onRequest: (log) => { logStore?.append(enrichRequestLog(log, ctx.get('seagullIdentity') as IdentityLike | undefined)) },
  })
  ctx.llm.registerAdapter(Object.keys(providers), adapter)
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

/**
 * Attach the bot's name, bound model, and bound tool from the identity, when resolvable.
 * @param log - the recorded request.
 * @param identity - the `seagull-identity` service surface, or `undefined` when absent.
 * @returns a new record carrying any resolvable `botName`, `boundModel`, and `toolType`.
 */
export function enrichRequestLog(log: LlmRequestLog, identity: IdentityLike | undefined): LlmRequestLog {
  if (identity === undefined || log.agentBotId === undefined) return log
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
    /** The Rock LLM adapter request-log service (paged adapter request history). */
    rockLlmAdapter: RockLlmAdapterService
  }
}
