/**
 * Deployment skill resolution for the Rock bot deploy flow. Fetches the
 * executor-targeted skill list from the connector-authorized Seagull endpoint
 * and renders it into the deploy task prompt. File staging and target resolution
 * live in `deploy-skill-staging.ts`; this module keeps the legacy inline-markdown
 * prompt path for executors without a known skill root.
 *
 * @module @ytpo-ai/rock-bot-manager/deploy-skills
 */
import type { DeploySkill } from './types.ts'

/** Connector credentials used to call the bot deploy-skills endpoint. */
export interface DeploySkillRecord {
  /** Seagull gateway origin, without a trailing path. */
  baseUrl: string
  /** Connector key sent as the bearer credential. */
  key: string
}

/**
 * Fetch the bot's executor-targeted skills from
 * `GET {baseUrl}/v1/bots/{agentBotId}/deploy-skills`.
 *
 * A non-2xx status or a body without a `skills` array rejects; entries whose
 * `slug` or `markdown` is not a non-empty string are skipped with a warning so
 * one malformed entry cannot fail the whole deployment.
 *
 * @param record - Connector base URL and key.
 * @param botId - Cloud agent bot id whose skills are requested.
 * @param warn - Sink for skipped-entry diagnostics; the plugin passes its logger.
 * @returns The valid deploy skills in response order, or an empty list when the bot declares none.
 */
export async function resolveDeploySkills(
  record: DeploySkillRecord,
  botId: string,
  warn: (message: string) => void = (message) => { console.warn(message) },
): Promise<DeploySkill[]> {
  const endpoint = `${record.baseUrl}/v1/bots/${encodeURIComponent(botId)}/deploy-skills`
  const response = await fetch(endpoint, { headers: { authorization: `Bearer ${record.key}` } })
  if (!response.ok) {
    throw new Error(`deploy-skills request failed with HTTP ${response.status}`)
  }
  const body = await response.json() as { skills?: unknown }
  if (!Array.isArray(body.skills)) {
    throw new Error('deploy-skills response has no skills array')
  }
  const skills: DeploySkill[] = []
  for (const entry of body.skills) {
    const skill = toDeploySkill(entry)
    if (skill === undefined) {
      warn(`rock-bot-manager: skipped an invalid deploy skill entry for bot "${botId}"`)
      continue
    }
    skills.push(skill)
  }
  return skills
}

/**
 * Render the deploy skills as one deploy-prompt section.
 *
 * @param skills - Skills resolved for the deployment.
 * @returns The section text, or an empty string when the bot declares no deploy skills.
 */
export function deploySkillsPromptSection(skills: DeploySkill[]): string {
  if (skills.length === 0) return ''
  const listed = skills.map(({ slug, name, description, markdown }) => ({
    slug,
    name,
    ...(description === undefined ? {} : { description }),
    markdown,
  }))
  return [
    '以下 deploySkills 是本次必须安装到执行器的 skill 清单（markdown 已含 frontmatter，逐字写入）：',
    JSON.stringify({ deploySkills: listed }, null, 2),
    '按本工具配置 skill（rock-deploy-bot-<tool>）的 skill 安装章节逐个安装；清单为空则跳过该章节。',
  ].join('\n')
}

/** Validate one response entry, keeping the fields the prompt needs. */
function toDeploySkill(value: unknown): DeploySkill | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const entry = value as Record<string, unknown>
  const slug = nonEmptyString(entry.slug)
  const markdown = nonEmptyString(entry.markdown)
  if (slug === undefined || markdown === undefined) return undefined
  const description = nonEmptyString(entry.description)
  const contentHash = nonEmptyString(entry.contentHash)
  return {
    slug,
    name: nonEmptyString(entry.name) ?? slug,
    ...(description === undefined ? {} : { description }),
    ...(contentHash === undefined ? {} : { contentHash }),
    markdown,
  }
}

/** A non-empty string, or undefined for any other value. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
