import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import RockTasksController from '../src/index.ts'

interface TaskJson {
  id: string
  type: string
  title: string
  description: string
  status: string
  executorId: string
  projectId?: string
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

async function mountController(options: {
  claims: ReadonlyArray<{ agentBotId: string; no?: string; projectId?: string }>
  projectAuth: Record<string, { enabled: boolean; botAuthKey?: string }>
  task: TaskJson
}): Promise<{
  controller: RockTasksController
  root: string
  followups: unknown[]
  fetchMock: ReturnType<typeof vi.fn>
}> {
  const root = await mkdtemp(join(tmpdir(), 'rock-tasks-dispatch-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const followups: unknown[] = []
  const task = options.task
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input)
    const method = init?.method ?? 'GET'
    if (url.includes('/projects')) {
      return jsonResponse({ code: 0, message: 'success', data: { projects: [{ id: 'proj-a', name: 'Project A', slug: 'project-a' }] } })
    }
    if (url.endsWith('/skills')) return jsonResponse([])
    if (method === 'POST' && url.endsWith('/sessions')) return jsonResponse({ ok: true })
    if (method === 'POST' && url.endsWith('/run')) {
      return jsonResponse({ code: 0, message: 'success', data: task })
    }
    if (method === 'GET' && url.includes('/tasks')) {
      return jsonResponse({ code: 0, message: 'success', data: { tasks: [task] } })
    }
    throw new Error(`unexpected fetch ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  onTestFinished(() => { vi.unstubAllGlobals() })

  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('sessions', {})
  ctx.provide('rockWorkspace', {
    resolveTaskPath: (taskId: string, projectId?: string | null) => projectId
      ? join(root, 'projects', projectId, '.seagull', 'tasks', `${taskId}.jsonl`)
      : join(root, '.seagull', 'tasks', `${taskId}.jsonl`),
    rootPath: () => root,
    rockDataDir: () => join(root, '.rock'),
    onReady: (listener: () => void) => { listener(); return () => {} },
    resolveProjectDir: (projectId: string) => join(root, 'projects', projectId),
    syncProjects: () => {},
  })
  ctx.provide('seagullIdentity', {
    getClaims: () => options.claims,
    getAssistants: () => [],
    toolBindingOf: () => 'codex',
    modelOf: () => 'seagull-relay',
    reasoningOf: () => undefined,
  })
  ctx.provide('rockProjects', {
    resolveProjectAuth: (projectId: string) => options.projectAuth[projectId],
  })
  ctx.provide('agentPresets', {
    resolve: async (id: string) => ({ id }),
    acquireScope: async () => ({ key: 'scope', [Symbol.asyncDispose]: async () => {} }),
    mount: async () => {},
  })
  ctx.provide('agents', {
    create: async () => ({ agent: { followup: (message: unknown) => { followups.push(message) } } }),
  })
  await ctx.plugin(RockTasksController, {
    tasksUrl: 'http://gateway.test/v1/connectors/gateway/tasks',
    employeeId: 'employee-a',
    indexPath: join(root, '.rock', 'archive-index.json'),
  })
  return { controller: ctx.rockTasks, root, followups, fetchMock }
}

describe('RockTasksController project dispatch', () => {
  const globalTask: TaskJson = {
    id: 'task-1',
    type: 'task',
    title: 'Ship it',
    description: 'Do the project work',
    status: 'pending',
    executorId: '',
  }
  const projectTask: TaskJson = { ...globalTask, projectId: 'proj-a' }

  it('rejects another project bot before assigning the task', async () => {
    const { controller, fetchMock } = await mountController({
      claims: [{ agentBotId: 'bot-other', no: 'B0006', projectId: 'proj-b' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
      task: projectTask,
    })
    await expect(controller.runTask('task-1', 'bot-other')).rejects.toMatchObject({ code: 'rockTasks/botNotAllowed' })
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit | undefined]>
    const runCalls = calls.filter(([input, init]) => urlOf(input).endsWith('/run') && init?.method === 'POST')
    expect(runCalls).toHaveLength(0)
  })

  it('rejects a project bot on a global task', async () => {
    const { controller } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
      task: globalTask,
    })
    await expect(controller.runTask('task-1', 'bot-project')).rejects.toMatchObject({ code: 'rockTasks/botNotAllowed' })
  })

  it('rejects a project task when its project has no bot-auth key', async () => {
    const { controller, fetchMock } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a' }],
      projectAuth: { 'proj-a': { enabled: true } },
      task: projectTask,
    })
    await expect(controller.runTask('task-1', 'bot-project')).rejects.toMatchObject({ code: 'rockTasks/projectKeyUnavailable' })
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit | undefined]>
    const runCalls = calls.filter(([input, init]) => urlOf(input).endsWith('/run') && init?.method === 'POST')
    expect(runCalls).toHaveLength(0)
  })

  it('injects the project token into the dispatched prompt and passes it to the relay', async () => {
    const { controller, root, followups } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
      task: projectTask,
    })
    await expect(controller.runTask('task-1', 'bot-project')).resolves.toMatchObject({ id: 'task-1' })

    expect(followups).toHaveLength(1)
    const serialized = JSON.stringify(followups[0])
    expect(serialized).toContain('[SEAGULL-BOT-AUTH v1 project=proj-a bot=B0005 ts=')
    expect(serialized).toMatch(/sig=[0-9a-f]{64}\]/)
    const prompt = (followups[0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(prompt).toContain('projectToken: [SEAGULL-BOT-AUTH v1 project=proj-a bot=B0005 ts=')
    expect(await readFile(join(root, 'projects', 'proj-a', '.seagull', 'tasks', 'task-1.jsonl'), 'utf8')).toContain('task.definition')
  })
})
