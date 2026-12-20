/**
 * A-scenario dispatch ownership rule: whether a bot may run a task.
 */

/**
 * Whether a bot owning `botProjectId` may run a task owned by `taskProjectId`.
 * Global bots (no project) may run project tasks and global tasks; project bots
 * may run only tasks of their own project.
 * @param botProjectId - Bot's owning project id, absent for a global bot.
 * @param taskProjectId - Task's project id, absent for a global task.
 * @returns `true` when the dispatch is allowed.
 */
export function botMayRunTask(botProjectId: string | undefined, taskProjectId: string | undefined): boolean {
  const bot = botProjectId?.trim() ?? ''
  const task = taskProjectId?.trim() ?? ''
  if (task.length === 0) return bot.length === 0
  return bot.length === 0 || bot === task
}
