/**
 * Orchestration helpers for the exclusive-assistant task dispatcher
 * (REQ-0260): select the tasks a poll round should orchestrate or auto-launch
 * and build the prompt that carries the task list, candidate bots, and the
 * A/B/C + session/plan rules into the assistant session.
 *
 * @module @ytpo-ai/rock-tasks/orchestration
 */
import type { TaskBot, TaskSummary } from './types.ts'

/** Session id prefix for exclusive-assistant orchestration sessions. */
export const ORCHESTRATION_SESSION_PREFIX = 'assistant-orchestration-'

/** A task is orchestrated while it waits for dispatch (`pending`) or verification (`bot-completed`). */
export function orchestrationTasks(tasks: TaskSummary[]): TaskSummary[] {
  return tasks.filter(task =>
    task.isBlocked !== true && (task.status === 'pending' || task.status === 'bot-completed'),
  )
}

/** In-progress tasks that already carry an executor are auto-launched when no session is active. */
export function tasksAwaitingLaunch(tasks: TaskSummary[]): TaskSummary[] {
  return tasks.filter(task =>
    task.isBlocked !== true && task.status === 'in-progress' && task.executorId.trim().length > 0,
  )
}

/** Inputs packed into the orchestration prompt. */
export interface OrchestrationPromptInput {
  /** Tasks to orchestrate (pending / bot-completed), in queue order. */
  tasks: TaskSummary[]
  /** Employee-visible bots from the local view (authoritative data comes from bot.list). */
  bots: TaskBot[]
  /** Employee-visible projects for name resolution. */
  projects: Array<{ id: string; name: string; slug?: string }>
}

/** Build the exclusive-assistant orchestration prompt (tasks + candidate bots + rules). */
export function buildOrchestrationPrompt(input: OrchestrationPromptInput): string {
  const projectName = new Map(input.projects.map(project => [project.id, project.name]))
  const tasks = input.tasks.map((task, index) => formatTask(task, index + 1, projectName)).join('\n')
  const bots = input.bots.length === 0
    ? '- （本地候选为空；请调用 builtin.agent.bot.list 获取员工已认领/助手 bot）'
    : input.bots.map(bot => formatBot(bot, projectName)).join('\n')
  const projects = input.projects.length === 0
    ? '- （无可见项目）'
    : input.projects.map(project => `- ${project.name} (id=${project.id}${project.slug ? `, slug=${project.slug}` : ''})`).join('\n')

  return [
    '你是员工的专属助理（human-exclusive-assistant），负责本轮任务编排：自动派发待执行任务并核验 bot 完工。',
    '请遵循已激活的 rock-task-orchestration skill 与下列规则：',
    '',
    '## 编排规则',
    '1. 先调用 `builtin.agent.bot.list` 获取权威 bot 清单（含 id / name / no / capabilitySet / projectId / isActive / claimed / activeSessions）。',
    '2. 待执行任务（status=pending）：',
    '   - 规则 A（已填 executorId）：仅当该 bot 已认领（claimed=true）+ active + 项目归属匹配 + 活跃会话 < 3 + 同 groupSlug 无其它 in-progress 时派发；不通过则本轮跳过并记录原因，不要改派其它 bot。',
    '   - 规则 B（assignee 已填、executorId 空）：从已认领 + active + 有执行绑定的 bot 中按任务内容 ↔ capabilitySet 语义匹配。',
    '   - 规则 C（项目任务）：优先同 projectId 的项目专属 bot，其次全局 bot，排除绑到其它项目的 bot；全局任务只接受全局 bot。',
    '   - 派发调用：`builtin.work.task.update` `{ taskId, mode: "assign", executorId }`。',
    '3. 待核验任务（status=bot-completed）：调用 `builtin.work.task.show` `{ taskId, includeEvents: true }`，读取完结证明（history 中 `action=bot-completed` 的 note / `completionNote`）与任务工作记录（`events` 的 tool.call/tool.result 轨迹），对照任务要求核验（不要只信自述）：',
    '   - 真完成 → `builtin.work.task.update` `{ taskId, mode: "transition", status: "awaiting-review" }`；',
    '   - 未完成 → `builtin.work.task.update` `{ taskId, mode: "reprocess", note: "<具体打回原因与待办>" }`（打回 in-progress 并保留原执行 bot）。',
    '4. 硬约束（后端强制兜底）：每 bot 活跃任务会话 ≤ 3；同 groupSlug 仅 1 个 in-progress（其余本轮挂起）；未认领/非 active/跨项目 bot 不可派发。被后端拒绝的指派不要重试，记录原因并继续。',
    '5. 只做派发与核验，不要亲自执行任务内容。处理完毕后输出简要汇总：已派发（任务 → bot）、已提交验收、已打回（原因）、本轮跳过（原因）。',
    '',
    `## 待处理任务（${input.tasks.length}）`,
    tasks,
    '',
    '## 候选 bot（本地视图；认领状态与活跃会话数以 bot.list 为准）',
    bots,
    '',
    '## 可见项目',
    projects,
  ].join('\n')
}

function formatTask(task: TaskSummary, index: number, projectName: Map<string, string>): string {
  const lines = [`${index}. [${task.status}] ${task.title}`]
  lines.push(`   - taskId: ${task.id}`)
  if (task.description.trim().length > 0) {
    lines.push(`   - 描述: ${truncate(task.description.trim(), 400)}`)
  }
  const project = task.projectId === undefined
    ? '无'
    : `${projectName.get(task.projectId) ?? task.projectId} (${task.projectId})`
  lines.push(`   - project: ${project}`)
  if (task.groupSlug !== undefined) lines.push(`   - groupSlug: ${task.groupSlug}`)
  if (task.assignee !== undefined) lines.push(`   - assignee: ${task.assignee}`)
  lines.push(`   - executorId: ${task.executorId.length > 0 ? task.executorId : '未指定'}`)
  if (task.priority !== undefined) lines.push(`   - priority: ${task.priority}`)
  if (task.skills !== undefined && task.skills.length > 0) {
    lines.push(`   - skills: ${task.skills.map(skill => `${skill.name} (${skill.id})`).join(', ')}`)
  }
  return lines.join('\n')
}

function formatBot(bot: TaskBot, projectName: Map<string, string>): string {
  const parts = [
    `id=${bot.id}`,
    ...(bot.no === undefined ? [] : [`no=${bot.no}`]),
    `source=${bot.source}`,
    ...(bot.projectId === undefined
      ? ['project=global']
      : [`project=${projectName.get(bot.projectId) ?? bot.projectId} (${bot.projectId})`]),
    ...(bot.toolType === undefined ? ['toolType=unbound'] : [`toolType=${bot.toolType}`]),
    ...(bot.model === undefined ? [] : [`model=${bot.model}`]),
  ]
  return `- ${bot.name} (${parts.join(', ')})`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
