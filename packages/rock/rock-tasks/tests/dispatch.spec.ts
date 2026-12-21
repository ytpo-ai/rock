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
  claims: ReadonlyArray<{ agentBotId: string; no?: string; projectId?: string; model?: string }>
  assistants?: ReadonlyArray<{ agentBotId: string; no?: string; model?: string }>
  projectAuth: Record<string, { enabled: boolean; botAuthKey?: string }>
  task: TaskJson
}): Promise<{
  controller: RockTasksController
  root: string
  followups: unknown[]
  creates: Array<{ sessionId: string; agentOptions: Record<string, unknown> }>
  fetchMock: ReturnType<typeof vi.fn>
}> {
  const root = await mkdtemp(join(tmpdir(), 'rock-tasks-dispatch-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const followups: unknown[] = []
  const creates: Array<{ sessionId: string; agentOptions: Record<string, unknown> }> = []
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
    getAssistants: () => options.assistants ?? [],
    toolBindingOf: () => 'codex',
    modelOf: (id: string) => {
      const model = [...options.claims, ...(options.assistants ?? [])].find(item => item.agentBotId === id)?.model
      return model ?? 'seagull-relay'
    },
    reasoningOf: () => undefined,
  })
  ctx.provide('rockProjects', {
    resolveProjectAuth: (projectId: string) => options.projectAuth[projectId],
    ensureProjectFile: () => {},
  })
  ctx.provide('agentPresets', {
    resolve: async (id: string) => ({ id }),
    acquireScope: async () => ({ key: 'scope', [Symbol.asyncDispose]: async () => {} }),
    mount: async () => {},
  })
  ctx.provide('agents', {
    create: async (createOptions: { sessionId: string; agentOptions: Record<string, unknown> }) => {
      creates.push({ sessionId: createOptions.sessionId, agentOptions: createOptions.agentOptions })
      return { agent: { followup: (message: unknown) => { followups.push(message) } } }
    },
  })
  await ctx.plugin(RockTasksController, {
    tasksUrl: 'http://gateway.test/v1/connectors/gateway/tasks',
    employeeId: 'employee-a',
    indexPath: join(root, '.rock', 'archive-index.json'),
  })
  return { controller: ctx.rockTasks, root, followups, creates, fetchMock }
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

  it('instructs the bot to activate its identity skill and does not inject a project token', async () => {
    const { controller, root, followups } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
      task: projectTask,
    })
    await expect(controller.runTask('task-1', 'bot-project')).resolves.toMatchObject({ id: 'task-1' })

    expect(followups).toHaveLength(1)
    const prompt = (followups[0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(prompt).toContain('首先激活 `bot-b0005` 身份 skill')
    expect(prompt).not.toContain('SEAGULL-BOT-AUTH')
    expect(prompt).not.toContain('projectToken')
    expect(await readFile(join(root, 'projects', 'proj-a', '.seagull', 'tasks', 'task-1.jsonl'), 'utf8')).toContain('task.definition')
  })

  it('launches the shell under the personal assistant while the child executes as the bot', async () => {
    const { controller, creates } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
      task: projectTask,
    })
    await expect(controller.runTask('task-1', 'bot-project')).resolves.toMatchObject({ id: 'task-1' })

    expect(creates).toHaveLength(1)
    const created = creates[0]!
    expect(created.sessionId).toContain('assistant-a')
    expect(created.agentOptions).toMatchObject({
      agentId: 'assistant-a',
      executionBotId: 'bot-project',
      model: 'assistant-model',
    })
  })

  it('falls back to the execution bot as the shell when no assistant is claimed', async () => {
    const { controller, creates } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
      task: projectTask,
    })
    await expect(controller.runTask('task-1', 'bot-project')).resolves.toMatchObject({ id: 'task-1' })

    expect(creates).toHaveLength(1)
    const created = creates[0]!
    expect(created.sessionId).toContain('bot-project')
    expect(created.agentOptions).toMatchObject({
      agentId: 'bot-project',
      executionBotId: 'bot-project',
      model: 'bot-model',
    })
  })
})
