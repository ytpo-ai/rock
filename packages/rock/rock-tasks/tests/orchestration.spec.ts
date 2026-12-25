import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import RockTasksController from '../src/index.ts'
import {
  buildDispatchPrompt,
  buildVerifyPrompt,
  tasksAwaitingDispatch,
  tasksAwaitingLaunch,
  tasksAwaitingVerification,
} from '../src/orchestration.ts'
import type { TaskSummary } from '../src/types.ts'

interface TaskJson {
  id: string
  type: string
  title: string
  description: string
  status: string
  executorId: string
  projectId?: string
  groupSlug?: string
  assignee?: string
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

function taskSummary(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    type: 'task',
    title: 'Ship it',
    description: 'Do it',
    status: 'pending',
    executorId: '',
    ...overrides,
  }
}

async function mountController(options: {
  tasks: TaskJson[]
  claims?: ReadonlyArray<{ agentBotId: string; no?: string; projectId?: string; model?: string }>
  assistants?: ReadonlyArray<{ agentBotId: string; no?: string; model?: string }>
  bots?: Array<Record<string, unknown>>
  orchestrationIntervalMs?: number
  autoAssignEnabled?: boolean
  mcpEnabled?: boolean
}): Promise<{
  controller: RockTasksController
  ctx: Context
  followups: Array<{ sessionId: string; text: string }>
  creates: Array<{ sessionId: string; agentOptions: Record<string, unknown>; preset: string }>
  resolvedPresets: string[]
  fetchMock: ReturnType<typeof vi.fn>
}> {
  const root = await mkdtemp(join(tmpdir(), 'rock-tasks-orchestration-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const currentTasks = options.tasks
  const followups: Array<{ sessionId: string; text: string }> = []
  const creates: Array<{ sessionId: string; agentOptions: Record<string, unknown>; preset: string }> = []
  const resolvedPresets: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input)
    const method = init?.method ?? 'GET'
    if (url.includes('/projects')) {
      return jsonResponse({ code: 0, message: 'success', data: { projects: [{ id: 'proj-a', name: 'Project A', slug: 'project-a' }] } })
    }
    if (url.endsWith('/skills')) return jsonResponse([])
    if (method === 'POST' && url.endsWith('/sessions')) return jsonResponse({ ok: true })
    if (method === 'POST' && url.endsWith('/run')) {
      const task = currentTasks[0]!
      return jsonResponse({ code: 0, message: 'success', data: { ...task, status: 'in-progress' } })
    }
    if (method === 'GET' && url.includes('/tasks')) {
      return jsonResponse({ code: 0, message: 'success', data: { tasks: currentTasks } })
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
    getClaims: () => options.claims ?? [],
    getAssistants: () => options.assistants ?? [],
    toolBindingOf: () => 'codex',
    modelOf: (id: string) => {
      const model = [...(options.claims ?? []), ...(options.assistants ?? [])].find(item => item.agentBotId === id)?.model
      return model ?? 'seagull-relay'
    },
    reasoningOf: () => undefined,
  })
  ctx.provide('rockProjects', {
    resolveProjectAuth: () => ({ enabled: true, botAuthKey: 'sk-proj-key' }),
    ensureProjectFile: () => {},
  })
  ctx.provide('rockLlmAdapter', {
    isMcpEnabled: () => options.mcpEnabled !== false,
    setMcpEnabled: () => {},
    mountAssistantMcp: () => Promise.resolve(),
  })
  ctx.provide('rockBots', {
    listBotsUnified: async () => options.bots ?? [],
  })
  ctx.provide('agentPresets', {
    resolve: async (id: string) => {
      resolvedPresets.push(id)
      return { id }
    },
    acquireScope: async () => ({ key: 'scope', [Symbol.asyncDispose]: async () => {} }),
    mount: async () => {},
  })
  ctx.provide('agents', {
    create: async (createOptions: { sessionId: string; meta?: { agentPreset?: string }; agentOptions: Record<string, unknown> }) => {
      creates.push({
        sessionId: createOptions.sessionId,
        agentOptions: createOptions.agentOptions,
        preset: createOptions.meta?.agentPreset ?? '',
      })
      return {
        agent: {
          followup: (message: { content: Array<{ text?: string }> }) => {
            followups.push({ sessionId: createOptions.sessionId, text: message.content[0]?.text ?? '' })
          },
        },
      }
    },
  })
  await ctx.plugin(RockTasksController, {
    tasksUrl: 'http://gateway.test/v1/connectors/gateway/tasks',
    employeeId: 'employee-a',
    indexPath: join(root, '.rock', 'archive-index.json'),
    ...(options.orchestrationIntervalMs === undefined ? {} : { orchestrationIntervalMs: options.orchestrationIntervalMs }),
  })
  if (options.autoAssignEnabled === true) {
    await ctx.rockTasks.setAutoAssignEnabled(true)
  }
  return { controller: ctx.rockTasks, ctx, followups, creates, resolvedPresets, fetchMock }
}

const pendingTask: TaskJson = {
  id: 'task-1',
  type: 'task',
  title: 'Ship it',
  description: 'Do the project work',
  status: 'pending',
  executorId: '',
  projectId: 'proj-a',
  groupSlug: 'group-1',
  assignee: 'emp-a',
}

const inProgressTask: TaskJson = { ...pendingTask, status: 'in-progress', executorId: 'bot-project' }

describe('orchestration helpers', () => {
  it('splits pending dispatch selection, bot-completed verification selection, and in-progress launch', () => {
    const tasks = [
      taskSummary({ id: 'p1', status: 'pending' }),
      taskSummary({ id: 'b1', status: 'bot-completed', executorId: 'bot-1' }),
      taskSummary({ id: 'i1', status: 'in-progress', executorId: 'bot-2' }),
      taskSummary({ id: 'i2', status: 'in-progress', executorId: '' }),
      taskSummary({ id: 'd1', status: 'done', executorId: 'bot-3' }),
      taskSummary({ id: 'x1', status: 'pending', isBlocked: true }),
      taskSummary({ id: 'x2', status: 'bot-completed', executorId: 'bot-4', isBlocked: true }),
    ]
    expect(tasksAwaitingDispatch(tasks).map(task => task.id)).toEqual(['p1'])
    expect(tasksAwaitingVerification(tasks).map(task => task.id)).toEqual(['b1'])
    expect(tasksAwaitingLaunch(tasks).map(task => task.id)).toEqual(['i1'])
  })

  it('builds a minimal dispatch prompt naming the skill slug and skill_get only', () => {
    const prompt = buildDispatchPrompt()
    expect(prompt).toContain('rock-task-dispatch')
    expect(prompt).toContain('skill_get')
    expect(prompt).not.toContain('taskId')
    expect(prompt).not.toContain('groupSlug')
    expect(prompt).not.toContain('bot.list')
    expect(prompt).not.toContain('mode: "assign"')
  })

  it('builds a minimal verify prompt naming the skill slug and skill_get only', () => {
    const prompt = buildVerifyPrompt()
    expect(prompt).toContain('rock-task-verify')
    expect(prompt).toContain('skill_get')
    expect(prompt).not.toContain('taskId')
    expect(prompt).not.toContain('completionNote')
    expect(prompt).not.toContain('includeEvents')
    expect(prompt).not.toContain('mode: "reprocess"')
  })
})

describe('RockTasksController orchestration', () => {
  it('auto-launches the dispatch session for pending tasks (single-flight + turn/end releases)', async () => {
    const { controller, ctx, creates, followups, resolvedPresets, fetchMock, ...rest } = await mountController({
      tasks: [pendingTask],
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      bots: [{ id: 'bot-project', name: 'Coder', no: 'B0005', source: 'claimed', projectId: 'proj-a', projectName: 'Project A', tool: { toolType: 'codex' } }],
      autoAssignEnabled: true,
    })
    void rest

    await controller.pollOrchestration()

    expect(resolvedPresets).toContain('assistant')
    expect(creates).toHaveLength(1)
    const dispatch = creates[0]!
    expect(dispatch.sessionId.startsWith('assistant-dispatch-')).toBe(true)
    expect(dispatch.preset).toBe('assistant')
    expect(dispatch.agentOptions).toMatchObject({
      provider: 'seagull-cloud',
      model: 'assistant-model',
      agentId: 'assistant-a',
    })
    expect(followups).toHaveLength(1)
    // Minimal prompt: skill slug + skill_get only, no task/bot/project/rule dumps.
    expect(followups[0]!.text).toContain('rock-task-dispatch')
    expect(followups[0]!.text).toContain('skill_get')
    expect(followups[0]!.text).not.toContain('task-1')
    expect(followups[0]!.text).not.toContain('Do the project work')
    expect(followups[0]!.text).not.toContain('group-1')
    expect(followups[0]!.text).not.toContain('Coder')
    expect(followups[0]!.text).not.toContain('Project A')
    expect(followups[0]!.text).not.toContain('mode: "assign"')

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit | undefined]>
    const sessionRegistrations = calls
      .filter(([input, init]) => urlOf(input).endsWith('/sessions') && init?.method === 'POST')
      .map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>)
    expect(sessionRegistrations).toHaveLength(1)
    expect(sessionRegistrations[0]).toMatchObject({ employeeId: 'employee-a', agentBotId: 'assistant-a', sessionId: dispatch.sessionId })
    expect(sessionRegistrations[0]).not.toHaveProperty('taskId')

    // Single-flight: a second poll while the dispatch session is active does not relaunch.
    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)

    // The dispatch turn ends (assistant finished) → next poll may dispatch again.
    ctx.emit('session/event', { id: dispatch.sessionId } as Session, { type: 'turn/end', seq: 1, time: 0, data: { reason: { kind: 'completed' } } } as SessionEvent)
    await controller.pollOrchestration()
    expect(creates).toHaveLength(2)
  })

  it('runs pending dispatch and bot-completed verification as independent single-flight sessions', async () => {
    const tasks: TaskJson[] = [
      pendingTask,
      { ...pendingTask, id: 'task-2', title: 'Verify me', status: 'bot-completed', executorId: 'bot-project' },
    ]
    const { controller, ctx, creates, followups } = await mountController({
      tasks,
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      bots: [],
      autoAssignEnabled: true,
    })

    await controller.pollOrchestration()

    expect(creates).toHaveLength(2)
    const dispatch = creates.find(item => item.sessionId.startsWith('assistant-dispatch-'))
    const verify = creates.find(item => item.sessionId.startsWith('assistant-verify-'))
    expect(dispatch).toBeDefined()
    expect(verify).toBeDefined()
    expect(followups.find(item => item.sessionId === dispatch!.sessionId)!.text).toContain('rock-task-dispatch')
    expect(followups.find(item => item.sessionId === verify!.sessionId)!.text).toContain('rock-task-verify')
    expect(followups.find(item => item.sessionId === verify!.sessionId)!.text).not.toContain('task-2')
    expect(followups.find(item => item.sessionId === verify!.sessionId)!.text).not.toContain('Verify me')

    // Both slots are occupied: a second poll launches nothing new.
    await controller.pollOrchestration()
    expect(creates).toHaveLength(2)

    // Ending the dispatch turn releases only the dispatch slot; verify stays single-flight.
    ctx.emit('session/event', { id: dispatch!.sessionId } as Session, { type: 'turn/end', seq: 1, time: 0, data: { reason: { kind: 'completed' } } } as SessionEvent)
    await controller.pollOrchestration()
    expect(creates).toHaveLength(3)
    const newDispatch = creates.slice(2).find(item => item.sessionId.startsWith('assistant-dispatch-'))
    expect(newDispatch).toBeDefined()
    expect(creates.filter(item => item.sessionId.startsWith('assistant-verify-'))).toHaveLength(1)
  })

  it('auto-launches the execution session for in-progress tasks with no active session', async () => {
    const { controller, ctx, creates, followups, fetchMock } = await mountController({
      tasks: [inProgressTask],
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      bots: [],
    })

    await controller.pollOrchestration()

    expect(creates).toHaveLength(1)
    const execution = creates[0]!
    expect(execution.sessionId).toContain('assistant-a-')
    expect(execution.agentOptions).toMatchObject({
      agentId: 'assistant-a',
      executionBotId: 'bot-project',
      model: 'assistant-model',
    })
    expect(followups).toHaveLength(1)
    expect(followups[0]!.text).toContain('Ship it')
    expect(followups[0]!.text).toContain('taskId: task-1')

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit | undefined]>
    const sessionRegistrations = calls
      .filter(([input, init]) => urlOf(input).endsWith('/sessions') && init?.method === 'POST')
      .map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>)
    expect(sessionRegistrations).toHaveLength(1)
    expect(sessionRegistrations[0]).toMatchObject({
      employeeId: 'employee-a',
      agentBotId: 'bot-project',
      sessionId: execution.sessionId,
      taskId: 'task-1',
    })

    // Already tracked: polling again does not relaunch the same in-progress task.
    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)

    // The delegator shell's turn ends while the fire-and-forget subagent is still
    // executing in the background; the binding must survive so the next poll does
    // NOT relaunch a duplicate session for the same still-in-progress task.
    ctx.emit('session/event', { id: execution.sessionId } as Session, { type: 'turn/end', seq: 2, time: 0, data: { reason: { kind: 'completed' } } } as SessionEvent)
    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)
  })

  it('releases the execution binding only when the task leaves in-progress', async () => {
    const tasks: TaskJson[] = [{ ...inProgressTask }]
    const { controller, ctx, creates } = await mountController({
      tasks,
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      bots: [],
    })

    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)
    const execution = creates[0]!

    // Fire-and-forget dispatch: the shell turn ends, but the task stays in-progress
    // and the binding holds, so no relaunch happens.
    ctx.emit('session/event', { id: execution.sessionId } as Session, { type: 'turn/end', seq: 2, time: 0, data: { reason: { kind: 'completed' } } } as SessionEvent)
    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)

    // The task leaves in-progress (bot completed) → the binding is released.
    tasks.splice(0, tasks.length, { ...inProgressTask, status: 'bot-completed' })
    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)

    // It returns to in-progress (reprocess) → a fresh execution session is allowed.
    tasks.splice(0, tasks.length, { ...inProgressTask })
    await controller.pollOrchestration()
    expect(creates).toHaveLength(2)
  })

  it('auto-launches verification for bot-completed tasks and re-launches the same executor after reprocess', async () => {
    const tasks: TaskJson[] = [{ ...pendingTask, status: 'bot-completed', executorId: 'bot-project' }]
    const { controller, ctx, creates, followups } = await mountController({
      tasks,
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      bots: [{ id: 'bot-project', name: 'Coder', no: 'B0005', source: 'claimed', projectId: 'proj-a', projectName: 'Project A', tool: { toolType: 'codex' } }],
      autoAssignEnabled: true,
    })

    await controller.pollOrchestration()

    expect(creates).toHaveLength(1)
    expect(creates[0]!.sessionId.startsWith('assistant-verify-')).toBe(true)
    expect(followups[0]!.text).toContain('rock-task-verify')
    expect(followups[0]!.text).toContain('skill_get')
    expect(followups[0]!.text).not.toContain('Ship it')
    expect(followups[0]!.text).not.toContain('includeEvents')
    expect(followups[0]!.text).not.toContain('mode: "reprocess"')

    // Assistant verification fails → cloud reprocess keeps executorId and returns the task to in-progress.
    tasks.splice(0, tasks.length, { ...tasks[0]!, status: 'in-progress' })
    ctx.emit('session/event', { id: creates[0]!.sessionId } as Session, { type: 'turn/end', seq: 1, time: 0, data: { reason: { kind: 'completed' } } } as SessionEvent)
    await controller.pollOrchestration()

    expect(creates).toHaveLength(2)
    const execution = creates[1]!
    expect(execution.sessionId).not.toMatch(/^assistant-(dispatch|verify)-/)
    expect(execution.agentOptions).toMatchObject({ agentId: 'assistant-a', executionBotId: 'bot-project' })
    expect(followups[1]!.text).toContain('Ship it')

    // Reprocess returns the task to bot-completed → verification may launch again (verify slot was released).
    tasks.splice(0, tasks.length, { ...pendingTask, status: 'bot-completed', executorId: 'bot-project' })
    await controller.pollOrchestration()
    expect(creates).toHaveLength(3)
    expect(creates[2]!.sessionId.startsWith('assistant-verify-')).toBe(true)
  })

  it('stops orchestrating once verification moves the task to awaiting-review', async () => {
    const tasks: TaskJson[] = [{ ...pendingTask, status: 'bot-completed', executorId: 'bot-project' }]
    const { controller, ctx, creates } = await mountController({
      tasks,
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a', model: 'bot-model' }],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      bots: [],
      autoAssignEnabled: true,
    })

    await controller.pollOrchestration()
    expect(creates).toHaveLength(1)

    // Assistant verification passes → awaiting-review; turn ends → nothing left to orchestrate.
    tasks.splice(0, tasks.length, { ...tasks[0]!, status: 'awaiting-review' })
    ctx.emit('session/event', { id: creates[0]!.sessionId } as Session, { type: 'turn/end', seq: 1, time: 0, data: { reason: { kind: 'completed' } } } as SessionEvent)
    await controller.pollOrchestration()

    expect(creates).toHaveLength(1)
  })

  it('runs the orchestration poll on the configured interval', async () => {
    const { creates } = await mountController({
      tasks: [pendingTask],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
      orchestrationIntervalMs: 20,
      autoAssignEnabled: true,
    })

    await vi.waitFor(() => {
      expect(creates.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 2_000 })
    expect(creates[0]!.sessionId.startsWith('assistant-dispatch-')).toBe(true)
  })

  it('does not auto-orchestrate when auto-assign is off (default)', async () => {
    const { controller, creates } = await mountController({
      tasks: [pendingTask],
      assistants: [{ agentBotId: 'assistant-a', no: 'B9001', model: 'assistant-model' }],
    })

    await controller.pollOrchestration()

    expect(creates).toHaveLength(0)
  })

  it('setAutoAssignEnabled requires the assistant MCP tools first', async () => {
    const { controller } = await mountController({ tasks: [], mcpEnabled: false })

    await expect(controller.setAutoAssignEnabled(true)).rejects.toThrow('MCP')
    expect(controller.getAutoAssignEnabled()).toBe(false)
  })
})
