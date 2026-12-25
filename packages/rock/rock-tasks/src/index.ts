/**
 * Rock task console plugin: polls the Seagull task queue and serves the
 * projected rows as a read-only Remote service (`ctx.rockTasks`). The overview
 * and task-management panels render this list.
 *
 * ```yaml
 * - id: rock-tasks
 *   name: '@ytpo-ai/rock-tasks'
 *   config:
 *     tasksUrl: http://127.0.0.1:3000/v1/connectors/gateway/tasks
 *     employeeId: employee-a
 * ```
 *
 * @module @ytpo-ai/rock-tasks
 */
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { projectsFrom, taskFrom, tasksFrom } from './tasks.ts'
import { presetForToolType } from '@ytpo-ai/rock-bot-manager'
import type { BotRow } from '@ytpo-ai/rock-bot-manager'
import { TaskArchiveStore } from './work-records.ts'
import type { ArchivedTaskSummary, RockOverview, TaskBot, TaskSummary, TaskWorkRecord } from './types.ts'
import { foldOverview, type OverviewAdapterLog } from './overview.ts'
import { botMayRunTask } from './project-token.ts'
import {
  DISPATCH_SESSION_PREFIX,
  VERIFY_SESSION_PREFIX,
  buildDispatchPrompt,
  buildVerifyPrompt,
  tasksAwaitingDispatch,
  tasksAwaitingLaunch,
  tasksAwaitingVerification,
} from './orchestration.ts'

export type * from './types.ts'
export { botMayRunTask, botSelectionBlock } from './project-token.ts'
export type { BotSelectionBlock } from './project-token.ts'

/** Skill body fetched from the cloud for prompt/runtime injection. */
interface TaskSkillBody {
  id: string
  name: string
  slug: string
  description: string
  content?: string
}

/** Interval between project-list syncs (mirrors gateway projects into the workspace). */
const PROJECT_SYNC_INTERVAL_MS = 60_000

/** Interval between orchestration polls (default 60s; `0` disables the poller). */
const DEFAULT_ORCHESTRATION_INTERVAL_MS = 60_000

/** Preset/provider used by the exclusive-assistant orchestration session. */
const ASSISTANT_PRESET = 'assistant'
const ASSISTANT_PROVIDER = 'seagull-cloud'

/** Deployment-owned gateway facts; patchable from cordis.yml. */
export interface Config {
  /** Full tasks endpoint URL (no query). */
  tasksUrl: string
  /** Employee id the tasks endpoint filters by. */
  employeeId: string
  /** Durable archive index file path. */
  indexPath?: string
  /** Interval between orchestration polls in milliseconds (default 60000; `0` disables). */
  orchestrationIntervalMs?: number
}

/** Remote service carrying the projected task queue. */
export default class RockTasksController extends TypertRemoteService {
  static inject = ['sessions', 'rockWorkspace']
  static Config: z<Config> = z.object({
    tasksUrl: z.string().default(''),
    employeeId: z.string().min(1).default(''),
    indexPath: z.string().min(1),
    orchestrationIntervalMs: z.number().default(DEFAULT_ORCHESTRATION_INTERVAL_MS),
  })

  private readonly config: Config
  private readonly records: TaskArchiveStore
  private projects: Array<{ id: string; name: string; slug?: string }> = []
  private dispatchSessionId: SessionId | undefined
  private verifySessionId: SessionId | undefined
  private orchestrationPolling = false
  private readonly taskSessions = new Map<string, SessionId>()
  private autoAssignEnabled = false

  constructor(ctx: Context, config: Config) {
    super(ctx, 'rockTasks')
    this.config = config
    const workspace = ctx.get('rockWorkspace') as {
      resolveTaskPath(taskId: string, projectId?: string | null): string
      rootPath(): string | null
      rockDataDir(): string
      onReady(listener: () => void): () => void
    } | undefined
    const indexPath = config.indexPath ?? (() => workspace === undefined ? '' : join(workspace.rockDataDir(), 'archive-index.json'))
    this.records = new TaskArchiveStore({
      resolvePath: (taskId, projectId) => {
        if (workspace === undefined) throw new Error('rockWorkspace service unavailable')
        return workspace.resolveTaskPath(taskId, projectId)
      },
      rootPath: () => workspace?.rootPath() ?? null,
      indexPath,
    })
    this.records.replay()
    // Mirror the employee-visible projects into the workspace (slug → directory)
    // once the workspace exists, so project tasks resolve their directory name
    // before any session launches.
    ctx.effect(() => {
      if (workspace === undefined) return () => {}
      let timer: ReturnType<typeof setInterval> | undefined
      let orchestrationTimer: ReturnType<typeof setInterval> | undefined
      const orchestrationIntervalMs = config.orchestrationIntervalMs ?? DEFAULT_ORCHESTRATION_INTERVAL_MS
      const dispose = workspace.onReady(() => {
        this.loadAssistantState()
        void this.syncProjects()
        timer = setInterval(() => { void this.syncProjects() }, PROJECT_SYNC_INTERVAL_MS)
        timer.unref()
        if (orchestrationIntervalMs > 0) {
          orchestrationTimer = setInterval(() => { void this.pollOrchestration() }, orchestrationIntervalMs)
          orchestrationTimer.unref()
        }
      })
      return () => {
        dispose()
        if (timer !== undefined) clearInterval(timer)
        if (orchestrationTimer !== undefined) clearInterval(orchestrationTimer)
      }
    }, 'rock-tasks: workspace-ready syncProjects + orchestration intervals')
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      this.records.record(String(session.id), event)
      this.trackActiveSession(String(session.id), event)
    })
    ctx.on('session/disposed', (session: Session) => {
      this.forgetSession(String(session.id))
    })
  }

  /** All projected tasks for the configured employee, in queue order. */
  @Remote
  async listTasks(): Promise<TaskSummary[]> {
    return this.fetchTasks()
  }

  /** Employee-visible projects (mirrored by `syncProjects`) for resolving project names. */
  @Remote
  listProjects(): Array<{ id: string; name: string; slug?: string }> {
    return this.projects
  }

  /**
   * Aggregate the console overview: counts, per-period totals, and a per-bot leaderboard.
   * Task counts come from the cloud queue (pollTasks, includes terminal tasks); token totals
   * come from the local adapter request log. Periods use Asia/Shanghai day/week/month bounds.
   * @returns counts plus today/week/month task-token totals and the per-bot leaderboard.
   */
  @Remote
  async overview(): Promise<RockOverview> {
    const [tasks, bots] = await Promise.all([this.fetchTasks(), this.listBots()])
    const projects = this.listProjects()
    const adapter = this.ctx.get('rockLlmAdapter') as AdapterLogSource | undefined
    const logs = adapter === undefined ? [] : await adapter.all()
    return foldOverview(tasks, bots, projects, logs, new Date())
  }

  /** All employee-visible bots (claimed ∪ assistant ∪ local) for the execute dialog. */
  @Remote
  async listBots(): Promise<TaskBot[]> {
    const bots = this.ctx.get('rockBots') as {
      listBotsUnified(): Promise<BotRow[]>
    } | undefined
    if (bots === undefined) return []
    try {
      const rows = await bots.listBotsUnified()
      return rows.map(botRowToTaskBot)
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: listBots failed: ${messageOf(error)}`)
      return []
    }
  }

  /** Durable agent-tool work records for one task (tool.call / tool.result). */
  @Remote
  listWorkRecords(taskId: string): TaskWorkRecord[] {
    return this.records.list(taskId)
  }

  /** Archived task index for the history tab (read from the local workspace). */
  @Remote
  listArchivedTasks(): ArchivedTaskSummary[] {
    return this.records.listArchived()
  }

  /** Full archive for one task: summary plus all recorded lines. */
  @Remote
  getArchivedTask(taskId: string): { summary: ArchivedTaskSummary | null; records: TaskWorkRecord[] } {
    return this.records.getArchived(taskId)
  }

  /** Whether auto-dispatch is enabled. */
  @Remote
  getAutoAssignEnabled(): boolean {
    return this.autoAssignEnabled
  }

  /** Enable/disable auto-dispatch; requires the assistant's MCP tools to be on first. */
  @Remote
  async setAutoAssignEnabled(enabled: boolean): Promise<boolean> {
    if (enabled) {
      const adapter = this.ctx.get('rockLlmAdapter') as { isMcpEnabled(): boolean } | undefined
      if (adapter === undefined || !adapter.isMcpEnabled()) {
        throw new RemoteError('rockTasks/autoAssignBlocked', 'start the assistant MCP tools before enabling automation', {})
      }
    }
    this.autoAssignEnabled = enabled
    this.saveAssistantState()
    return this.autoAssignEnabled
  }

  /** Assign the task to a bot, launch its thin-relay session, and return the updated task. */
  @Remote
  async runTask(taskId: string, botId: string): Promise<TaskSummary> {
    // Validate the binding before the gateway assigns the task: an unbound bot
    // would receive work it cannot launch.
    if (this.resolveToolType(botId) === undefined) {
      throw new RemoteError('rockTasks/launchFailed', `bot "${botId}" has no execution backend; bind one in Bot management`, {})
    }
    const task = await this.fetchTask(taskId)
    if (task === null) {
      throw new RemoteError('rockTasks/runFailed', `task "${taskId}" is not in the employee task queue`, {})
    }
    // Validate ownership before assigning: another project's bot (or a project
    // bot on a global task) must not receive the work in the first place.
    this.assertDispatchAllowed(task, botId)
    this.requireBotProjectAuth(botId)
    const assigned = await this.postTaskAction(taskId, botId, 'run')
    try {
      const sessionId = await this.launchSession(botId, assigned)
      this.taskSessions.set(taskId, sessionId)
    } catch (error) {
      throw new RemoteError(
        'rockTasks/launchFailed',
        `task assigned but session launch failed: ${messageOf(error)}`,
        {},
        { cause: error },
      )
    }
    return assigned
  }

  /** Submit the task for review (bot-completed → awaiting-review). */
  @Remote
  async submitTask(taskId: string, botId: string): Promise<TaskSummary> {
    const task = await this.postTaskAction(taskId, botId, 'submit')
    try {
      this.records.ensureReceipt(taskId, {
        outcome: 'partial',
        summary: `任务已提交验收（bot: ${botId}）`,
        reportedBy: botId,
        completedAt: new Date().toISOString(),
      })
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: fallback receipt failed for ${taskId}: ${messageOf(error)}`)
    }
    return task
  }

  /** Continue the task (awaiting-review → in-progress). */
  @Remote
  continueTask(taskId: string, botId: string): Promise<TaskSummary> {
    return this.postTaskAction(taskId, botId, 'continue')
  }

  /** Accept or reject a task under review (assignee permission enforced by the gateway). */
  @Remote
  reviewTask(taskId: string, resolution: 'accepted' | 'rejected', reason: string): Promise<TaskSummary> {
    return this.postReview(taskId, resolution, reason)
  }

  /** POST one task action to the gateway and return the updated task. */
  private async postTaskAction(
    taskId: string,
    botId: string,
    action: 'run' | 'submit' | 'continue',
  ): Promise<TaskSummary> {
    const url = this.resolveTasksUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) {
      throw new RemoteError('rockTasks/unconfigured', 'tasksUrl or employeeId unconfigured', {})
    }
    const requestUrl = `${url}/${encodeURIComponent(taskId)}/${action}`
    this.ctx.logger.info(`rock-tasks: ${action} task=${taskId} bot=${botId} employee=${employeeId}`)
    try {
      const response = await fetch(requestUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ employeeId, agentBotId: botId }),
      })
      if (!response.ok) {
        throw new RemoteError('rockTasks/runFailed', `${action} task failed HTTP ${response.status}`, {})
      }
      const task = taskFrom(await response.json())
      if (task === null) throw new RemoteError('rockTasks/runFailed', `${action} task returned a malformed task`, {})
      return task
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw new RemoteError('rockTasks/runFailed', messageOf(error), {}, { cause: error })
    }
  }

  /** POST an accept/reject review to the gateway and return the updated task. */
  private async postReview(taskId: string, resolution: 'accepted' | 'rejected', reason: string): Promise<TaskSummary> {
    const url = this.resolveTasksUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) {
      throw new RemoteError('rockTasks/unconfigured', 'tasksUrl or employeeId unconfigured', {})
    }
    const requestUrl = `${url}/${encodeURIComponent(taskId)}/review`
    this.ctx.logger.info(`rock-tasks: review task=${taskId} resolution=${resolution} employee=${employeeId}`)
    try {
      const response = await fetch(requestUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ employeeId, resolution, reason }),
      })
      if (!response.ok) {
        throw new RemoteError('rockTasks/runFailed', `review task failed HTTP ${response.status}`, {})
      }
      const task = taskFrom(await response.json())
      if (task === null) throw new RemoteError('rockTasks/runFailed', 'review task returned a malformed task', {})
      return task
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw new RemoteError('rockTasks/runFailed', messageOf(error), {}, { cause: error })
    }
  }

  /** Resolve the bot's bound toolType from the identity service; `undefined` when unbound. */
  private resolveToolType(botId: string): string | undefined {
    const identity = this.ctx.get('seagullIdentity') as { toolBindingOf(id: string): string | undefined } | undefined
    return identity?.toolBindingOf(botId)
  }

  /** Resolve the bot's default reasoning level from the identity service; `undefined` when unset. */
  private resolveBotReasoning(botId: string): { enabled: boolean; effort?: string } | undefined {
    const identity = this.ctx.get('seagullIdentity') as {
      reasoningOf(id: string): { enabled: boolean; effort?: string } | undefined
    } | undefined
    return identity?.reasoningOf(botId)
  }

  /**
   * Resolve the bot's bound upstream model id (the model the deploy flow wrote
   * into the relay provider), or the `seagull-relay` placeholder. This is the
   * model the child backend must select so its LLM routes through rock-llm-relay.
   * @param botId - the claimed bot id.
   * @returns the bound model id, or `seagull-relay` when the identity has none.
   */
  private resolveBotModel(botId: string): string {
    const identity = this.ctx.get('seagullIdentity') as { modelOf(id: string): string } | undefined
    return identity?.modelOf(botId) ?? 'seagull-relay'
  }

  /**
   * Resolve the current employee's dedicated personal assistant id from the
   * identity service, or undefined when the employee has no claimed assistant.
   * The thin-relay shell launches under this assistant; the execution bot stays
   * the delegated child executor's identity.
   */
  private resolveAssistantId(): string | undefined {
    const identity = this.ctx.get('seagullIdentity') as {
      getAssistants(): readonly { agentBotId: string }[]
    } | undefined
    return identity?.getAssistants()[0]?.agentBotId
  }

  /** Resolve the bot's owning project id and number from the identity claims. */
  private resolveBotIdentity(botId: string): { projectId?: string; no?: string } | undefined {
    const identity = this.ctx.get('seagullIdentity') as {
      getClaims(): readonly { agentBotId: string; no?: string; projectId?: string }[]
      getAssistants(): readonly { agentBotId: string; no?: string; projectId?: string }[]
    } | undefined
    if (identity === undefined) return undefined
    const ref = [...identity.getClaims(), ...identity.getAssistants()].find(item => item.agentBotId === botId)
    if (ref === undefined) return undefined
    return {
      ...(ref.projectId === undefined || ref.projectId === '' ? {} : { projectId: ref.projectId }),
      ...(ref.no === undefined || ref.no === '' ? {} : { no: ref.no }),
    }
  }

  /** Resolve the project bot-auth key from the project manager (independent of enable/disable). */
  private projectAuthOf(projectId: string): { enabled: boolean; botAuthKey?: string } | undefined {
    const projects = this.ctx.get('rockProjects') as {
      resolveProjectAuth(projectId: string): { enabled: boolean; botAuthKey?: string } | undefined
    } | undefined
    return projects?.resolveProjectAuth(projectId)
  }

  /**
   * Ensure a project task's `.seagull/project.json` exists so the bot identity
   * skill can mint a project token that declares the working project.
   */
  private ensureTaskProjectFile(projectId: string): void {
    const projects = this.ctx.get('rockProjects') as {
      ensureProjectFile(projectId: string): void
    } | undefined
    projects?.ensureProjectFile(projectId)
  }

  /** Reject a dispatch whose bot and task project ownership do not match. */
  private assertDispatchAllowed(task: TaskSummary, botId: string): void {
    const bot = this.resolveBotIdentity(botId)
    if (botMayRunTask(bot?.projectId, task.projectId)) return
    throw new RemoteError(
      'rockTasks/botNotAllowed',
      `bot "${botId}" belongs to project "${bot?.projectId ?? '(unknown)'}" and cannot run task "${task.id}" in project "${task.projectId ?? '(global)'}"`,
      {},
    )
  }

  /** Require a project bot's owning project to have a readable auth key before launching. */
  private requireBotProjectAuth(botId: string): void {
    const projectId = this.resolveBotIdentity(botId)?.projectId?.trim() ?? ''
    if (projectId.length === 0) return
    const auth = this.projectAuthOf(projectId)
    if (auth === undefined || auth.botAuthKey === undefined || auth.botAuthKey.length === 0) {
      throw new RemoteError(
        'rockTasks/projectKeyUnavailable',
        `bot "${botId}" belongs to project "${projectId}" which has no bot-auth key; enable the project in Project management`,
        {},
      )
    }
  }

  /**
   * Run one orchestration poll round (timer entrypoint; also callable directly for
   * diagnostics/tests). Auto-launches execution sessions for in-progress tasks that
   * have no active session, then independently launches the exclusive-assistant
   * dispatch session for pending tasks and the verification session for
   * bot-completed tasks (each single-flight, neither blocks the other).
   */
  async pollOrchestration(): Promise<void> {
    if (this.orchestrationPolling) return
    const url = this.resolveTasksUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) return
    this.orchestrationPolling = true
    try {
      const tasks = await this.fetchTasks()
      // Drop session bindings whose task left in-progress (completed/reprocessed).
      const inProgressIds = new Set(tasks.filter(task => task.status === 'in-progress').map(task => task.id))
      for (const taskId of [...this.taskSessions.keys()]) {
        if (!inProgressIds.has(taskId)) this.taskSessions.delete(taskId)
      }
      for (const task of tasksAwaitingLaunch(tasks)) {
        if (this.taskSessions.has(task.id)) continue
        await this.autoLaunchTaskSession(task)
      }
      // 自动化关闭：本轮不自动派发/核验，仅保留任务拉取与执行会话恢复。
      if (!this.autoAssignEnabled) return
      if (tasksAwaitingDispatch(tasks).length > 0 && this.dispatchSessionId === undefined) {
        await this.launchAssistantSession('dispatch')
      }
      if (tasksAwaitingVerification(tasks).length > 0 && this.verifySessionId === undefined) {
        await this.launchAssistantSession('verify')
      }
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: orchestration poll failed: ${messageOf(error)}`)
    } finally {
      this.orchestrationPolling = false
    }
  }

  /** Launch the execution session for an in-progress task that has no active session. */
  private async autoLaunchTaskSession(task: TaskSummary): Promise<void> {
    const botId = task.executorId
    try {
      if (this.resolveToolType(botId) === undefined) {
        this.ctx.logger.warn(`rock-tasks: auto-launch skipped task=${task.id}: bot "${botId}" has no execution backend`)
        return
      }
      this.assertDispatchAllowed(task, botId)
      this.requireBotProjectAuth(botId)
      const sessionId = await this.launchSession(botId, task)
      this.taskSessions.set(task.id, sessionId)
      this.ctx.logger.info(`rock-tasks: auto-launched execution session ${String(sessionId)} for task=${task.id} bot=${botId}`)
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: auto-launch task=${task.id} bot=${botId} failed: ${messageOf(error)}`)
    }
  }

  /** Launch the single-flight exclusive-assistant session for one orchestration phase. */
  private async launchAssistantSession(kind: 'dispatch' | 'verify'): Promise<void> {
    const assistantId = this.resolveAssistantId()
    if (assistantId === undefined) {
      this.ctx.logger.warn('rock-tasks: no personal assistant claimed; skipping orchestration')
      return
    }
    const agentPresets = this.ctx.get('agentPresets') as {
      resolve(id: string): Promise<{ id: string }>
      acquireScope(id: string): Promise<{ key: unknown } & AsyncDisposable>
      mount(ctx: Context, id: string): Promise<unknown>
    } | undefined
    const agents = this.ctx.get('agents') as {
      create(options: {
        sessionId: SessionId
        meta?: { agentPreset?: string }
        agentOptions?: AgentOptions
        setup?: (agentCtx: Context) => Promise<void>
      }): Promise<{ agent: { followup(message: unknown): void } }>
    } | undefined
    if (agentPresets === undefined) throw new Error('agentPresets service unavailable')
    if (agents === undefined) throw new Error('agents service unavailable')

    const prefix = kind === 'dispatch' ? DISPATCH_SESSION_PREFIX : VERIFY_SESSION_PREFIX
    const prompt = kind === 'dispatch' ? buildDispatchPrompt() : buildVerifyPrompt()
    const sessionId = brandString<SessionId>(`${prefix}${randomUUID()}`)
    // Claim the single-flight slot before awaiting so overlapping polls cannot double-launch.
    if (kind === 'dispatch') this.dispatchSessionId = sessionId
    else this.verifySessionId = sessionId
    try {
      const preset = await agentPresets.resolve(ASSISTANT_PRESET)
      await using scope = await agentPresets.acquireScope(preset.id)
      void scope
      const workspace = this.ctx.get('rockWorkspace') as { rootPath(): string | null } | undefined
      const cwd = workspace?.rootPath() ?? null
      const agentOptions: AgentOptions = {
        provider: ASSISTANT_PROVIDER,
        model: this.resolveBotModel(assistantId),
        agentId: assistantId,
      }
      const handle = await agents.create({
        sessionId,
        meta: { agentPreset: preset.id, ...(cwd === null ? {} : { cwd }) },
        agentOptions,
        setup: async (agentCtx) => {
          await agentPresets.mount(agentCtx, preset.id)
          await (this.ctx.get('rockLlmAdapter') as {
            mountAssistantMcp(agentCtx: Context): Promise<void>
          })?.mountAssistantMcp(agentCtx)
        },
      })
      if (cwd !== null) {
        await this.attachToWorkspace(String(sessionId), cwd)
      }
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }))
      this.ctx.logger.info(`rock-tasks: launched ${kind} session ${String(sessionId)}`)
      await this.registerSession(assistantId, String(sessionId)).catch((error: unknown) => {
        this.ctx.logger.warn(`rock-tasks: ${kind} session registration failed for ${String(sessionId)}: ${messageOf(error)}`)
      })
    } catch (error) {
      this.clearOrchestrationSession(sessionId)
      this.ctx.logger.warn(`rock-tasks: ${kind} launch failed: ${messageOf(error)}`)
    }
  }

  /** Release whichever single-flight orchestration slot owns `sessionId`. */
  private clearOrchestrationSession(sessionId: string): void {
    if (this.dispatchSessionId !== undefined && sessionId === this.dispatchSessionId) {
      this.dispatchSessionId = undefined
      this.ctx.logger.info(`rock-tasks: dispatch session ended session=${sessionId}`)
    }
    if (this.verifySessionId !== undefined && sessionId === this.verifySessionId) {
      this.verifySessionId = undefined
      this.ctx.logger.info(`rock-tasks: verify session ended session=${sessionId}`)
    }
  }

  /**
   * Release the single-flight orchestration binding when its turn ends.
   *
   * Execution-session bindings (`taskSessions`) are deliberately NOT released
   * here. The thin-relay delegation tool is fire-and-forget: the delegator
   * shell's turn ends right after it dispatches the subagent, while the real
   * execution keeps running in the background (its result arrives later as a
   * completion notice). Releasing on `turn/end` would let the next poll
   * re-launch a fresh session for a still-in-progress task every interval,
   * accumulating orphaned executor sessions. The binding is instead released by
   * {@link pollOrchestration} once the task leaves `in-progress`.
   */
  private trackActiveSession(sessionId: string, event: SessionEvent): void {
    if (event.type !== 'turn/end') return
    this.clearOrchestrationSession(sessionId)
  }

  /**
   * Release the single-flight orchestration binding when a session is disposed.
   * Execution-session bindings are kept: a disposed delegator shell does not
   * imply the fire-and-forget subagent finished, and the task-status cleanup in
   * {@link pollOrchestration} is the authoritative release point.
   */
  private forgetSession(sessionId: string): void {
    this.clearOrchestrationSession(sessionId)
  }

  /** Fetch one employee-visible task from the cloud queue before dispatching it. */
  private async fetchTask(taskId: string): Promise<TaskSummary | null> {
    const tasks = await this.fetchTasks()
    return tasks.find(task => task.id === taskId) ?? null
  }

  /** Launch the bot's thin-relay session and submit the task as its first message. */
  private async launchSession(botId: string, task: TaskSummary): Promise<SessionId> {
    const toolType = this.resolveToolType(botId)
    if (toolType === undefined) throw new Error(`bot "${botId}" has no execution backend`)
    const presetId = presetForToolType(toolType)

    // Services the thin-relay session depends on; read through ctx.get so the
    // lookup is not topology-sensitive (the property proxy is reserved for
    // declared injections, which this plugin does not list).
    const agentPresets = this.ctx.get('agentPresets') as {
      resolve(id: string): Promise<{ id: string }>
      acquireScope(id: string): Promise<{ key: unknown } & AsyncDisposable>
      mount(ctx: Context, id: string): Promise<unknown>
    } | undefined
    const agents = this.ctx.get('agents') as {
      create(options: {
        sessionId: SessionId
        meta?: { agentPreset?: string }
        agentOptions?: AgentOptions
        setup?: (agentCtx: Context) => Promise<void>
      }): Promise<{ agent: { followup(message: unknown): void } }>
    } | undefined

    if (agentPresets === undefined) throw new Error('agentPresets service unavailable')
    if (agents === undefined) throw new Error('agents service unavailable')

    // Fetch skill bodies from the cloud. The thin-relay delegates to an
    // external subagent (codex/opencode/dsh) as a separate process, so the
    // skill content is injected into the task prompt it forwards.
    const skillBodies = await this.fetchTaskSkills(task.id)
    if (task.projectId) this.ensureTaskProjectFile(task.projectId)
    const no = this.resolveBotIdentity(botId)?.no?.trim() ?? ''
    // The shell runs as the employee's personal assistant (or the execution bot
    // as a fallback when no assistant is claimed); the execution bot id is
    // carried separately so the delegated child executor keeps executing as it.
    const shellId = this.resolveAssistantId() ?? botId

    this.ctx.logger.info(`rock-tasks: launchSession resolving preset ${presetId}`)
    const preset = await agentPresets.resolve(presetId)
    this.ctx.logger.info(`rock-tasks: launchSession preset ${presetId} resolved`)
    await using scope = await agentPresets.acquireScope(preset.id)
    void scope

    const sessionId = brandString<SessionId>(`${shellId}-${randomUUID()}`)
    const reasoning = this.resolveBotReasoning(shellId)
    const agentOptions: AgentOptions = {
      provider: 'seagull-cloud',
      model: this.resolveBotModel(shellId),
      agentId: shellId,
      executionBotId: botId,
      ...reasoning === undefined || reasoning.effort === undefined
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(reasoning.effort) },
    }
    const workspace = this.ctx.get('rockWorkspace') as {
      rootPath(): string | null
      resolveProjectDir(projectId: string): string
    } | undefined
    // Refresh the project slug map so a project task resolves its directory name
    // (slug) rather than falling back to the raw projectId.
    if (task.projectId) {
      await this.syncProjects()
    }
    // Project tasks run inside their project directory; global tasks run at the workspace root.
    const cwd = task.projectId
      ? workspace?.resolveProjectDir(task.projectId) ?? null
      : workspace?.rootPath() ?? null
    this.ctx.logger.info(`rock-tasks: launchSession creating agent ${sessionId} (cwd=${cwd ?? '(default)'})`)
    const handle = await agents.create({
      sessionId,
      meta: { agentPreset: preset.id, ...(cwd === null ? {} : { cwd }) },
      agentOptions,
      setup: async (agentCtx) => {
        await agentPresets.mount(agentCtx, preset.id)
      },
    })
    this.ctx.logger.info(`rock-tasks: launchSession agent ${sessionId} created`)

    // Attach the launched session to the DSH workspace owning its cwd so it groups correctly.
    if (cwd !== null) {
      await this.attachToWorkspace(String(sessionId), cwd)
    }

    // Create the per-task archive and bind the session so work records are attributed.
    this.records.openTask(task, botId, String(sessionId), cwd)

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: this.taskPrompt(task, botId, no, skillBodies) }],
      source: { kind: 'user' },
    }))
    this.ctx.logger.info(`rock-tasks: launchSession followup submitted for ${sessionId}`)

    await this.registerSession(botId, String(sessionId), task.id).catch((error: unknown) => {
      this.ctx.logger.warn(`rock-tasks: session registration failed for ${sessionId}: ${messageOf(error)}`)
    })
    return sessionId
  }

  /**
   * Build the task prompt with the task context + receipt contract,
   * prepending skill content for codex/opencode tools.
   */
  private taskPrompt(
    task: TaskSummary,
    botId: string,
    no: string,
    skillBodies?: TaskSkillBody[] | null,
  ): string {
    const prompt = [task.title, task.description].filter(text => text.length > 0).join('\n\n')
    const workspace = this.ctx.get('rockWorkspace') as {
      resolveTaskPath(taskId: string, projectId?: string | null): string
    } | undefined
    const receiptPath = workspace?.resolveTaskPath(task.id, task.projectId || null) ?? ''

    let skillPrefix = ''
    if (skillBodies && skillBodies.length > 0) {
      const blocks = skillBodies.map((s) => {
        const body = s.content ?? ''
        return `<skill_content name="${escapeAttr(s.slug)}">\n<skill_instructions>\n${body}\n</skill_instructions>\n</skill_content>`
      })
      skillPrefix = `\n\n以下技能指令在执行任务时应遵循：\n\n${blocks.join('\n\n')}\n\n---\n\n`
    }

    const identityLine = no.length === 0 ? '' : `\n- 首先激活 \`bot-${no.toLowerCase()}\` 身份 skill，以 bot 身份执行任务（按 skill 生成并注册 bot 会话 token）。`
    return `${skillPrefix}${prompt}\n\n---\n执行要求：${identityLine}\n- 执行任务时优先遵循目标仓库根目录的 AGENTS.md（含开工前必读文档与 Git 工作流规范）。\n\n任务上下文：\n- taskId: ${task.id}\n- projectId: ${task.projectId ?? '(无)'}\n- botId: ${botId}\n- 任务归档文件（追加回执到此文件）: ${receiptPath}`
  }

  /** Register the launched DSH session (sessionId → bot + taskId) so the gateway can validate reported events and link them to the task. */
  private async registerSession(botId: string, sessionId: string, taskId?: string): Promise<void> {
    const url = this.resolveTasksUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) return
    const sessionsUrl = `${url.replace(/\/tasks$/, '')}/sessions`
    const onboarding = this.ctx.get('rockOnboarding') as { getRecord(): { key: string } | null } | undefined
    const key = onboarding?.getRecord()?.key ?? ''
    const response = await fetch(sessionsUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ employeeId, agentBotId: botId, sessionId, ...(taskId === undefined ? {} : { taskId }) }),
    })
    if (!response.ok) throw new Error(`register session failed HTTP ${response.status}`)
  }

  /** Fetch the cloud task queue; an empty list when unconfigured or unreachable. */
  private async fetchTasks(): Promise<TaskSummary[]> {
    const url = this.resolveTasksUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) {
      this.ctx.logger.warn('rock-tasks: tasksUrl or employeeId unconfigured; returning an empty task list')
      return []
    }
    const requestUrl = `${url}?employeeId=${encodeURIComponent(employeeId)}`
    try {
      const response = await fetch(requestUrl)
      if (!response.ok) {
        this.ctx.logger.warn(`rock-tasks: tasks fetch failed HTTP ${response.status} for ${requestUrl}`)
        return []
      }
      const tasks = tasksFrom(await response.json())
      this.ctx.logger.info(`rock-tasks: fetched ${tasks.length} task(s) for employee ${employeeId}`)
      return tasks
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: tasks fetch failed for ${requestUrl}: ${messageOf(error)}`)
      return []
    }
  }

  /** Attach the launched session to the DSH workspace owning its cwd (best-effort). */
  private async attachToWorkspace(sessionId: string, cwd: string): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry') as {
      create(path: string): Promise<{ attachSession(id: string): Promise<void> }>
    } | undefined
    if (registry === undefined) return
    try {
      const workspace = await registry.create(cwd)
      await workspace.attachSession(sessionId)
      this.ctx.logger.info(`rock-tasks: attached session ${sessionId} to workspace ${cwd}`)
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: attach session ${sessionId} to workspace failed: ${messageOf(error)}`)
    }
  }

  /** Fetch employee-visible projects and mirror them into the workspace (slug → directory). */
  private async syncProjects(): Promise<void> {
    const url = this.resolveTasksUrl().replace(/\/tasks$/, '/projects')
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) return
    try {
      const response = await fetch(`${url}?employeeId=${encodeURIComponent(employeeId)}`)
      if (!response.ok) {
        this.ctx.logger.warn(`rock-tasks: projects sync failed HTTP ${response.status} for ${url}`)
        return
      }
      const projects = projectsFrom(await response.json())
      this.projects = projects
      const workspace = this.ctx.get('rockWorkspace') as {
        syncProjects(projects: Array<{ id: string; name: string; slug?: string }>): void
      } | undefined
      workspace?.syncProjects(projects)
      this.ctx.logger.info(`rock-tasks: synced ${projects.length} project(s)`)
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: projects sync failed for ${url}: ${messageOf(error)}`)
    }
  }

  /** Fetch skill bodies from the cloud work-queue skills endpoint. Returns null when unconfigured. */
  private async fetchTaskSkills(taskId: string): Promise<TaskSkillBody[] | null> {
    const url = this.resolveTasksUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) return null
    try {
      const requestUrl = `${url}/${encodeURIComponent(taskId)}/skills`
      const response = await fetch(requestUrl)
      if (!response.ok) {
        this.ctx.logger.warn(`rock-tasks: fetch skills failed HTTP ${response.status}`)
        return null
      }
      const body = (await response.json()) as unknown
      if (Array.isArray(body)) return body as TaskSkillBody[]
      const envelope = (body as { data?: unknown }).data
      if (Array.isArray(envelope)) return envelope as TaskSkillBody[]
      return null
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: fetch skills failed for task ${taskId}: ${messageOf(error)}`)
      return null
    }
  }

  /** Resolve the employee id from the onboarding record, falling back to static config. */
  private resolveEmployeeId(): string {
    const onboarding = this.ctx.get('rockOnboarding') as { getRecord(): { employeeId: string } | null } | undefined
    const record = onboarding?.getRecord()
    if (record?.employeeId) return record.employeeId
    return this.config.employeeId
  }

  /** Resolve the tasks endpoint URL, preferring the onboarding base URL over static config. */
  private resolveTasksUrl(): string {
    const onboarding = this.ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string } | null } | undefined
    const baseUrl = onboarding?.getRecord()?.baseUrl
    if (baseUrl) return `${baseUrl}/v1/connectors/gateway/tasks`
    return this.config.tasksUrl
  }

  /** The auto-assign control state file under `<workspace>/.rock/assistant.json`. */
  private assistantStatePath(): string {
    const workspace = this.ctx.get('rockWorkspace') as { rockDataDir(): string } | undefined
    return workspace === undefined ? '' : join(workspace.rockDataDir(), 'assistant.json')
  }

  /** Load persisted auto-assign state; a missing/corrupt file keeps the default off. */
  private loadAssistantState(): void {
    const path = this.assistantStatePath()
    if (path === '') return
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { autoAssignEnabled?: boolean }
      if (typeof parsed.autoAssignEnabled === 'boolean') this.autoAssignEnabled = parsed.autoAssignEnabled
    } catch {
      // 首次运行无缓存 / 文件损坏：保持默认关闭。
    }
  }

  /** Persist the auto-assign state (best-effort; a failure only logs). */
  private saveAssistantState(): void {
    const path = this.assistantStatePath()
    if (path === '') return
    try {
      writeFileSync(path, JSON.stringify({ autoAssignEnabled: this.autoAssignEnabled }, null, 2))
    } catch (error) {
      this.ctx.logger.warn(`rock-tasks: save auto-assign state failed: ${messageOf(error)}`)
    }
  }
}

/** The local adapter-log read surface the overview folds (an optional service). */
interface AdapterLogSource {
  all(): Promise<OverviewAdapterLog[]>
}

/** A safe, secret-free diagnostic for an unknown thrown value. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

/** Escape a skill slug for safe embedding in XML attribute context. */
function escapeAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

/**
 * Project one unified bot row into the employee-visible `TaskBot` shape: the
 * execute dialog shows the bot's number (falling back to its id), its owning
 * project, and a model display name (`llm.modelName ?? llm.model ?? modelId`).
 * @param row - one `rock-bot-manager` unified bot row.
 * @returns the projected task bot.
 */
export function botRowToTaskBot(row: BotRow): TaskBot {
  const model = row.llm?.modelName ?? row.llm?.model ?? row.modelId
  return {
    id: row.id,
    name: row.name,
    ...(row.no === undefined || row.no === '' ? {} : { no: row.no }),
    ...(row.tool === undefined ? {} : { toolType: row.tool.toolType }),
    source: row.source,
    ...(row.projectId === undefined || row.projectId === '' ? {} : { projectId: row.projectId }),
    ...(row.projectName === undefined || row.projectName === '' ? {} : { projectName: row.projectName }),
    ...(model === undefined || model === '' ? {} : { model }),
    ...(row.modelId === undefined || row.modelId === '' ? {} : { modelId: row.modelId }),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The read-only task queue Remote. */
    rockTasks: RockTasksController
  }
}
