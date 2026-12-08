import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  cleanupStagedDeploySkills,
  sha256Text,
  skillRootForToolType,
  stageDeploySkills,
  stagedDeploySkillsPromptSection,
  validateDeploySkillMarkdown,
} from '../src/deploy-skill-staging.ts'
import type { DeploySkill } from '../src/types.ts'

const VALID_MARKDOWN = [
  '---',
  'name: seagull-bot-rd-worker',
  'description: 研发 Worker 工作指导',
  '---',
  '',
  '# 正文',
  '',
  '不要从 prompt 转录这段内容。',
  '',
].join('\n')

const SKILL: DeploySkill = {
  slug: 'seagull-bot-rd-worker',
  name: 'seagull-bot-rd-worker',
  description: '研发 Worker 工作指导',
  contentHash: 'cloud-hash',
  markdown: VALID_MARKDOWN,
}

describe('validateDeploySkillMarkdown', () => {
  it('accepts complete markdown with a lowercase skill name', () => {
    expect(() => validateDeploySkillMarkdown(SKILL)).not.toThrow()
  })

  it('rejects markdown without frontmatter', () => {
    expect(() => validateDeploySkillMarkdown({ ...SKILL, markdown: '# only body' }))
      .toThrow('missing YAML frontmatter')
  })

  it('rejects uppercase skill names', () => {
    const markdown = VALID_MARKDOWN.replace('name: seagull-bot-rd-worker', 'name: Bot-B0005')
    expect(() => validateDeploySkillMarkdown({ ...SKILL, markdown }))
      .toThrow('invalid skill name')
  })

  it('rejects missing descriptions', () => {
    const markdown = VALID_MARKDOWN.replace('description: 研发 Worker 工作指导\n', '')
    expect(() => validateDeploySkillMarkdown({ ...SKILL, markdown }))
      .toThrow('requires name and description')
  })
})

describe('skillRootForToolType', () => {
  it('maps the supported executors to their skill roots', async () => {
    const home = join(tmpdir(), 'rock-home-map')
    await expect(skillRootForToolType('dsh', home, {})).resolves.toBe(join(home, '.dsh', 'skills'))
    await expect(skillRootForToolType('codex', home, {})).resolves.toBe(join(home, '.codex', 'skills'))
    await expect(skillRootForToolType('codex', home, { CODEX_HOME: '/opt/codex' })).resolves.toBe('/opt/codex/skills')
    await expect(skillRootForToolType('pi', home, {})).resolves.toBeUndefined()
  })

  it('uses .opencode/skills under the project workspace', async () => {
    const workspace = join(tmpdir(), 'rock-project-ws')
    await expect(skillRootForToolType('opencode', join(tmpdir(), 'unused-home'), {}, workspace))
      .resolves.toBe(join(workspace, '.opencode', 'skills'))
  })

  it('falls back to the global opencode skills directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'rock-home-opencode-'))
    try {
      await mkdir(join(home, '.config', 'opencode', 'skills'), { recursive: true })
      await expect(skillRootForToolType('opencode', home, {})).resolves.toBe(join(home, '.config', 'opencode', 'skills'))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('honors a legacy singular opencode skill directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'rock-home-opencode-legacy-'))
    try {
      await mkdir(join(home, '.config', 'opencode', 'skill'), { recursive: true })
      await expect(skillRootForToolType('opencode', home, {})).resolves.toBe(join(home, '.config', 'opencode', 'skill'))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('stageDeploySkills', () => {
  let home: string
  let workspace: string

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'rock-home-'))
    workspace = await mkdtemp(join(tmpdir(), 'rock-ws-'))
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('stages bytes under the workspace and resolves the dsh target', async () => {
    const staged = await stageDeploySkills({
      workspacePath: workspace,
      deploymentId: 'bot-1',
      toolType: 'dsh',
      skills: [SKILL],
      homeDir: home,
    })

    expect(staged).toBeDefined()
    expect(staged?.unchanged).toEqual([])
    expect(staged?.targetRoots).toEqual([join(home, '.dsh', 'skills')])
    const entry = staged?.skills[0]
    expect(entry?.slug).toBe(SKILL.slug)
    expect(entry?.source).toBe(join(workspace, 'cache', 'deploy-skills', 'bot-1', SKILL.slug, 'SKILL.md'))
    expect(entry?.target).toBe(join(home, '.dsh', 'skills', SKILL.slug, 'SKILL.md'))
    expect(await readFile(entry?.source ?? '', 'utf8')).toBe(VALID_MARKDOWN)
    expect(entry?.sha256).toBe(sha256Text(VALID_MARKDOWN))
    await expect(stat(join(home, '.dsh', 'skills', SKILL.slug))).resolves.toBeDefined()
  })

  it('skips identical targets and reports them as unchanged', async () => {
    const target = join(home, '.dsh', 'skills', SKILL.slug, 'SKILL.md')
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, VALID_MARKDOWN, 'utf8')

    const staged = await stageDeploySkills({
      workspacePath: workspace,
      deploymentId: 'bot-2',
      toolType: 'dsh',
      skills: [SKILL],
      homeDir: home,
    })

    expect(staged?.skills).toEqual([])
    expect(staged?.unchanged).toEqual([SKILL.slug])
    expect(staged?.targetRoots).toEqual([])
  })

  it('updates an existing flat skill file instead of creating a directory form', async () => {
    const flat = join(home, '.dsh', 'skills', `${SKILL.slug}.md`)
    await mkdir(join(home, '.dsh', 'skills'), { recursive: true })
    await writeFile(flat, 'old', 'utf8')

    const staged = await stageDeploySkills({
      workspacePath: workspace,
      deploymentId: 'bot-3',
      toolType: 'dsh',
      skills: [SKILL],
      homeDir: home,
    })

    expect(staged?.skills[0]?.target).toBe(flat)
  })

  it('rejects path-traversal slugs before writing anything', async () => {
    await expect(stageDeploySkills({
      workspacePath: workspace,
      deploymentId: 'bot-4',
      toolType: 'dsh',
      skills: [{ ...SKILL, slug: '../escape' }],
      homeDir: home,
    })).rejects.toThrow('not a safe path segment')
  })

  it('stages opencode skills under the project .opencode/skills directory', async () => {
    const staged = await stageDeploySkills({
      workspacePath: workspace,
      deploymentId: 'bot-opencode',
      toolType: 'opencode',
      skills: [SKILL],
      homeDir: home,
    })

    expect(staged?.targetRoots).toEqual([join(workspace, '.opencode', 'skills')])
    expect(staged?.skills[0]?.target).toBe(
      join(workspace, '.opencode', 'skills', SKILL.slug, 'SKILL.md'),
    )
  })

  it('returns undefined for an unsupported executor so the caller can fall back', async () => {
    await expect(stageDeploySkills({
      workspacePath: workspace,
      deploymentId: 'bot-5',
      toolType: 'pi',
      skills: [SKILL],
      homeDir: home,
    })).resolves.toBeUndefined()
  })
})

describe('stagedDeploySkillsPromptSection', () => {
  it('lists paths and hashes without the markdown body', () => {
    const section = stagedDeploySkillsPromptSection([
      { slug: SKILL.slug, source: '/ws/source.md', target: '/home/.dsh/skills/x/SKILL.md', sha256: 'abc' },
    ], ['rock-task-receipt'])

    expect(section).toContain('/ws/source.md')
    expect(section).toContain('/home/.dsh/skills/x/SKILL.md')
    expect(section).toContain('abc')
    expect(section).toContain('cp "$SOURCE"')
    expect(section).toContain('mv "$TARGET.tmp-$$" "$TARGET"')
    expect(section).not.toContain('不要从 prompt 转录这段内容')
    expect(section).toContain('rock-task-receipt')
  })

  it('renders the unchanged note when nothing needs copying', () => {
    expect(stagedDeploySkillsPromptSection([], ['a'])).toContain('无需安装')
  })
})

describe('cleanupStagedDeploySkills', () => {
  it('removes the staging tree', async () => {
    const staging = join(await mkdtemp(join(tmpdir(), 'rock-clean-')), 'cache', 'deploy-skills', 'x')
    await mkdir(staging, { recursive: true })
    await writeFile(join(staging, 'a.md'), 'x', 'utf8')

    await cleanupStagedDeploySkills(staging)
    await expect(stat(staging)).rejects.toThrow()
  })

  it('refuses paths outside the deploy-skills cache', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rock-keep-'))
    try {
      await cleanupStagedDeploySkills(directory)
      await expect(stat(directory)).resolves.toBeDefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
