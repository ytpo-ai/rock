/**
 * Rock task vocabulary: one cloud task assigned to a claimed agent bot,
 * projected for the overview and task-management console panels, plus the
 * per-task archive record kinds written into each task JSONL file.
 *
 * @module @ytpo-ai/rock-tasks/types
 */

/** One skill associated with a task, as projected from the cloud work-queue API. */
export interface TaskSkill {
  /** Skill id from the agent_skills collection. */
  id: string
  /** Human-readable skill name. */
  name: string
}

/** One status-transition record from the cloud work-queue API. */
export interface TaskHistoryEntry {
  /** Status before the operation. */
  from: string
  /** Status after the operation. */
  to: string
  /** Transition action (`created` / `assigned` / `submitted` / ...). */
  action: string
  /** Operation time as ISO-8601. */
  at: string
  /** Trigger source (`human-api` / `bot-mcp` / `system`), when recorded. */
  source?: string
  /** Actor kind (`human` / `bot` / `system`), when recorded. */
  actorType?: string
  /** Actor employee or bot id, when recorded. */
  actorId?: string
  /** Transition note, when recorded. */
  note?: string
  /** Status after the operation; absent on history entries written before this field existed. */
  status?: string
}

/** One task from the cloud `work_items` queue, projected for the console. */
export interface TaskSummary {
  /** Task id. */
  id: string
  /** Task kind: `requirement` or `task`. */
  type: string
  /** Human-readable task number (for example `SEAGULL-A0001`), when recorded. */
  number?: string
  /** Display title. */
  title: string
  /** Long description. */
  description: string
  /** Work-queue status. */
  status: string
  /** Done-state sub-result (`accepted` / `rejected`), when the task is done. */
  resolution?: string
  /** Blocked flag (方案 A): overlay on `status`, marked red in place. */
  isBlocked?: boolean
  /** Block reason, when blocked. */
  blockReason?: string
  /** Owning agent bot id; empty when unassigned. */
  executorId: string
  /** Responsible human employee, when recorded. */
  assignee?: string
  /** Project id, when recorded. */
  projectId?: string
  /** Parent requirement id, when recorded. */
  parentId?: string
  /** Plan id referencing the plan document, when recorded (追溯). */
  planId?: string
  /** Task group slug: tasks sharing a slug run serially (开发任务填 planNo；兼容非开发任务分组). */
  groupSlug?: string
  /** Priority (`low` / `medium` / `high`), when recorded. */
  priority?: string
  /** Due date as ISO-8601, when recorded. */
  dueAt?: string
  /** Creation time as ISO-8601. */
  createdAt?: string
  /** Free-form task tags, when recorded. */
  tags?: string[]
  /** Status-transition history, when recorded. */
  history?: TaskHistoryEntry[]
  /** Associated skill information. */
  skills?: TaskSkill[]
}

/** One employee-visible bot the execute dialog can select. */
export interface TaskBot {
  /** Stable bot id (agent bot id for cloud bots, local id for local bots). */
  id: string
  /** Human-readable display name. */
  name: string
  /** bot 工号（如 B0005）；cloud bots only, absent for local bots. */
  no?: string
  /** Execution backend the bot delegates to; absent when the bot is unbound. */
  toolType?: string
  /** Bot source: `claimed` / `assistant` / `local`. */
  source: string
  /** Owning project id; absent for a global (project-less) bot. */
  projectId?: string
  /** Resolved project display name; absent for global bots. */
  projectName?: string
  /** Model display name (`llm.modelName ?? llm.model ?? modelId`). */
  model?: string
  /** Raw model id bound on Seagull (cloud bots only). */
  modelId?: string
}

/** Record kind captured into one task archive file. */
export type TaskWorkRecordType =
  | 'task.definition'
  | 'run.start'
  | 'run.end'
  | 'tool.call'
  | 'tool.result'
  | 'step.start'
  | 'step.end'
  | 'turn.start'
  | 'turn.end'
  | 'assistant.message'
  | 'task.receipt'

/** One durable agent work record for a task. */
export interface TaskWorkRecord {
  /** Owning task id. */
  taskId: string
  /** DSH session that produced the record (event records only). */
  sessionId?: string
  /** Record kind. */
  type: TaskWorkRecordType
  /** ISO-8601 timestamp. */
  timestamp: string
  /** Monotonic session sequence number (session-event records only). */
  seq?: number
  /** Invoked tool id (tool.call / tool.result only). */
  toolId?: string
  /** Raw tool-call arguments (tool.call only). */
  args?: string
  /** Whether the tool result succeeded (tool.result only). */
  ok?: boolean
  /** Tool failure reason (tool.result only). */
  error?: string
  /** Owning step index (step.* / tool.* / assistant.message only). */
  stepId?: number
  /** Owning turn index (step.* / turn.* / assistant.message only). */
  turn?: number
  /** Turn end reason (turn.end only). */
  reason?: string
  /** Owning run id (run.* only). */
  runId?: string
  /** Executing bot id (run.start only). */
  botId?: string
  /** Assistant message text (assistant.message only). */
  text?: string
  /** Token usage (assistant.message / task.receipt only). */
  usage?: { inputTokens?: number; outputTokens?: number }
  /** Structured payload (task.definition snapshot / task.receipt). */
  data?: TaskSummary | TaskReceipt
}

/** The first line of a task archive file. */
export interface TaskHeader {
  type: 'task'
  version: 1
  taskId: string
  projectId: string | null
  createdAt: number
  cwd: string
}

/** The terminal receipt an executing bot writes at task completion. */
export interface TaskReceipt {
  outcome: 'success' | 'failed' | 'partial'
  summary: string
  deliverables?: string[]
  artifactPaths?: string[]
  reportedBy?: string
  completedAt?: string
  usage?: { inputTokens?: number; outputTokens?: number }
}

/** Index entry reconstructed from one archived task file, for the history tab. */
export interface ArchivedTaskSummary {
  id: string
  projectId: string | null
  title: string
  status: string
  resolution?: string
  executorId?: string
  /** Archive creation epoch milliseconds (from the file header). */
  createdAt?: number
  receipt?: TaskReceipt
}

/** The durable task archive index file (the flat thumbnail of all tasks). */
export interface ArchiveIndex {
  version: 1
  tasks: ArchivedTaskSummary[]
}

/** Per-period task/token counters shown in the Rock console overview. */
export interface OverviewPeriodMetrics {
  /** Executed (in-progress or later) task count in the period. */
  tasks: number
  /** Consumed token count in the period. */
  tokens: number
}

/** Per-period totals incl. the accepted/assigned task-ratio counters. */
export interface OverviewTotalsMetrics extends OverviewPeriodMetrics {
  /** Accepted task count (status=done 且 resolution=accepted). */
  accepted: number
  /** Assigned task count (executorId 非空 且非 cancelled). */
  assigned: number
}

/** One bot's per-period task/token counters in the Rock console overview leaderboard. */
export interface OverviewBotRow {
  /** Owning agent bot id. */
  botId: string
  /** Human-readable bot display name. */
  botName: string
  today: OverviewPeriodMetrics
  week: OverviewPeriodMetrics
  month: OverviewPeriodMetrics
}

/** Aggregated Rock console overview: counts, per-period totals, and per-bot leaderboard. */
export interface RockOverview {
  counts: { bots: number; projects: number; executing: number; pendingReview: number }
  totals: { today: OverviewTotalsMetrics; week: OverviewTotalsMetrics; month: OverviewTotalsMetrics }
  byBot: OverviewBotRow[]
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'rockTasks/unconfigured': Record<string, never>
    'rockTasks/runFailed': Record<string, never>
    'rockTasks/launchFailed': Record<string, never>
    'rockTasks/botNotAllowed': Record<string, never>
    'rockTasks/projectKeyUnavailable': Record<string, never>
    'rockTasks/autoAssignBlocked': Record<string, never>
  }
}
