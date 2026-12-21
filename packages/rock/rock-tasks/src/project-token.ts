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

/** Reason the execute dialog disables a bot: unbound, or owned by another project. */
export type BotSelectionBlock = 'unbound' | 'other-project'

/**
 * The reason the execute dialog disables a bot, or undefined when the bot is
 * selectable. An unbound bot is disabled regardless of its project; a bound bot
 * is disabled only when its project does not own the task.
 * @param bot - the projected bot (only its toolType and projectId matter).
 * @param taskProjectId - the task's owning project id (tasks always carry one).
 * @returns `'unbound'`, `'other-project'`, or undefined when selectable.
 */
export function botSelectionBlock(
  bot: { toolType?: string; projectId?: string },
  taskProjectId: string | undefined,
): BotSelectionBlock | undefined {
  if (bot.toolType === undefined) return 'unbound'
  if (!botMayRunTask(bot.projectId, taskProjectId)) return 'other-project'
  return undefined
}
