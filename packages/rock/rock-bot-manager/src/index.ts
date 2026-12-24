/**
 * Rock local bot manager plugin: persists and serves the locally-defined
 * agent bots (`BotDefinition`) on the employee workbench, exposed as a Remote
 * service (`ctx.rockBots`). The bot management UI and `seagull-identity` both
 * read `ctx.rockBots`; changes persist to a JSON file so a restart keeps the
 * local bots.
 *
 * ```yaml
 * - id: rock-bot-manager
 *   name: '@ytpo-ai/rock-bot-manager'
 *   config:
 *     storePath: ../.rock/bots.json
 * ```
 *
 * @module @ytpo-ai/rock-bot-manager
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
// Type-only: brings the `rock-tool-inventory/detected` event declaration into scope.
import type {} from '@ytpo-ai/rock-tool-inventory'
import { deploySkillsPromptSection, resolveDeploySkills } from './deploy-skills.ts'
import {
  cleanupStagedDeploySkills,
  stageDeploySkills,
  stagedDeploySkillsPromptSection,
  type StagedDeploySkill,
  type StagedDeploySkills,
} from './deploy-skill-staging.ts'
import { installedToolIds, type InstalledStatus } from './installed.ts'
import { buildLlmProxyChecklist, defaultWireProtocol, isWireProtocol, RELAY_MODEL } from './proxy.ts'
import { RockBotService } from './service.ts'
import { JsonFileBindingStore, JsonFileBotStore, JsonFileDeploymentStore } from './store.ts'
import { activeBotIdsFrom } from './tasks.ts'
import { presetForToolType } from './tool-preset.ts'
import { buildUnifiedBots, resolveBotToolType } from './unify.ts'
import type { AssistantControlState, BotDebugState, BotDeployState, BotDeploymentRow, BotDefinition, BotInput, BotModelInfo, BotRow, BotTestResult, DeploySkill, LlmProxyChecklist } from './types.ts'

export { presetForToolType } from './tool-preset.ts'
export type * from './types.ts'

/** Thin-relay assistant preset id used to drive a skill-based deployment. */
const ASSISTANT_PRESET = 'assistant'

/** Execution backend → config skill slug. */
const DEPLOY_SKILLS: Readonly<Record<string, string>> = {
  codex: 'rock-deploy-bot-codex',
  dsh: 'rock-deploy-bot-dsh',
  opencode: 'rock-deploy-bot-opencode',
}

/** Tool types the binding selector offers before deployment overrides them. */
const DEFAULT_TOOL_TYPES = ['codex', 'pi', 'opencode', 'dsh', 'acp', 'claude-code']

/** The dedicated-assistant-style cloud route used to drive the thin-relay test session. */
const TEST_PROVIDER = 'seagull-cloud'
const TEST_MODEL = 'seagull-relay'

/** The fixed smoke-test prompt the card's "debug" action sends through the bound backend. */
const DEBUG_TASK = '请查询并回答当前北京的天气'

/** Build the debug prompt, prefixed with the bot name so the session title stays clear. */
function debugPrompt(botName: string): string {
  return `调试Bot【${botName}】\n${DEBUG_TASK}`
}

/** Deployment-owned persistence facts; patchable from cordis.yml. */
export interface Config {
  /** JSON file persisting the local bot list. */
  storePath?: string
  /** Full tasks endpoint URL (no query); absent → the binding lock never engages (offline). */
  tasksUrl?: string
  /** Employee id the tasks endpoint filters by; absent → the binding lock never engages. */
  employeeId?: string
  /** Tool types offered by the binding selector. */
  toolTypes?: string[]
  /** JSON file persisting cloud-sourced bot bindings. */
  bindingsPath?: string
  /** JSON file persisting Rock-recorded deployment state. */
  deploymentsPath?: string
}

/** The seagull-identity service surface the unified list reads, structurally typed to avoid a package cycle. */
interface IdentityLike {
  getClaims(): readonly { agentBotId: string; name?: string; no?: string; role?: string; model?: BotModelInfo; projectId?: string }[]
  getAssistants(): readonly { agentBotId: string; name?: string; no?: string; role?: string; model?: BotModelInfo; projectId?: string }[]
  toolBindingOf(id: string): string | undefined
  sync(): Promise<void>
}

/** Remote service carrying the local bot registry. */
export default class RockBotController extends TypertRemoteService {
  static inject = ['rockWorkspace']
  static Config: z<Config> = z.object({
    storePath: z.string().min(1),
    tasksUrl: z.string().default(''),
    employeeId: z.string().default(''),
    toolTypes: z.array(z.string().min(1)).default(DEFAULT_TOOL_TYPES),
    bindingsPath: z.string().min(1),
    deploymentsPath: z.string().min(1),
  })

  private readonly service: RockBotService
  private readonly config: Config
  private readonly detectedListeners = new Set<() => void>()
  private detectedRevision = 0
  private debug: BotDebugState = { running: false, progress: { total: 1, detected: 0, steps: 0 } }
  private debugSessionId: SessionId | undefined
  private debugToolType: string | undefined
  private debugAssistantText = ''
  private debugDelegated = false
  private deployState: BotDeployState = { running: false, total: 0, done: 0 }
  private deployQueue: ResolvedDeployBot[] = []
  private deployCurrent: ResolvedDeployBot | undefined
  private deploySessionId: SessionId | undefined
  private deployAssistantText = ''
  private deployRootDisposers: Array<() => void> = []

  constructor(ctx: Context, config: Config) {
    super(ctx, 'rockBots')
    this.config = config
    this.service = new RockBotService({
      store: new JsonFileBotStore(config.storePath ?? (() => rockDataFile(ctx, 'bots.json'))),
      bindingsStore: new JsonFileBindingStore(config.bindingsPath ?? (() => rockDataFile(ctx, 'bindings.json'))),
      deploymentsStore: new JsonFileDeploymentStore(config.deploymentsPath ?? (() => rockDataFile(ctx, 'deployments.json'))),
    })
    // The bot registry files live under `<workspace>/.rock`, so they load only
    // once the workspace is initialized.
    const workspace = ctx.get('rockWorkspace') as { onReady(listener: () => void): () => void } | undefined
    ctx.effect(() => {
      if (workspace === undefined) return () => {}
      return workspace.onReady(() => {
        void this.service.load().then(() => {
          this.resetStaleDeployments()
          ctx.logger.info(`rock-bot-manager: loaded ${this.service.list().length} local bot(s)`)
        }, (error: unknown) => {
          ctx.logger.warn(`rock-bot-manager: failed to load bots: ${messageOf(error)}`)
        })
      })
    }, 'rock-bot-manager: workspace-ready load')
    ctx.effect(() => () => {
      for (const listener of this.detectedListeners) listener()
      this.detectedListeners.clear()
      if (this.debug.running) {
        this.debug = { ...this.debug, running: false, error: 'service disposed' }
      }
    }, 'rock-bot-manager: close detection followers and settle pending debug runs')
    ctx.on('rock-tool-inventory/detected', () => { this.publishDetected() })
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      this.recordTestEvent(session, event)
      this.recordDeployEvent(session, event)
    })
    ctx.on('subagent/start', (info: SubagentRunInfo) => {
      if (this.debugSessionId === undefined || info.parentSessionId !== this.debugSessionId) return
      this.ctx.logger.info(`rock-bot-manager: debug delegated (${info.provider})`)
      this.debugDelegated = true
    })
    ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
      if (this.debugSessionId === undefined || info.parentSessionId !== this.debugSessionId) return
      this.finalizeTestFromChild(info)
    })
  }

  /** Advance the detection revision and wake every `watchDetected` follower. */
  private publishDetected(): void {
    this.detectedRevision += 1
    for (const listener of this.detectedListeners) listener()
  }

  /** Host-side read of the live bot list (no Remote serialization). */
  list(): readonly BotDefinition[] {
    return this.service.list()
  }

  /** Host-side read of a claimed bot's persisted binding (no Remote serialization). */
  getBinding(id: string): string | undefined {
    return this.service.getBinding(id)
  }

  /** All local bots in insertion order. */
  @Remote
  listBots(): BotDefinition[] {
    return [...this.service.list()]
  }

  /** One bot by id, or `null`. */
  @Remote
  getBot(id: string): BotDefinition | null {
    return this.service.get(id) ?? null
  }

  /** Add one bot; a duplicate id fails with `rockBots/duplicate`. */
  @Remote
  async createBot(input: BotInput): Promise<BotDefinition> {
    try {
      return await this.service.create(input)
    } catch (error) {
      throw botRemoteError(error)
    }
  }

  /** Replace one bot's fields; an unknown id fails with `rockBots/unknown`. */
  @Remote
  async updateBot(id: string, patch: Partial<Omit<BotDefinition, 'id'>>): Promise<BotDefinition> {
    try {
      return await this.service.update(id, patch)
    } catch (error) {
      throw botRemoteError(error)
    }
  }

  /** Remove one bot; an unknown id fails with `rockBots/unknown`. */
  @Remote
  async removeBot(id: string): Promise<void> {
    try {
      await this.service.remove(id)
    } catch (error) {
      throw botRemoteError(error)
    }
  }

  /** Bot ids with at least one active (non-terminal) cloud task; empty when offline. */
  @Remote
  async activeBotIds(): Promise<string[]> {
    return activeBotIdsFrom(await this.fetchTasks())
  }

  /** Tool types the binding selector offers. */
  @Remote
  toolTypes(): string[] {
    return [...(this.config.toolTypes ?? DEFAULT_TOOL_TYPES)]
  }

  /** DSH custom-model-API checklist for one cloud bot (D-034); null for local bots. */
  @Remote
  getLlmProxy(id: string, wireProtocol?: string): LlmProxyChecklist | null {
    if (this.service.get(id) !== undefined) return null
    const relay = this.optionalRelay()
    if (relay === undefined) throw new RemoteError('rockBots/invalid', 'llm relay unavailable', {})
    const ref = this.cloudBotRef(id)
    const no = ref?.no ?? ref?.name ?? id
    const modelId = ref?.model?.model ?? RELAY_MODEL
    const supportedProtocols = ref?.model?.supportedProtocols
    const deployedProtocol = this.service.getDeployment(id)?.deployedProtocol
    const supported = (supportedProtocols ?? []).filter(isWireProtocol)
    const selected = wireProtocol !== undefined && isWireProtocol(wireProtocol)
      ? wireProtocol
      : deployedProtocol !== undefined && (supported.length === 0 || supported.includes(deployedProtocol))
        ? deployedProtocol
        : defaultWireProtocol(supportedProtocols)
    const botReasoning = ref?.model?.reasoning
    const reasoning = botReasoning === undefined
      ? undefined
      : { enabled: botReasoning.enabled, ...(typeof botReasoning.effort === 'string' ? { effort: botReasoning.effort } : {}) }
    return buildLlmProxyChecklist(id, no, modelId, relay.getFacts(), selected, supportedProtocols, reasoning)
  }

  /** Unified bot rows across local, claimed, and assistant sources (D-036). */
  @Remote
  async listBotsUnified(): Promise<BotRow[]> {
    await this.refreshIdentity()
    const identity = this.optionalIdentity()
    const activeIds = new Set(activeBotIdsFrom(await this.fetchTasks()))
    const projectNameById = new Map((this.optionalWorkspace()?.listProjects() ?? []).map(project => [project.id, project.name]))
    return buildUnifiedBots({
      localBots: this.service.list(),
      claimed: identity === undefined ? [] : identity.getClaims().map(claim => ({
        agentBotId: claim.agentBotId,
        ...claim.name === undefined ? {} : { name: claim.name },
        ...claim.no === undefined ? {} : { no: claim.no },
        ...claim.role === undefined ? {} : { role: claim.role },
        ...claim.model === undefined ? {} : { model: claim.model },
        ...claim.projectId === undefined ? {} : { projectId: claim.projectId },
        canRebind: true,
      })),
      assistants: identity === undefined ? [] : identity.getAssistants().map(assistant => ({
        agentBotId: assistant.agentBotId,
        ...assistant.name === undefined ? {} : { name: assistant.name },
        ...assistant.no === undefined ? {} : { no: assistant.no },
        ...assistant.role === undefined ? {} : { role: assistant.role },
        ...assistant.model === undefined ? {} : { model: assistant.model },
        ...assistant.projectId === undefined ? {} : { projectId: assistant.projectId },
        canRebind: false,
      })),
      activeIds,
      bindingOf: id => this.resolveBinding(id),
      projectNameOf: projectId => projectNameById.get(projectId),
    })
  }

  /** Tool type ids detected as installed on this machine. */
  @Remote
  async installedTools(): Promise<string[]> {
    const inventory = this.optionalInventory()
    if (inventory === undefined) return []
    return installedToolIds(await inventory.listTools(), inventory.detectState().statuses)
  }

  /** Dedicated-assistant control state (MCP + auto-assign toggles). */
  @Remote
  getAssistantControl(): AssistantControlState {
    return {
      mcpEnabled: this.rockLlmAdapterControl().isMcpEnabled(),
      autoAssignEnabled: this.rockTasksControl().getAutoAssignEnabled(),
    }
  }

  /** Enable/disable the assistant's MCP tools; disabling also turns auto-assign off. */
  @Remote
  async setAssistantMcpEnabled(enabled: boolean): Promise<AssistantControlState> {
    this.rockLlmAdapterControl().setMcpEnabled(enabled)
    if (!enabled) await this.rockTasksControl().setAutoAssignEnabled(false)
    return this.getAssistantControl()
  }

  /** Enable/disable auto-dispatch (requires the assistant MCP tools first). */
  @Remote
  async setAutoAssignEnabled(enabled: boolean): Promise<AssistantControlState> {
    await this.rockTasksControl().setAutoAssignEnabled(enabled)
    return this.getAssistantControl()
  }

  /**
   * Stream the detection revision, waking on each completed detection run so
   * the client can re-read {@link installedTools} without polling.
   * @param signal - subscriber lifetime.
   * @returns the current revision after each completed detection run.
   */
  @Remote({ mode: 'stream' })
  async *watchDetected(signal: AbortSignal): AsyncIterable<number> {
    let update = Promise.withResolvers<void>()
    const changed = (): void => { update.resolve() }
    this.detectedListeners.add(changed)
    signal.addEventListener('abort', changed, { once: true })
    try {
      while (!signal.aborted) {
        yield this.detectedRevision
        await update.promise
        update = Promise.withResolvers<void>()
      }
    } finally {
      this.detectedListeners.delete(changed)
      signal.removeEventListener('abort', changed)
    }
  }

  /** Rebind a bot — local definition or cloud-sourced binding — and persist. */
  @Remote
  async rebindBot(id: string, toolType: string): Promise<void> {
    try {
      if (this.service.get(id) !== undefined) {
        await this.service.update(id, { tool: { toolType } })
      } else {
        await this.service.setBinding(id, toolType)
      }
    } catch (error) {
      throw botRemoteError(error)
    }
  }

  /**
   * Resolve a bot's execution-backend binding across the persisted binding
   * store and the identity service; `undefined` when the bot is unbound.
   */
  private resolveBinding(id: string): string | undefined {
    const identity = this.optionalIdentity()
    return this.service.getBinding(id) ?? identity?.toolBindingOf(id)
  }

  /**
   * Resolve a bot id to its display name, execution-backend tool binding, and
   * delegator LLM route. Reports an id outside the three bot sources as
   * `unknown`, and a bot without any execution backend as `unbound`. Local bots
   * route through their own `llm`; cloud bots route through the seagull-cloud
   * relay keyed by their agent-bot id, carrying their bound model name (falling
   * back to the `seagull-relay` placeholder when the claim has no model).
   */
  private resolveDebugBot(id: string): DebugResolution {
    const local = this.service.get(id)
    const identity = this.optionalIdentity()
    const cloudRefs = [...(identity?.getClaims() ?? []), ...(identity?.getAssistants() ?? [])]
    const cloud = cloudRefs.find(item => item.agentBotId === id)
    if (local === undefined && cloud === undefined) return { kind: 'unknown' }
    const cloudIds = new Set(cloudRefs.map(item => item.agentBotId))
    const toolType = resolveBotToolType(id, this.service.list(), cloudIds, botId => this.resolveBinding(botId))
    const name = local?.name ?? cloud?.name ?? id
    if (toolType === undefined) return { kind: 'unbound', name }
    if (local !== undefined) {
      return {
        kind: 'ok',
        bot: { id, name: local.name, toolType, agentOptions: { provider: local.llm.provider, model: local.llm.model } },
      }
    }
    return {
      kind: 'ok',
      bot: {
        id,
        name,
        toolType,
        agentOptions: { provider: TEST_PROVIDER, model: cloud?.model?.model ?? TEST_MODEL, agentId: id },
        ...(cloud?.projectId === undefined || cloud.projectId === '' ? {} : { projectId: cloud.projectId }),
        ...(cloud?.no === undefined || cloud.no === '' ? {} : { no: cloud.no }),
      },
    }
  }

  /** A deployment cannot survive a process restart; settle orphaned `deploying` rows as failed. */
  private resetStaleDeployments(): void {
    for (const [id, record] of Object.entries(this.service.listDeployments())) {
      if (record.status !== 'deploying') continue
      void this.service.setDeployment({
        ...record,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        error: 'deployment interrupted by restart; redeploy',
      }).catch((error: unknown) => {
        this.ctx.logger.warn(`rock-bot-manager: reset stale deployment "${id}" failed: ${messageOf(error)}`)
      })
    }
  }

  /**
   * All bots with Rock-recorded deployment status (`undeployed` when Rock has
   * no record). The management panel filters `undeployed` for the deploy dialog.
   */
  @Remote
  async listDeployableBots(): Promise<BotDeploymentRow[]> {
    const rows = await this.listBotsUnified()
    const deployments = this.service.listDeployments()
    return rows.map((row) => {
      const record = deployments[row.id]
      return {
        id: row.id,
        name: row.name,
        ...row.tool === undefined ? {} : { toolType: row.tool.toolType },
        status: record?.status ?? 'undeployed',
        deployable: this.resolveDeployBot(row.id) !== undefined,
        ...(record?.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
        ...(record?.error === undefined ? {} : { error: record.error }),
        ...(record?.deployedModel === undefined ? {} : { deployedModel: record.deployedModel }),
        ...(record?.deployedProtocol === undefined ? {} : { deployedProtocol: record.deployedProtocol }),
        ...(record?.deployedSkills === undefined ? {} : { deployedSkills: record.deployedSkills }),
      }
    })
  }

  /** Current deployment batch state (running / total / done / current / last / sessionId). */
  @Remote
  deploymentState(): BotDeployState {
    return this.deployState
  }

  /** Queue one bot's deployment to its bound execution backend and start the queue. */
  @Remote
  async deployBot(id: string, wireProtocol?: string, deployMcp?: boolean): Promise<void> {
    if (this.deployState.running) {
      throw new RemoteError('rockBots/invalid', 'a deployment batch is already running', {})
    }
    await this.refreshIdentity()
    const bot = this.requireDeployBot(id, wireProtocol, deployMcp ?? false)
    this.deployQueue = [bot]
    this.deployState = { running: true, total: 1, done: 0 }
    void this.runDeployQueue()
  }

  /** Queue every not-yet-deployed bot (serial) and start the batch. */
  @Remote
  async deployAll(): Promise<void> {
    if (this.deployState.running) {
      throw new RemoteError('rockBots/invalid', 'a deployment batch is already running', {})
    }
    const rows = await this.listDeployableBots()
    const pending: ResolvedDeployBot[] = []
    for (const row of rows) {
      if (!row.deployable) continue
      if (row.status === 'deployed' || row.status === 'deploying') continue
      const bot = this.resolveDeployBot(row.id)
      if (bot === undefined) continue
      this.ensureProjectFile(bot)
      pending.push(bot)
    }
    this.deployQueue = pending
    this.deployState = { running: pending.length > 0, total: pending.length, done: 0 }
    if (pending.length > 0) void this.runDeployQueue()
  }

  /** Resolve the deployable surface (name/tool/skill/checklist) for one bot, or undefined. */
  private resolveDeployBot(id: string, wireProtocol?: string, deployMcp = false): ResolvedDeployBot | undefined {
    const resolved = this.resolveDebugBot(id)
    if (resolved.kind !== 'ok') return undefined
    const bot = resolved.bot
    const skillSlug = DEPLOY_SKILLS[bot.toolType]
    if (skillSlug === undefined) return undefined
    const checklist = this.getLlmProxy(bot.id, wireProtocol)
    if (checklist === null) return undefined
    return {
      id: bot.id,
      name: bot.name,
      toolType: bot.toolType,
      skillSlug,
      checklist,
      deployMcp,
      ...(bot.projectId === undefined ? {} : { projectId: bot.projectId }),
      ...(bot.no === undefined ? {} : { no: bot.no }),
    }
  }

  /** Ensure a project bot's owning project has its secret file (no-op for global bots). */
  private ensureProjectFile(bot: { projectId?: string }): void {
    const projectId = bot.projectId?.trim() ?? ''
    if (projectId.length === 0) return
    this.optionalProjects()?.ensureProjectFile(projectId)
  }

  /**
   * Resolve one bot for deployment, reporting why it cannot deploy:
   * `unknown` for an id outside the three sources, `unbound` before the user
   * binds an execution backend, and `invalid` for a backend without a deploy skill.
   */
  private requireDeployBot(id: string, wireProtocol?: string, deployMcp = false): ResolvedDeployBot {
    const resolved = this.resolveDebugBot(id)
    if (resolved.kind === 'unknown') throw new RemoteError('rockBots/unknown', `no bot with id "${id}"`, {})
    if (resolved.kind === 'unbound') {
      throw new RemoteError('rockBots/unbound', `bot "${resolved.name}" has no execution backend; bind one before deploying`, {})
    }
    this.ensureProjectFile(resolved.bot)
    const bot = this.resolveDeployBot(id, wireProtocol, deployMcp)
    if (bot === undefined) {
      throw new RemoteError('rockBots/invalid', `bot "${id}" cannot be deployed (no relay checklist or deploy skill)`, {})
    }
    return bot
  }

  /** Start the next queued deployment, marking it `deploying` first. */
  private async runDeployQueue(): Promise<void> {
    const next = this.deployQueue.shift()
    if (next === undefined) {
      this.deployState = { ...this.deployState, running: false, current: undefined }
      return
    }
    this.deployCurrent = next
    this.deployState = { ...this.deployState, current: next.id }
    try {
      await this.service.setDeployment({
        agentBotId: next.id,
        toolType: next.toolType,
        status: 'deploying',
        updatedAt: new Date().toISOString(),
      })
    } catch (error) {
      this.ctx.logger.warn(`rock-bot-manager: persist deploying state failed: ${messageOf(error)}`)
    }
    void this.launchDeploy(next)
  }

  /** Start one deployment through the dedicated assistant (skill-driven). */
  private async launchDeploy(bot: ResolvedDeployBot): Promise<void> {
    const record = this.optionalOnboarding()?.getRecord()
    if (record === null || record === undefined || record.baseUrl.length === 0 || record.key.length === 0) {
      this.settleDeploy(bot.id, 'failed', 'failed to resolve bot deploy skills: connector key unavailable')
      return
    }
    let deploySkills: DeploySkill[]
    try {
      deploySkills = await resolveDeploySkills(record, bot.id, (message) => {
        this.ctx.logger.warn(message)
      })
    } catch (error) {
      this.settleDeploy(bot.id, 'failed', `failed to resolve bot deploy skills: ${messageOf(error)}`)
      return
    }
    this.ctx.logger.info(`rock-bot-manager: deploy skills for bot ${bot.id}: [${deploySkills.map(skill => skill.slug).join(', ')}]`)
    const workspace = await this.resolveWorkspace()
    let staged: StagedDeploySkills | undefined
    try {
      staged = await stageDeploySkills({
        workspacePath: workspace?.path ?? this.rockRoot(),
        deploymentId: `${bot.id}-${randomUUID()}`,
        toolType: bot.toolType,
        skills: deploySkills,
      })
    } catch (error) {
      this.settleDeploy(bot.id, 'failed', `failed to stage bot deploy skills: ${messageOf(error)}`)
      return
    }
    const current: ResolvedDeployBot & { deploySkills: DeploySkill[] } = {
      ...bot,
      deploySkills,
      ...(staged === undefined ? {} : {
        stagedSkills: staged.skills,
        unchangedSkills: staged.unchanged,
        stagingRoot: staged.stagingRoot,
      }),
      installMode: staged === undefined ? 'inline' : 'staged',
    }
    this.deployCurrent = current
    const agentPresets = this.optionalAgentPresets()
    const agents = this.optionalAgents()
    if (agentPresets === undefined || agents === undefined) {
      this.settleDeploy(bot.id, 'failed', 'agent runtime unavailable')
      return
    }
    const assistantId = this.optionalIdentity()?.getAssistants()[0]?.agentBotId
    if (assistantId === undefined) {
      this.settleDeploy(bot.id, 'failed', 'assistant identity not synced')
      return
    }
    try {
      let deployBot: ResolvedDeployBot & { deploySkills: DeploySkill[] } = current
      if (bot.deployMcp) {
        const mcp = this.resolveMcpChecklist(bot.id)
        if (mcp === null) {
          this.settleDeploy(bot.id, 'failed', 'failed to resolve bot MCP relay endpoint (llm relay unavailable)')
          return
        }
        deployBot = { ...current, mcp }
      }
      const preset = await agentPresets.resolve(ASSISTANT_PRESET)
      await using scope = await agentPresets.acquireScope(preset.id)
      void scope
      const sessionId = brandString<SessionId>(`bot-deploy-${randomUUID()}`)
      const handle = await agents.create({
        sessionId,
        meta: {
          agentPreset: preset.id,
          ...(workspace === undefined ? {} : { cwd: workspace.path }),
        },
        agentOptions: { provider: TEST_PROVIDER, model: TEST_MODEL, agentId: assistantId },
        setup: async (agentCtx) => { await agentPresets.mount(agentCtx, preset.id) },
      })
      this.deploySessionId = sessionId
      this.deployState = { ...this.deployState, sessionId: String(sessionId) }
      if (workspace !== undefined) {
        await workspace.attachSession(sessionId).catch((error: unknown) => {
          this.ctx.logger.warn(`rock-bot-manager: attach deploy session failed: ${messageOf(error)}`)
        })
      }
      let installMode: 'staged' | 'inline' = current.installMode ?? 'inline'
      if (staged !== undefined && staged.skills.length > 0) {
        const sandboxPolicy = this.ctx.get('sandboxPolicy') as SandboxPolicyLike | undefined
        if (sandboxPolicy === undefined) {
          installMode = 'inline'
          this.ctx.logger.warn('rock-bot-manager: sandboxPolicy unavailable; falling back to inline deploy skill install')
        } else {
          try {
            for (const root of staged.targetRoots) {
              this.deployRootDisposers.push(sandboxPolicy.registerWritableRoot(handle.agent.session, root))
            }
          } catch (error) {
            installMode = 'inline'
            this.ctx.logger.warn(`rock-bot-manager: register writable skill root failed, falling back to inline install: ${messageOf(error)}`)
          }
        }
      }
      deployBot = { ...deployBot, installMode }
      this.deployCurrent = deployBot
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: deployPrompt(deployBot) }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      this.settleDeploy(bot.id, 'failed', messageOf(error))
    }
  }

  /** Fold deploy-session assistant output and settle the deployment on turn end. */
  private recordDeployEvent(session: Session, event: SessionEvent): void {
    if (this.deploySessionId === undefined || session.id !== this.deploySessionId) return
    if (event.type === 'assistant/message') {
      const text = blocksToText(event.data.message.content)
      if (text.length > 0) this.deployAssistantText = text
    } else if (event.type === 'turn/end') {
      const current = this.deployCurrent
      if (current === undefined) return
      const ok = /"ok"\s*:\s*true/.test(this.deployAssistantText)
      const diagnostic = this.deployAssistantText.length > 0
        ? this.deployAssistantText.slice(0, 500)
        : `assistant turn ended: ${event.data.reason.kind}`
      this.settleDeploy(current.id, ok ? 'deployed' : 'failed', ok ? undefined : diagnostic)
    }
  }

  /** Persist one deployment outcome, advance the batch, and start the next. */
  private settleDeploy(id: string, status: 'deployed' | 'failed', error?: string): void {
    const toolType = this.deployCurrent?.toolType ?? ''
    // A failed redeploy keeps the last successful deployment facts so the
    // confirmation can still preselect the protocol that actually worked.
    const previous = this.service.getDeployment(id)
    const deployedModel = status === 'deployed'
      ? this.deployCurrent?.checklist.modelId
      : previous?.deployedModel
    const deployedProtocol = status === 'deployed'
      ? this.deployCurrent?.checklist.wireProtocol
      : previous?.deployedProtocol
    const deployedSkills = status === 'deployed'
      ? this.deployCurrent?.deploySkills?.map(skill => skill.slug)
      : previous?.deployedSkills
    const stagingRoot = this.deployCurrent?.stagingRoot
    for (const dispose of this.deployRootDisposers.splice(0)) {
      try {
        dispose()
      } catch (disposeError) {
        this.ctx.logger.warn(`rock-bot-manager: dispose deploy writable root failed: ${messageOf(disposeError)}`)
      }
    }
    if (status === 'deployed' && stagingRoot !== undefined) {
      void cleanupStagedDeploySkills(stagingRoot).catch((cleanupError: unknown) => {
        this.ctx.logger.warn(`rock-bot-manager: clean staged deploy skills failed: ${messageOf(cleanupError)}`)
      })
    } else if (stagingRoot !== undefined) {
      this.ctx.logger.warn(`rock-bot-manager: deploy failed; staged skills kept at ${stagingRoot}`)
    }
    this.deployCurrent = undefined
    this.deploySessionId = undefined
    this.deployAssistantText = ''
    void this.service.setDeployment({
      agentBotId: id,
      toolType,
      status,
      updatedAt: new Date().toISOString(),
      ...(deployedModel !== undefined ? { deployedModel } : {}),
      ...(deployedProtocol !== undefined ? { deployedProtocol } : {}),
      ...(deployedSkills !== undefined ? { deployedSkills } : {}),
      ...(error === undefined || error.length === 0 ? {} : { error }),
    }).catch((persistError: unknown) => {
      this.ctx.logger.warn(`rock-bot-manager: persist deployment result failed: ${messageOf(persistError)}`)
    })
    this.deployState = {
      ...this.deployState,
      done: this.deployState.done + 1,
      last: { id, status },
      sessionId: undefined,
    }
    if (this.deployQueue.length > 0) {
      void this.runDeployQueue()
    } else {
      this.deployState = { ...this.deployState, running: false, current: undefined }
    }
  }

  /**
   * Start one smoke-test through the bot's thin-relay preset: the delegator
   * agent forwards the fixed prompt to the bound `subagent-*` provider and the
   * assistant output is returned. Returns immediately with `running: true`; the
   * result and progress stream in via {@link testState}.
   */
  @Remote
  testBot(id: string): Promise<BotDebugState> {
    if (this.debug.running) return Promise.resolve(this.debug)
    const resolved = this.resolveDebugBot(id)
    if (resolved.kind === 'unknown') throw new RemoteError('rockBots/unknown', `no bot with id "${id}"`, {})
    if (resolved.kind === 'unbound') {
      throw new RemoteError('rockBots/unbound', `bot "${resolved.name}" has no execution backend; bind one before debugging`, {})
    }
    const bot = resolved.bot
    this.debug = {
      running: true,
      botId: id,
      botName: bot.name,
      toolType: bot.toolType,
      progress: { total: 1, detected: 0, steps: 0, current: bot.toolType },
    }
    this.debugSessionId = undefined
    this.debugToolType = bot.toolType
    this.debugAssistantText = ''
    this.debugDelegated = false
    void this.launchTest(bot)
    return Promise.resolve(this.debug)
  }

  /** Latest per-bot debug run state (result + progress; the process renders in the DSH session). */
  @Remote
  testState(): BotDebugState {
    return this.debug
  }

  /** Launch the thin-relay debug session in the default workspace and submit the debug prompt. */
  private async launchTest(bot: ResolvedDebugBot): Promise<void> {
    const agentPresets = this.optionalAgentPresets()
    const agents = this.optionalAgents()
    if (agentPresets === undefined || agents === undefined) {
      this.settleDebugError('agent runtime unavailable')
      return
    }
    try {
      const preset = await agentPresets.resolve(presetForToolType(bot.toolType))
      await using scope = await agentPresets.acquireScope(preset.id)
      void scope
      const workspace = await this.resolveWorkspace()
      const sessionId = brandString<SessionId>(`bot-test-${randomUUID()}`)
      const handle = await agents.create({
        sessionId,
        meta: {
          agentPreset: preset.id,
          ...(workspace === undefined ? {} : { cwd: workspace.path }),
        },
        agentOptions: bot.agentOptions,
        setup: async (agentCtx) => { await agentPresets.mount(agentCtx, preset.id) },
      })
      this.debugSessionId = sessionId
      this.debug = { ...this.debug, sessionId: String(sessionId) }
      if (workspace !== undefined) {
        await workspace.attachSession(sessionId).catch((error: unknown) => {
          this.ctx.logger.warn(`rock-bot-manager: attach session ${String(sessionId)} to workspace failed: ${messageOf(error)}`)
        })
      }
      const prompt = debugPrompt(bot.name)
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      this.settleDebugError(messageOf(error))
    }
  }

  /** Settle the debug run with a safe failure diagnostic. */
  private settleDebugError(error: string): void {
    this.debug = { ...this.debug, running: false, error }
    this.debugSessionId = undefined
  }

  /** Fetch the cloud task queue; an empty list when unconfigured or unreachable. */
  private async fetchTasks(): Promise<Array<Record<string, unknown>>> {
    const record = this.optionalOnboarding()?.getRecord() ?? null
    const url = record?.baseUrl ? `${record.baseUrl}/v1/connectors/gateway/tasks` : this.config.tasksUrl
    const employeeId = record?.employeeId ?? this.config.employeeId
    if (url === undefined || employeeId === undefined || url.length === 0 || employeeId.length === 0) {
      this.ctx.logger.warn('rock-bot-manager: tasksUrl or employeeId unconfigured; returning an empty task list')
      return []
    }
    const requestUrl = `${url}?employeeId=${encodeURIComponent(employeeId)}`
    try {
      const response = await fetch(requestUrl)
      if (!response.ok) {
        this.ctx.logger.warn(`rock-bot-manager: tasks fetch failed HTTP ${response.status} for ${requestUrl}`)
        return []
      }
      const body = (await response.json()) as { data?: { tasks?: unknown } }
      const tasks = Array.isArray(body.data?.tasks) ? body.data.tasks as Array<Record<string, unknown>> : []
      this.ctx.logger.info(`rock-bot-manager: fetched ${tasks.length} task(s) for employee ${employeeId}`)
      return tasks
    } catch (error) {
      this.ctx.logger.warn(`rock-bot-manager: tasks fetch failed for ${requestUrl}: ${messageOf(error)}`)
      return []
    }
  }

  /**
   * Resolve the MCP endpoint URL + key for one bot: the relay's
   * `/v1/bots/{no}/mcp` endpoint with the relay bearer key. The relay admits
   * `tools/call` only for a token registered by the LLM path, so the executor's
   * MCP config points here instead of directly at the cloud `/api/v1/mcp`.
   */
  private resolveMcpChecklist(agentBotId: string): { mcpUrl: string; mcpApiKey: string } | null {
    const relay = this.optionalRelay()
    if (relay === undefined) return null
    const facts = relay.getFacts()
    const ref = this.cloudBotRef(agentBotId)
    const no = ref?.no ?? ref?.name ?? agentBotId
    return {
      mcpUrl: `${facts.baseUrl.replace(/\/$/, '')}/v1/bots/${encodeURIComponent(no)}/mcp`,
      mcpApiKey: facts.apiKey,
    }
  }

  /** The optional onboarding service, structurally typed to avoid a package cycle. */
  private optionalOnboarding(): { getRecord(): { baseUrl: string; key: string; employeeId: string } | null } | undefined {
    return this.ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string; key: string; employeeId: string } | null } | undefined
  }

  /** The optional identity service, structurally typed to avoid a package cycle. */
  private optionalIdentity(): IdentityLike | undefined {
    return this.ctx.get('seagullIdentity') as IdentityLike | undefined
  }

  /** Re-sync the identity service so a bot resolved right after edits carries fresh claims. */
  private async refreshIdentity(): Promise<void> {
    const identity = this.optionalIdentity()
    if (identity === undefined) return
    try {
      await identity.sync()
    } catch (error) {
      // Keep the last-known claims/assistants when the gateway is unreachable.
      this.ctx.logger.warn(`rock-bot-manager: identity re-sync failed: ${messageOf(error)}`)
    }
  }

  /** The optional tool-inventory service, structurally typed to avoid a package cycle. */
  private optionalInventory(): {
    listTools(): Promise<InstalledStatus[]>
    detectState(): { statuses: readonly InstalledStatus[] }
  } | undefined {
    return this.ctx.get('rockToolInventory')
  }

  /** The optional workspace service, structurally typed to avoid a package cycle. */
  private optionalWorkspace(): { listProjects(): Array<{ id: string; name: string }> } | undefined {
    return this.ctx.get('rockWorkspace') as { listProjects(): Array<{ id: string; name: string }> } | undefined
  }

  /** The optional LLM relay facts service, structurally typed to avoid a package cycle. */
  private optionalRelay(): { getFacts(): { baseUrl: string; apiKey: string } } | undefined {
    return this.ctx.get('rockLlmRelay') as { getFacts(): { baseUrl: string; apiKey: string } } | undefined
  }

  /** The optional project manager, structurally typed to avoid a package cycle. */
  private optionalProjects(): {
    ensureProjectFile(projectId: string): void
  } | undefined {
    return this.ctx.get('rockProjects') as {
      ensureProjectFile(projectId: string): void
    } | undefined
  }

  /** The rock-tasks auto-assign surface, structurally typed to avoid a package cycle. */
  private rockTasksControl(): {
    getAutoAssignEnabled(): boolean
    setAutoAssignEnabled(enabled: boolean): Promise<boolean>
  } {
    const tasks = this.ctx.get('rockTasks') as {
      getAutoAssignEnabled(): boolean
      setAutoAssignEnabled(enabled: boolean): Promise<boolean>
    } | undefined
    if (tasks === undefined) {
      throw new RemoteError('rockBots/rockTasksUnavailable', 'rock-tasks service is not mounted', {})
    }
    return tasks
  }

  /** The cloud-llm-adapter assistant-MCP surface, structurally typed to avoid a package cycle. */
  private rockLlmAdapterControl(): {
    isMcpEnabled(): boolean
    setMcpEnabled(enabled: boolean): void
  } {
    const adapter = this.ctx.get('rockLlmAdapter') as {
      isMcpEnabled(): boolean
      setMcpEnabled(enabled: boolean): void
    } | undefined
    if (adapter === undefined) {
      throw new RemoteError('rockBots/rockLlmAdapterUnavailable', 'cloud-llm-adapter service is not mounted', {})
    }
    return adapter
  }

  /** Resolve a cloud bot's name + 工号 + model summary from the identity service, or undefined. */
  private cloudBotRef(id: string): { name?: string; no?: string; model?: BotModelInfo } | undefined {
    const identity = this.optionalIdentity()
    if (identity === undefined) return undefined
    return [...identity.getClaims(), ...identity.getAssistants()].find(item => item.agentBotId === id)
  }

  /** The optional agent-preset registry, structurally typed to avoid a package cycle. */
  private optionalAgentPresets(): {
    resolve(id: string): Promise<{ id: string }>
    acquireScope(id: string): Promise<{ key: unknown } & AsyncDisposable>
    mount(ctx: Context, id: string): Promise<unknown>
  } | undefined {
    return this.ctx.get('agentPresets')
  }

  /** The optional agent runtime, structurally typed to avoid a package cycle. */
  private optionalAgents(): {
    create(options: {
      sessionId: SessionId
      meta?: { agentPreset?: string; cwd?: string }
      agentOptions?: AgentOptions
      setup?: (agentCtx: Context) => Promise<void>
    }): Promise<{ agent: { session: Session; followup(message: unknown): void } }>
  } | undefined {
    return this.ctx.get('agents')
  }

  /** Resolve the default workspace so the debug session groups there; fall back to the Rock root. */
  private async resolveWorkspace(): Promise<{ path: string; attachSession(id: SessionId): Promise<void> } | undefined> {
    const registry = this.ctx.get('workspaceRegistry') as {
      initializeDefault(resolveDirectory: () => Promise<string>):
      Promise<{ path: string; attachSession(id: SessionId): Promise<void> } | undefined>
      create(path: string): Promise<{ path: string; attachSession(id: SessionId): Promise<void> }>
    } | undefined
    if (registry === undefined) return undefined
    const fallback = this.rockRoot()
    try {
      const workspace = await registry.initializeDefault(() => Promise.resolve(fallback))
      if (workspace !== undefined) return workspace
    } catch (error) {
      this.ctx.logger.warn(`rock-bot-manager: resolve default workspace failed: ${messageOf(error)}`)
    }
    try {
      return await registry.create(fallback)
    } catch (error) {
      this.ctx.logger.warn(`rock-bot-manager: create workspace at "${fallback}" failed: ${messageOf(error)}`)
      return undefined
    }
  }

  /** The Rock workspace root as a fallback cwd; the process cwd when uninitialized. */
  private rockRoot(): string {
    const rock = this.ctx.get('rockWorkspace') as { rootPath(): string | null } | undefined
    return rock?.rootPath() ?? process.cwd()
  }

  /** Fold session events for the in-flight debug run and settle it on turn end. */
  private recordTestEvent(session: Session, event: SessionEvent): void {
    if (session.id !== this.debugSessionId) return
    if (event.type === 'assistant/message') {
      const text = blocksToText(event.data.message.content)
      if (text.length > 0) this.debugAssistantText = text
    } else if (event.type === 'tool/call') {
      if (event.data.name === 'subagent') this.debugDelegated = true
      this.debug.progress = {
        total: 1,
        detected: 1,
        ...(this.debugToolType === undefined ? {} : { current: this.debugToolType }),
        steps: this.debug.progress.steps + 1,
      }
    } else if (event.type === 'turn/end') {
      this.ctx.logger.info(`rock-bot-manager: debug turn ${String(event.data.turn)} end steps=${String(this.debug.progress.steps)} delegated=${String(this.debugDelegated)}`)
      // A delegated child's result arrives as a follow-up turn (turn >= 2); wait for
      // that instead of reporting the delegator's first-turn placeholder.
      if (event.data.turn >= 2 || (!this.debugDelegated && this.debug.progress.steps === 0)) this.finalizeTest()
    }
  }

  /** Settle the debug run from the delegated child's final answer. */
  private finalizeTestFromChild(info: SubagentRunEndInfo): void {
    const toolType = this.debugToolType ?? ''
    const answer = info.lastAssistantMessage === undefined ? '' : blocksToText(info.lastAssistantMessage)
    const result: BotTestResult = answer.length > 0
      ? { ok: true, toolType, answer }
      : { ok: false, toolType, error: `tool stopped: ${info.stopReason}` }
    this.debug = { ...this.debug, running: false, result }
    this.debugSessionId = undefined
    this.debugToolType = undefined
    this.debugAssistantText = ''
    this.debugDelegated = false
  }

  /** Settle the debug run from the assistant output and keep the result for the panel. */
  private finalizeTest(): void {
    const toolType = this.debugToolType ?? ''
    const answer = this.debugAssistantText
    const result: BotTestResult = answer.length > 0
      ? { ok: true, toolType, answer }
      : { ok: false, toolType, error: 'tool produced no output' }
    this.debug = { ...this.debug, running: false, result }
    this.debugSessionId = undefined
    this.debugToolType = undefined
    this.debugAssistantText = ''
    this.debugDelegated = false
  }
}

/** Resolved deployable surface for one bot. */
interface ResolvedDeployBot {
  id: string
  name: string
  toolType: string
  skillSlug: string
  checklist: LlmProxyChecklist
  /** Whether to also deploy the bot's MCP tools (user-confirmed at deploy time). */
  deployMcp: boolean
  /** MCP endpoint URL + bot key, resolved only when {@link deployMcp} is true. */
  mcp?: { mcpUrl: string; mcpApiKey: string }
  /** Executor-targeted skills pulled before the deploy session starts; absent until resolved. */
  deploySkills?: DeploySkill[]
  /** Staged files the deploy session must replace; empty when every target is already current. */
  stagedSkills?: StagedDeploySkill[]
  /** Skills whose target already matched the cloud bytes. */
  unchangedSkills?: string[]
  /** Staging directory to clean after a successful deploy. */
  stagingRoot?: string
  /** `staged` copies host files; `inline` keeps the legacy prompt-markdown fallback. */
  installMode?: 'staged' | 'inline'
  /** Owning project id; absent for a global (project-less) bot. */
  projectId?: string
  /** bot 工号（如 B0004）：项目 token 归属。 */
  no?: string
}

/** The per-session writable-root registration surface (`ctx.sandboxPolicy`). */
interface SandboxPolicyLike {
  registerWritableRoot(session: Session, directory: string): () => void
}

/** Build the deployment task prompt from the bot's checklist, config skill, and deploy skills. */
function deployPrompt(bot: ResolvedDeployBot & { deploySkills: DeploySkill[] }): string {
  const mcpLine = bot.deployMcp
    ? '本次需要同时部署该 bot 的 MCP 工具。'
    : '本次**不**部署该 bot 的 MCP 工具，仅部署执行工具配置。'
  const checklist = bot.mcp === undefined ? bot.checklist : { ...bot.checklist, mcp: bot.mcp }
  const skillsSection = bot.installMode === 'staged'
    ? stagedDeploySkillsPromptSection(bot.stagedSkills ?? [], bot.unchangedSkills ?? [])
    : deploySkillsPromptSection(bot.deploySkills)
  return [
    `部署 Bot【${bot.name}】到 ${bot.toolType}。`,
    '部署清单（唯一来源，直接使用，不要猜值）：',
    JSON.stringify(checklist, null, 2),
    mcpLine,
    ...(skillsSection.length === 0 ? [] : [skillsSection]),
    `请先用 skill_get 加载 skill "${bot.skillSlug}"，严格按其步骤写配置并重启；完成后按 skill 的回报格式输出一行 JSON。`,
  ].join('\n')
}

/** Map a domain-service failure to a Remote error the Client can branch on. */
function botRemoteError(error: unknown): RemoteError {
  const code = (error as { code?: string } | null)?.code
  const message = messageOf(error)
  switch (code) {
    case 'DUPLICATE_BOT': return new RemoteError('rockBots/duplicate', message, {})
    case 'UNKNOWN_BOT': return new RemoteError('rockBots/unknown', message, {})
    default: return new RemoteError('rockBots/invalid', message, {}, { cause: error })
  }
}

/** A safe, secret-free diagnostic for an unknown thrown value. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

/** Resolve one runtime-data file path under `<workspaceRoot>/.rock/`. */
function rockDataFile(ctx: Context, filename: string): string {
  const workspace = ctx.get('rockWorkspace') as { rockDataDir(): string } | undefined
  if (workspace === undefined) throw new Error('rockWorkspace service unavailable')
  return join(workspace.rockDataDir(), filename)
}

/** Resolved identity for a bot being debugged: display name, tool binding, and delegator LLM route. */
interface ResolvedDebugBot {
  /** Stable bot id. */
  id: string
  name: string
  toolType: string
  agentOptions: AgentOptions
  /** Owning project id; absent for a global (project-less) bot. */
  projectId?: string
  /** bot 工号（如 B0004）：项目 token 归属。 */
  no?: string
}

/** Outcome of resolving a bot for debugging or deployment. */
type DebugResolution =
  | { kind: 'ok'; bot: ResolvedDebugBot }
  | { kind: 'unbound'; name: string }
  | { kind: 'unknown' }

/** Join the text blocks of assistant content into one trimmed string. */
function blocksToText(blocks: readonly ContentBlock[]): string {
  return blocks
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('')
    .trim()
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The local bot registry Remote (create/update/remove/list persisted bots). */
    rockBots: RockBotController
  }
}
