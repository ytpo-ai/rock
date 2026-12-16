/**
 * Project token marker builder (REQ-0241). The marker format and HMAC payload
 * match the `seagull-bot-token` binary, `rock-tasks`, and the `rock-llm-relay`
 * verifier. Rock-driven deploy/debug flows mint the marker here so the project
 * bot's smoke-test requests pass the relay token gate.
 *
 * @module @ytpo-ai/rock-project-manager/project-token
 */
import { createHmac } from 'node:crypto'

/**
 * Build one project token marker for a project bot.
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
