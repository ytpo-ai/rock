import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deploySkillsPromptSection, resolveDeploySkills } from '../src/deploy-skills.ts'
import type { DeploySkill } from '../src/types.ts'

const RECORD = { baseUrl: 'http://127.0.0.1:4090', key: 'connector-key' }

const SKILL: DeploySkill = {
  slug: 'seagull-bot-rd-worker',
  name: 'RD Worker',
  description: '研发 Worker 工作指导',
  contentHash: 'hash-1',
  markdown: '---\nname: RD Worker\n---\n# RD Worker\n执行约定正文。',
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('resolveDeploySkills', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('requests the bot deploy-skills endpoint with the connector bearer key', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ skills: [SKILL] }))

    await expect(resolveDeploySkills(RECORD, 'agent-bot-1')).resolves.toEqual([SKILL])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4090/v1/bots/agent-bot-1/deploy-skills',
      { headers: { authorization: 'Bearer connector-key' } },
    )
  })

  it('returns an empty list when the bot declares no deploy skills', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ skills: [] }))

    await expect(resolveDeploySkills(RECORD, 'agent-bot-1')).resolves.toEqual([])
  })

  it('rejects with the HTTP status on a non-2xx response', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: 'boom' }, 500))

    await expect(resolveDeploySkills(RECORD, 'agent-bot-1')).rejects.toThrow('HTTP 500')
  })

  it('rejects when the response carries no skills array', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ skills: 'nope' }))

    await expect(resolveDeploySkills(RECORD, 'agent-bot-1')).rejects.toThrow('no skills array')
  })

  it('skips invalid entries with a warning and keeps the valid ones', async () => {
    const warn = vi.fn()
    fetchMock.mockResolvedValue(jsonResponse({
      skills: [
        SKILL,
        { slug: '', name: 'empty slug', markdown: 'body' },
        { slug: 'no-markdown', name: 'missing body' },
        null,
      ],
    }))

    await expect(resolveDeploySkills(RECORD, 'agent-bot-1', warn)).resolves.toEqual([SKILL])
    expect(warn).toHaveBeenCalledTimes(3)
  })
})

describe('deploySkillsPromptSection', () => {
  it('renders nothing for an empty skill list', () => {
    expect(deploySkillsPromptSection([])).toBe('')
  })

  it('lists every skill with its slug and markdown body', () => {
    const section = deploySkillsPromptSection([
      SKILL,
      { slug: 'rock-task-receipt', name: 'Task Receipt', markdown: '---\nname: receipt\n---\n回执正文。' },
    ])

    expect(section).toContain('deploySkills')
    expect(section).toContain('seagull-bot-rd-worker')
    expect(section).toContain('执行约定正文。')
    expect(section).toContain('rock-task-receipt')
    expect(section).toContain('回执正文。')
    expect(section).toContain('frontmatter，逐字写入')
    expect(section).toContain('rock-deploy-bot-<tool>')
    expect(section).toContain('清单为空则跳过该章节')
  })

  it('carries the description but not the content hash', () => {
    const section = deploySkillsPromptSection([SKILL])

    expect(section).toContain('研发 Worker 工作指导')
    expect(section).not.toContain('hash-1')
  })
})
