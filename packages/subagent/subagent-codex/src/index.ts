/**
 * Profile-named Codex one-shot subagent provider. Each accepted run starts a
 * fresh official package-local Codex wrapper in the delegating Session's
 * workspace and publishes only after a thread exists. The `stdio` transport
 * (default) spawns `codex app-server --stdio` with an ephemeral thread; the
 * `socket` transport connects the local `codex app-server daemon` control
 * socket and materializes the thread on disk so the Codex UI can list and
 * resume it.
 *
 * @module @deepseek-ai/dsh-subagent-codex
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  assertPositiveFinite,
  NO_START_CAPABILITIES,
  assertUsableCwd,
  executionBotIdOf,
  parentAgentOptionsForDelegation,
  type ResolvedSubagentStartRequest,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'
import {
  defaultDaemonSocketPath,
  startCodexDaemonRun,
  type CodexDaemonRunSpec,
} from './daemon.ts'
import {
  CODEX_PERMISSION_MODES,
  DEFAULT_CODEX_PERMISSION_MODE,
  DEFAULT_DISPOSE_GRACE_MS,
  codexStartupFailure,
  startCodexRun,
  type CodexPermissionMode,
  type CodexRunSpec,
} from './run.ts'

export const name = 'subagent-codex'
export const inject = ['subagents', 'subprocess']

/** Environment variable carrying the delegating (parent) session id into the child process. */
const PARENT_SESSION_ID_ENV = 'DSH_PARENT_SESSION_ID'

const DEFAULT_PROVIDER_NAME = 'codex'

/** How the provider reaches the Codex app-server. */
export type CodexTransport = 'stdio' | 'socket'

const DEFAULT_TRANSPORT: CodexTransport = 'stdio'

/** Accepted transport values. */
export const CODEX_TRANSPORTS = ['stdio', 'socket'] as const satisfies readonly CodexTransport[]

/** Deployment-owned model, permission, environment, and process-release settings. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `codex`). */
  providerName?: string
  /** Native Codex model fixed for this instance; omitted to inherit Codex settings. */
  model?: string
  /**
   * Explicit environment entries layered over the subprocess seam's
   * credential-scrubbed parent environment.
   */
  env?: Record<string, string>
  /** Native non-interactive permission mode fixed for this Provider instance. */
  permissionMode?: CodexPermissionMode
  /** Grace in milliseconds between app-server managed-range termination tiers. */
  disposeGraceMs?: number
  /**
   * Transport used to reach the app-server: `stdio` spawns `codex app-server
   * --stdio` per run (default); `socket` connects the local app-server daemon
   * control socket and persists the thread.
   */
  transport?: CodexTransport
  /** Absolute daemon control socket path (default `$CODEX_HOME` or `~/.codex`). */
  socketPath?: string
  /** Spawn the managed daemon first when the socket transport is selected. */
  ensureDaemon?: boolean
}

export const Config: z<Config> = z.object({
  providerName: z.string().min(1).default(DEFAULT_PROVIDER_NAME),
  model: z.string().min(1),
  env: z.dict(z.string()).default({}),
  permissionMode: z.union([...CODEX_PERMISSION_MODES])
    .default(DEFAULT_CODEX_PERMISSION_MODE),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
  transport: z.union([...CODEX_TRANSPORTS]).default(DEFAULT_TRANSPORT),
  socketPath: z.string().min(1),
  ensureDaemon: z.boolean().default(false),
})

type ResolvedConfig = Omit<Required<Config>, 'model' | 'socketPath'> & Pick<Config, 'model' | 'socketPath'>

/**
 * Resolve the per-run Codex model from the static config and the parent's
 * relay identity. A bot-bound parent carries its bound model in
 * `agentOptions.model` (the model the deploy flow wrote into the relay
 * provider); it wins over the instance's static model, mirroring
 * `subagent-dsh-remote` and `subagent-opencode`.
 * @param configModel - this instance's static `model`, if any.
 * @param parentModel - the parent's relay-bound model id, if any.
 * @returns the model id, or undefined to preserve Codex's own settings.
 */
export function resolveCodexModel(
  configModel: string | undefined,
  parentModel: string | undefined,
): string | undefined {
  return parentModel === undefined || parentModel === '' ? configModel : parentModel
}

/**
 * Derive the per-bot Codex model-provider id from a Seagull agent-bot id. This
 * must match the deploy flow's `rock-{agentBotId}` convention
 * (`@ytpo-ai/rock-bot-manager` `providerIdFor`): the deploy flow registers the
 * Codex provider under this exact id in `~/.codex/config.toml`.
 * @param agentBotId - the Seagull agent-bot id (parent `agentOptions.agentId`).
 * @returns the Codex model-provider id the deploy flow registered for that bot.
 */
export function relayProviderId(agentBotId: string): string {
  const slug = agentBotId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  return `rock-${slug === '' ? 'bot' : slug}`
}

/** Derive the per-bot Codex model-provider id from a bot 工号 (preserved verbatim, e.g. `rock-B0004`). */
export function relayProviderIdForNo(no: string): string {
  return `rock-${no.trim()}`
}

/**
 * Resolve the per-run Codex model-provider id from the parent's Seagull
 * agent-bot identity. A bot-bound parent selects its deploy-written relay
 * provider; otherwise no provider is returned and Codex's own config default
 * applies.
 * @param parentAgentId - the parent's Seagull agent-bot id, if any.
 * @returns the Codex model-provider id, or undefined when the parent has no relay identity.
 */
export function resolveCodexModelProvider(parentAgentId: string | undefined, parentNo?: string): string | undefined {
  if (parentAgentId === undefined || parentAgentId === '') return undefined
  return parentNo !== undefined && parentNo !== '' ? relayProviderIdForNo(parentNo) : relayProviderId(parentAgentId)
}

class CodexProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
  ) {}

  start(request: ResolvedSubagentStartRequest) {
    let cwd: string
    try {
      cwd = assertUsableCwd('subagent-codex', 'child cwd', request.cwd)
    } catch (error: unknown) {
      if (request.signal.aborted) {
        throw new Error(
          'subagent-codex: request was aborted before app-server startup',
        )
      }
      throw codexStartupFailure(error)
    }
    const onError = (error: Error, stopReason: SubagentStopReason): void => {
      this.ctx.logger.warn(
        `subagent-codex "${this.name}": child run failed (${stopReason}): ${error.message}`,
      )
    }
    // A bot-bound parent carries its relay identity (`agentOptions.model` and
    // `agentOptions.agentId`); prefer both so the Codex thread selects the
    // deploy-written relay model and provider together, falling back to this
    // instance's static model when the parent has none. Overriding the model
    // without also naming the provider would make Codex resolve its default
    // `openai` provider instead of the deploy-written relay provider. An
    // explicit execution bot (`executionBotId`) overrides the shell's own
    // identity so the child still routes under the execution bot.
    const parentOptions = parentAgentOptionsForDelegation(request.parent)
    const executionBotId = executionBotIdOf(parentOptions)
    const model = resolveCodexModel(this.config.model, this.resolveBotModel(executionBotId) ?? parentOptions.model)
    const modelProvider = resolveCodexModelProvider(executionBotId, this.resolveBotNo(executionBotId))
    const env = {
      ...this.config.env,
      [PARENT_SESSION_ID_ENV]: String(request.parent.session.id),
    }
    if (this.config.transport === 'socket') {
      const socketPath = this.config.socketPath ?? defaultDaemonSocketPath()
      if (socketPath === undefined) {
        throw codexStartupFailure(new Error(
          'subagent-codex: socket transport requires socketPath when neither CODEX_HOME nor HOME is set',
        ))
      }
      const spec: CodexDaemonRunSpec = {
        cwd,
        ...model === undefined ? {} : { model },
        ...modelProvider === undefined ? {} : { modelProvider },
        permissionMode: this.config.permissionMode,
        socketPath,
        ensureDaemon: this.config.ensureDaemon,
        env,
        spawn: spawnSpec => this.ctx.subprocess.spawn(spawnSpec),
        onError,
      }
      return startCodexDaemonRun(request, spec)
    }
    const spec: CodexRunSpec = {
      cwd,
      ...model === undefined ? {} : { model },
      ...modelProvider === undefined ? {} : { modelProvider },
      ephemeral: true,
      permissionMode: this.config.permissionMode,
      env,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: spawnSpec => this.ctx.subprocess.spawn(spawnSpec),
      onError,
    }
    return startCodexRun(request, spec)
  }

  /** Resolve a parent agent bot's 工号 (e.g. B0004) from the identity service, or undefined. */
  private resolveBotNo(agentBotId: string | undefined): string | undefined {
    if (agentBotId === undefined || agentBotId === '') return undefined
    const identity = this.ctx.get('seagullIdentity') as {
      getClaims(): readonly { agentBotId: string; no?: string }[]
      getAssistants(): readonly { agentBotId: string; no?: string }[]
    } | undefined
    if (identity === undefined) return undefined
    return [...identity.getClaims(), ...identity.getAssistants()].find(item => item.agentBotId === agentBotId)?.no
  }

  /** Resolve an execution bot's bound model id from the identity service, or undefined. */
  private resolveBotModel(agentBotId: string | undefined): string | undefined {
    if (agentBotId === undefined || agentBotId === '') return undefined
    const identity = this.ctx.get('seagullIdentity') as { modelOf(id: string): string } | undefined
    return identity?.modelOf(agentBotId)
  }
}

/**
 * Register one Profile-named Codex provider.
 * @param ctx - context carrying shared subagent and subprocess services.
 * @param config - registry name, optional model, permission mode, transport, environment, and disposal grace.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved: ResolvedConfig = {
    providerName: config.providerName ?? DEFAULT_PROVIDER_NAME,
    ...config.model === undefined ? {} : { model: config.model },
    env: config.env as Record<string, string>,
    permissionMode: config.permissionMode ?? DEFAULT_CODEX_PERMISSION_MODE,
    disposeGraceMs: config.disposeGraceMs as number,
    transport: config.transport ?? DEFAULT_TRANSPORT,
    ensureDaemon: config.ensureDaemon ?? false,
    ...config.socketPath === undefined ? {} : { socketPath: config.socketPath },
  }
  assertPositiveFinite(
    'subagent-codex',
    'disposeGraceMs',
    resolved.disposeGraceMs,
  )
  if (resolved.disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-codex: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  ctx.subagents.registerProvider(new CodexProvider(
    resolved.providerName,
    ctx,
    resolved,
  ))
}
