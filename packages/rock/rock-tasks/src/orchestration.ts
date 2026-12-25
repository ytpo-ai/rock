/**
 * Orchestration helpers for the exclusive-assistant task dispatcher
 * (REQ-0260) and completion verifier (REQ-0261), split into independent
 * dispatch and verify sessions by REQ-0270: select the tasks a poll round
 * should dispatch, verify, or auto-launch, and build the minimal trigger
 * prompt that points the assistant at the matching skill (fetched with
 * `skill_get`).
 *
 * @module @ytpo-ai/rock-tasks/orchestration
 */
import type { TaskSummary } from './types.ts'

/** Session id prefix for exclusive-assistant dispatch sessions. */
export const DISPATCH_SESSION_PREFIX = 'assistant-dispatch-'

/** Session id prefix for exclusive-assistant verification sessions. */
export const VERIFY_SESSION_PREFIX = 'assistant-verify-'

/**
 * Unblocked tasks awaiting dispatch.
 * @param tasks - employee-visible tasks in queue order.
 * @returns the unblocked `pending` tasks.
 */
export function tasksAwaitingDispatch(tasks: TaskSummary[]): TaskSummary[] {
  return tasks.filter(task => task.isBlocked !== true && task.status === 'pending')
}

/**
 * Unblocked tasks awaiting completion verification.
 * @param tasks - employee-visible tasks in queue order.
 * @returns the unblocked `bot-completed` tasks.
 */
export function tasksAwaitingVerification(tasks: TaskSummary[]): TaskSummary[] {
  return tasks.filter(task => task.isBlocked !== true && task.status === 'bot-completed')
}

/**
 * In-progress tasks that already carry an executor.
 * @param tasks - employee-visible tasks in queue order.
 * @returns the unblocked `in-progress` tasks with a non-empty executor.
 */
export function tasksAwaitingLaunch(tasks: TaskSummary[]): TaskSummary[] {
  return tasks.filter(task =>
    task.isBlocked !== true && task.status === 'in-progress' && task.executorId.trim().length > 0,
  )
}

/**
 * Build the minimal trigger prompt for a dispatch session.
 * @returns the prompt instructing the assistant to load `rock-task-dispatch` via `skill_get`.
 */
export function buildDispatchPrompt(): string {
  return [
    '请用 `skill_get` 取回 `rock-task-dispatch` skill 全文并严格照做，完成本轮待执行任务的自动派发。',
  ].join('\n')
}

/**
 * Build the minimal trigger prompt for a verification session.
 * @returns the prompt instructing the assistant to load `rock-task-verify` via `skill_get`.
 */
export function buildVerifyPrompt(): string {
  return [
    '请用 `skill_get` 取回 `rock-task-verify` skill 全文并严格照做，完成本轮 bot-completed 任务的完工核验。',
  ].join('\n')
}
