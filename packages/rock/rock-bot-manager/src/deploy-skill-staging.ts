/**
 * Staged install of executor-targeted skills for the Rock bot deploy flow.
 *
 * The cloud renders each skill's complete markdown; Rock writes it under the
 * deploy workspace's `cache/deploy-skills/<deploymentId>/<slug>/SKILL.md` and
 * hands the deploy session only `{ slug, source, target, sha256 }`. The session
 * then atomically replaces the target file with a shell `cp` + `mv`, instead of
 * transcribing the markdown from the prompt.
 *
 * @module @rock/rock-bot-manager/deploy-skill-staging
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DeploySkill } from './types.ts'

/** One staged skill and the exact host paths the deploy session must use. */
export interface StagedDeploySkill {
  /** Stable skill slug (also the target directory name). */
  slug: string
  /** Absolute path of the staged markdown under the deploy workspace. */
  source: string
  /** Absolute target `SKILL.md` path inside the executor skill root. */
  target: string
  /** sha256 of the staged bytes, for the post-install comparison. */
  sha256: string
}

/** Result of staging one deployment's skills. */
export interface StagedDeploySkills {
  /** Skills that need the deploy session to replace the target file. */
  skills: StagedDeploySkill[]
  /** Skills whose target already has identical bytes. */
  unchanged: string[]
  /** Executor skill roots the deploy session needs write access to. */
  targetRoots: string[]
  /** Directory holding the staged files; safe to remove after a successful deploy. */
  stagingRoot: string
}

/** Inputs for {@link stageDeploySkills}. */
export interface StageDeploySkillsOptions {
  /** Deploy workspace; the staged cache lives under it. */
  workspacePath: string
  /** Unique per deployment; isolates concurrent/retried staging directories. */
  deploymentId: string
  /** Bound executor type (`dsh` / `opencode` / `codex` / ...). */
  toolType: string
  /** Skills returned by the cloud deploy-skills endpoint. */
  skills: DeploySkill[]
  /** Home directory override for tests; defaults to `os.homedir()`. */
  homeDir?: string
  /** Environment override for tests; defaults to `process.env` (for `CODEX_HOME`). */
  env?: NodeJS.ProcessEnv
}

/** DSH's skill-name rule; the strictest of the supported executors. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** A slug safe to use as one path segment. */
const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Stage every deploy skill and resolve its target path.
 *
 * Returns `undefined` when the bound executor has no known skill root; the
 * caller then falls back to the legacy inline-markdown prompt.
 *
 * @param options - Workspace, deployment id, executor type, and cloud skills.
 * @returns The staged skills and target roots, or `undefined` for an unsupported executor.
 * @throws when a slug is path-unsafe or its markdown has no valid frontmatter.
 */
export async function stageDeploySkills(
  options: StageDeploySkillsOptions,
): Promise<StagedDeploySkills | undefined> {
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const root = await skillRootForToolType(options.toolType, homeDir, env, options.workspacePath)
  if (root === undefined) return undefined

  const deploymentId = safeSegment(options.deploymentId)
  const stagingRoot = join(options.workspacePath, 'cache', 'deploy-skills', deploymentId)
  const skills: StagedDeploySkill[] = []
  const unchanged: string[] = []

  await mkdir(root, { recursive: true })

  for (const skill of options.skills) {
    assertSafeSlug(skill.slug)
    validateDeploySkillMarkdown(skill)
    const markdown = normalizeMarkdown(skill.markdown)
    const sha256 = sha256Text(markdown)
    const target = await resolveTargetFile(root, skill.slug)
    if (await fileHasHash(target, sha256)) {
      unchanged.push(skill.slug)
      continue
    }
    const source = join(stagingRoot, skill.slug, 'SKILL.md')
    await mkdir(dirname(source), { recursive: true })
    await writeFile(source, markdown, { encoding: 'utf8', mode: 0o644 })
    await mkdir(dirname(target), { recursive: true })
    skills.push({ slug: skill.slug, source, target, sha256 })
  }

  return {
    skills,
    unchanged,
    targetRoots: skills.length === 0 ? [] : [root],
    stagingRoot,
  }
}

/**
 * Resolve the executor skill root, or `undefined` for an unsupported executor.
 * @param toolType - Bound executor type.
 * @param homeDir - Home directory holding the executor's config.
 * @param env - Environment carrying `CODEX_HOME`.
 * @param workspacePath - Project workspace; opencode discovers `.opencode/skills` from it.
 * @returns The absolute skill root, or `undefined` when the executor has no known root.
 */
export async function skillRootForToolType(
  toolType: string,
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  workspacePath?: string,
): Promise<string | undefined> {
  switch (String(toolType || '').trim()) {
    case 'dsh':
      return join(homeDir, '.dsh', 'skills')
    case 'opencode': {
      // Project-scope wins over global; opencode discovers `.opencode/skills`
      // from the session directory upward (https://opencode.ai/zh/docs/skills/).
      if (workspacePath !== undefined && workspacePath.length > 0) {
        return join(workspacePath, '.opencode', 'skills')
      }
      const base = join(homeDir, '.config', 'opencode')
      for (const candidate of [join(base, 'skills'), join(base, 'skill')]) {
        if (await isDirectory(candidate)) return candidate
      }
      return join(base, 'skills')
    }
    case 'codex': {
      const codexHome = String(env.CODEX_HOME || '').trim()
      return join(codexHome.length > 0 ? codexHome : join(homeDir, '.codex'), 'skills')
    }
    default:
      return undefined
  }
}

/**
 * Render the staged file list as the deploy-prompt section. Contains no
 * markdown body: the session copies the staged bytes instead of rewriting them.
 * @param skills - Staged skills that need copying.
 * @param unchanged - Skills whose target already matches.
 * @returns The prompt section, or an empty string when nothing is staged.
 */
export function stagedDeploySkillsPromptSection(
  skills: StagedDeploySkill[],
  unchanged: string[] = [],
): string {
  if (skills.length === 0) {
    return unchanged.length === 0
      ? ''
      : `deploySkills 已是最新，无需安装：${unchanged.join(', ')}。`
  }
  const listed = skills.map(({ slug, source, target, sha256 }) => ({ slug, source, target, sha256 }))
  return [
    '以下 deploySkills 已由 Rock 暂存到本机（没有 markdown 字段；不要自己拼 frontmatter，也不要改写正文）：',
    JSON.stringify({ deploySkills: listed }, null, 2),
    '对清单里的每一项，令 SOURCE=<source>、TARGET=<target>，依次执行：',
    'mkdir -p "$(dirname "$TARGET")"',
    'cp "$SOURCE" "$TARGET.tmp-$$"',
    'mv "$TARGET.tmp-$$" "$TARGET"',
    'cmp -s "$SOURCE" "$TARGET"',
    'head -1 "$TARGET" | grep -qx -- "---"',
    'rm -f "$SOURCE"',
    '任一条失败 → 整次部署失败，并说明卡在哪个 slug；全部成功后可删除暂存目录。',
    ...(unchanged.length === 0 ? [] : [`已是最新、无需安装：${unchanged.join(', ')}。`]),
  ].join('\n')
}

/**
 * Remove a successful deployment's staging directory; refuses paths outside the cache root.
 * @param stagingRoot - Directory returned by {@link stageDeploySkills}.
 */
export async function cleanupStagedDeploySkills(stagingRoot: string): Promise<void> {
  const target = resolve(stagingRoot)
  if (!/[\\/]cache[\\/]deploy-skills[\\/]/.test(target)) return
  await rm(target, { recursive: true, force: true })
}

/**
 * Validate the complete markdown before it reaches the executor.
 * @param skill - Cloud skill whose markdown must carry valid frontmatter.
 * @throws when frontmatter or the lowercase skill name is missing or invalid.
 */
export function validateDeploySkillMarkdown(skill: DeploySkill): void {
  const markdown = String(skill.markdown || '')
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (match === null) {
    throw new Error(`deploy skill "${skill.slug}" is missing YAML frontmatter`)
  }
  const frontmatter = match[1] ?? ''
  const name = frontmatterValue(frontmatter, 'name')
  const description = frontmatterValue(frontmatter, 'description')
  if (name.length === 0 || description.length === 0) {
    throw new Error(`deploy skill "${skill.slug}" frontmatter requires name and description`)
  }
  if (!SKILL_NAME.test(name)) {
    throw new Error(
      `deploy skill "${skill.slug}" has invalid skill name "${name}" (DSH requires lowercase kebab-case)`,
    )
  }
}

/**
 * sha256 of a UTF-8 string.
 * @param text - Bytes to hash.
 * @returns Lowercase hex digest.
 */
export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Ensure the staged file ends with a newline; the hash covers exactly these bytes. */
function normalizeMarkdown(markdown: string): string {
  return markdown.endsWith('\n') ? markdown : `${markdown}\n`
}

/** Resolve the existing directory/flat target, preferring the existing form. */
async function resolveTargetFile(root: string, slug: string): Promise<string> {
  const directoryTarget = join(root, slug, 'SKILL.md')
  if (await isFile(directoryTarget)) return directoryTarget
  const flatTarget = join(root, `${slug}.md`)
  if (await isFile(flatTarget)) return flatTarget
  return directoryTarget
}

/** Reject slugs that could escape the skill root. */
function assertSafeSlug(slug: string): void {
  const text = String(slug || '').trim()
  if (text.length === 0 || !SAFE_SLUG.test(text) || text === '.' || text === '..') {
    throw new Error(`deploy skill slug "${slug}" is not a safe path segment`)
  }
}

/** Sanitize a deployment id for one directory name. */
function safeSegment(value: string): string {
  const text = String(value || '').trim().replace(/[^A-Za-z0-9._-]/g, '_')
  return text.length > 0 ? text : 'deploy'
}

/** Read a frontmatter scalar, accepting plain and quoted YAML values. */
function frontmatterValue(frontmatter: string, key: string): string {
  const line = frontmatter.split(/\r?\n/).find(candidate => candidate.startsWith(`${key}:`))
  if (line === undefined) return ''
  let value = line.slice(key.length + 1).trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      value = value.slice(1, -1)
      if (first === '"') {
        try {
          value = JSON.parse(`"${value.replace(/"/g, '\\"')}"`) as string
        } catch {
          // Keep the unquoted text when the scalar is not strict JSON.
        }
      }
    }
  }
  return value.trim()
}

/** Whether a path exists as a regular file. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** Whether a path exists as a directory. */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Whether the file already has the given sha256. */
async function fileHasHash(path: string, sha256: string): Promise<boolean> {
  try {
    return sha256Text(await readFile(path, 'utf8')) === sha256
  } catch {
    return false
  }
}
