/**
 * Project token marker builder and A-scenario dispatch ownership rule. The
 * marker format and HMAC payload match `seagull-bot-token` and the
 * `rock-llm-relay` verifier.
 */
import { createHmac } from 'node:crypto'

/**
 * Build one project token marker for a project task prompt.
 * @param projectId - Project id the token is issued for.
 * @param botNo - Bot number (工号) the token is issued for.
 * @param botAuthKey - Project bot-auth root key.
 * @param now - Issue timestamp in epoch milliseconds; defaults to `Date.now()`.
 * @returns The single marker line understood by the relay gate.
 */
export function buildProjectTokenMarker(
  projectId: string,
  botNo: string,
  botAuthKey: string,
  now: number = Date.now(),
): string {
  const sig = createHmac('sha256', botAuthKey).update(`${projectId}|${botNo}|${now}`).digest('hex')
  return `[SEAGULL-BOT-AUTH v1 project=${projectId} bot=${botNo} ts=${now} sig=${sig}]`
}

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
