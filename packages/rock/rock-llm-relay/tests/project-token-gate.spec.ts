import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_GLOBAL_BOT_AUTH_KEY,
  DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS,
  DEFAULT_PROJECT_TOKEN_SKEW_MS,
  DEFAULT_PROJECT_TOKEN_TTL_MS,
  RockLlmRelay,
  extractRockSessionIds,
  extractProjectTokenClaims,
} from '../src/relay.ts'
import { RelayStore } from '../src/store.ts'
import type { ProjectAuth, ProjectBotScope } from '../src/types.ts'

const PROJECT = 'proj-a'
const BOT_NO = 'B0005'
const PROJECT_KEY = 'sk-proj-test-key'

const SCOPES: Record<string, ProjectBotScope> = {
  'bot-project': { projectId: PROJECT, no: BOT_NO },
  'bot-other': { projectId: 'proj-b', no: 'B0006' },
  'bot-off': { projectId: 'proj-off', no: BOT_NO },
  'bot-global': { no: BOT_NO },
}

const AUTH: Record<string, ProjectAuth> = {
  [PROJECT]: { projectId: PROJECT, enabled: true, botAuthKey: PROJECT_KEY },
  'proj-b': { projectId: 'proj-b', enabled: true, botAuthKey: 'sk-proj-other-key' },
  'proj-off': { projectId: 'proj-off', enabled: false },
}

const IDENTITY_SKILL = [
  '# bot-b0005 身份与工作入口',
  '',
  '## 默认第一步：生成项目 token（仅项目 bot）',
  '',
  '成功时 stdout 只有一行 `[SEAGULL-BOT-AUTH v1 project=... bot=B0005 ts=... sig=...]`。',
].join('\n')

function marker(
  projectId: string = PROJECT,
  botNo: string = BOT_NO,
  key: string = PROJECT_KEY,
  ts: number = Date.now(),
  sessionId: string = 'session-agent-1',
  agentName: string = 'dsh',
): string {
  const sig = createHmac('sha256', key).update(`${projectId}|${botNo}|${agentName}|${sessionId}|${ts}`).digest('hex')
  return `[SEAGULL-BOT-AUTH v1 project=${projectId} bot=${botNo} agentName=${agentName} agentSessionId=${sessionId} ts=${ts} sig=${sig}]`
}

function sseResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('RockLlmRelay project token gate', () => {
  const servers: RockLlmRelay[] = []

  afterEach(async () => {
    await Promise.all(servers.map(server => server.stop()))
    servers.length = 0
  })

  function makeRelay(overrides: Partial<ConstructorParameters<typeof RockLlmRelay>[0]> = {}) {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const onForward = vi.fn()
    const store = new RelayStore()
    const server = new RockLlmRelay({
      host: '127.0.0.1',
      port: 0,
      localKey: 'sk-rock-test',
      cloudBaseUrl: 'http://cloud.test',
      connectorClientId: 'rock-a',
      resolveEmployeeId: () => 'employee-a',
      resolveBotScope: id => SCOPES[id],
      resolveProjectAuth: id => AUTH[id],
      forward,
      onForward,
      store,
      ...overrides,
    })
    servers.push(server)
    return { server, forward, onForward, store }
  }

  function post(
    port: number,
    agentBotId: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/v1/bots/${agentBotId}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-rock-test',
        ...headers,
      },
      body: JSON.stringify(body),
    })
  }

  function chat(messages: unknown[]): { model: string; messages: unknown[] } {
    return { model: 'seagull-relay', messages }
  }

  it('extracts every marker from messages in encounter order', () => {
    const first = marker(PROJECT, BOT_NO, PROJECT_KEY, 1700000000000)
    const second = marker('proj-b', 'B0006', 'sk-proj-other-key', 1700000001000)
    const claims = extractProjectTokenClaims([`before ${first} after`, second])
    expect(claims).toHaveLength(2)
    expect(claims[0]).toMatchObject({ projectId: PROJECT, botNo: BOT_NO, sessionId: 'session-agent-1', ts: 1700000000000 })
    expect(claims[0]!.sig).toMatch(/^[0-9a-f]{64}$/)
    expect(claims[1]).toMatchObject({ projectId: 'proj-b', botNo: 'B0006', sessionId: 'session-agent-1', ts: 1700000001000 })
    expect(claims[1]!.sig).toMatch(/^[0-9a-f]{64}$/)
  })

  it('extracts the agentSessionId from the marker', () => {
    const token = marker(PROJECT, BOT_NO, PROJECT_KEY, 1700000000000, 'session-agent-1')
    const claims = extractProjectTokenClaims([token])
    expect(claims).toHaveLength(1)
    expect(claims[0]!.sessionId).toBe('session-agent-1')
  })

  it('extracts the agentName from the marker', () => {
    const token = marker(PROJECT, BOT_NO, PROJECT_KEY, 1700000000000, '', 'codex')
    const claims = extractProjectTokenClaims([token])
    expect(claims).toHaveLength(1)
    expect(claims[0]!.agentName).toBe('codex')
  })

  it('extracts rock session ids from context markers in order', () => {
    const ids = extractRockSessionIds([
      'before [x-rock-session-id=rock-relay-1] after',
      '[x-rock-session-id=rock-relay-2]',
    ])
    expect(ids).toEqual(['rock-relay-1', 'rock-relay-2'])
  })

  it('immediately rejects a project bot with no token and no identity skill', async () => {
    const { server, forward, onForward } = makeRelay()
    const port = await server.start()

    const response = await post(
      port,
      'bot-project',
      chat([{ role: 'user', content: 'do the task' }]),
      { 'x-rock-session-id': 'session-no-skill' },
    )

    expect(response.status).toBe(401)
    const body = await response.json() as { type: string; error: { code: string } }
    expect(body.type).toBe('error')
    expect(body.error.code).toBe('project_token_required')
    expect(forward).not.toHaveBeenCalled()
    expect(onForward).toHaveBeenCalledTimes(1)
    expect(onForward.mock.calls[0]![0]).toMatchObject({ status: 401, error: 'project_token_required' })
  })

  it('grants a project bot with the identity skill a finite grace and rejects after it', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()
    const body = chat([{ role: 'user', content: IDENTITY_SKILL }])
    const headers = { 'x-rock-session-id': 'session-grace' }

    for (let i = 0; i < DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS; i += 1) {
      expect((await post(port, 'bot-project', body, headers)).status).toBe(200)
    }
    const rejected = await post(port, 'bot-project', body, headers)
    expect(rejected.status).toBe(401)
    expect((await rejected.json() as { error: { code: string } }).error.code).toBe('project_token_required')
    expect(forward).toHaveBeenCalledTimes(DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS)
  })

  it('accepts a token presented during grace, then serves the cached session without a token', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()
    const headers = { 'x-rock-session-id': 'session-upgrade' }

    expect((await post(port, 'bot-project', chat([{ role: 'user', content: IDENTITY_SKILL }]), headers)).status).toBe(200)
    const upgraded = await post(
      port,
      'bot-project',
      chat([{ role: 'user', content: `${IDENTITY_SKILL}\n\n${marker(PROJECT, BOT_NO, PROJECT_KEY, Date.now(), 'session-agent-1')}` }]),
      headers,
    )
    expect(upgraded.status).toBe(200)
    const cached = await post(port, 'bot-project', chat([{ role: 'user', content: IDENTITY_SKILL }]), headers)
    expect(cached.status).toBe(200)

    expect(forward).toHaveBeenCalledTimes(3)
    const headersOfCall = (index: number): Headers => (forward.mock.calls[index]![1] as RequestInit).headers as Headers
    expect(headersOfCall(0).get('x-seagull-project-id')).toBeNull()
    expect(headersOfCall(1).get('x-seagull-project-id')).toBe(PROJECT)
    expect(headersOfCall(2).get('x-seagull-project-id')).toBe(PROJECT)
    expect(headersOfCall(1).get('x-session-id')).toBe('session-agent-1')
    expect(headersOfCall(2).get('x-session-id')).toBe('session-agent-1')
  })

  it('declares the verified project and caches a valid token immediately', async () => {
    const { server, forward, store } = makeRelay()
    const port = await server.start()
    const headers = { 'x-rock-session-id': 'session-valid-token' }

    const first = await post(port, 'bot-project', chat([{ role: 'user', content: marker() }]), headers)
    const second = await post(port, 'bot-project', chat([{ role: 'user', content: 'no token now' }]), headers)

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(2)
    expect(((forward.mock.calls[1]![1] as RequestInit).headers as Headers).get('x-seagull-project-id')).toBe(PROJECT)
    expect(store.lookupSessionInfo('session-valid-token')).toMatchObject({
      sessionId: 'session-agent-1',
      projectId: PROJECT,
      isProjectAuthValidated: true,
    })
  })

  it('accepts a stable ts=0 token bound to its session id', async () => {
    const { server, forward, store } = makeRelay()
    const port = await server.start()
    const token = marker(PROJECT, BOT_NO, PROJECT_KEY, 0, 'session-stable')

    const response = await post(
      port,
      'bot-project',
      chat([{ role: 'user', content: token }]),
      { 'x-rock-session-id': 'stable-session' },
    )

    expect(response.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
    expect(store.lookupSessionInfo('stable-session')).toMatchObject({
      sessionId: 'session-stable',
      projectId: PROJECT,
      isProjectAuthValidated: true,
    })
  })

  it('writes a session-info entry and serves later requests without rescanning the marker', async () => {
    const { server, forward, store } = makeRelay()
    const port = await server.start()
    const token = marker(PROJECT, BOT_NO, PROJECT_KEY, Date.now(), 'session-agent-1')
    const headers = { 'x-rock-session-id': 'rock-session-1' }

    const first = await post(port, 'bot-project', chat([{ role: 'user', content: token }]), headers)
    expect(first.status).toBe(200)
    expect(store.lookupSessionInfo('rock-session-1')).toMatchObject({
      sessionId: 'session-agent-1',
      projectId: PROJECT,
      isProjectAuthValidated: true,
    })

    const second = await post(port, 'bot-project', chat([{ role: 'user', content: 'no marker now' }]), headers)
    expect(second.status).toBe(200)
    const forwarded = (forward.mock.calls[1]![1] as RequestInit).headers as Headers
    expect(forwarded.get('x-seagull-project-id')).toBe(PROJECT)
    expect(forwarded.get('x-session-id')).toBe('session-agent-1')
  })

  it('registers a token discovered by the LLM message scan with tokenFrom messages', async () => {
    const { server, store } = makeRelay()
    const port = await server.start()
    const token = marker(PROJECT, BOT_NO, PROJECT_KEY, Date.now(), 'session-agent-1')

    const response = await post(
      port,
      'bot-project',
      chat([{ role: 'user', content: token }]),
      { 'x-rock-session-id': 'rock-scan-auth' },
    )

    expect(response.status).toBe(200)
    expect(store.lookupSessionAuth(token)).toMatchObject({
      sessionId: 'session-agent-1',
      projectId: PROJECT,
      tokenFrom: 'messages',
    })
  })

  it('serves a request from a session-info entry without a marker', async () => {
    const { server, forward, store } = makeRelay()
    const port = await server.start()
    store.registerSessionInfo('rock-session-pre', {
      sessionId: 'session-agent-pre',
      botNo: BOT_NO,
      projectId: PROJECT,
      createTs: Date.now(),
      isProjectAuthValidated: true,
    })

    const response = await post(
      port,
      'bot-project',
      chat([{ role: 'user', content: 'no marker at all' }]),
      { 'x-rock-session-id': 'rock-session-pre' },
    )

    expect(response.status).toBe(200)
    const forwarded = (forward.mock.calls[0]![1] as RequestInit).headers as Headers
    expect(forwarded.get('x-seagull-project-id')).toBe(PROJECT)
    expect(forwarded.get('x-session-id')).toBe('session-agent-pre')
  })

  it('overwrites the inbound x-session-id with the bound agent session id', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()
    const token = marker(PROJECT, BOT_NO, PROJECT_KEY, Date.now(), 'session-agent-1')

    const response = await post(
      port,
      'bot-project',
      chat([{ role: 'user', content: token }]),
      { 'x-rock-session-id': 'rock-session-1', 'x-session-id': 'tool-session-attacker' },
    )

    expect(response.status).toBe(200)
    const forwarded = (forward.mock.calls[0]![1] as RequestInit).headers as Headers
    expect(forwarded.get('x-session-id')).toBe('session-agent-1')
  })

  it('rejects invalid signatures, mismatched bots, expired tokens, and missing keys', async () => {
    const { server } = makeRelay()
    const port = await server.start()
    const cases: Array<{ name: string; bot: string; token: string; status: number; code: string }> = [
      { name: 'wrong signature', bot: 'bot-project', token: marker(PROJECT, BOT_NO, 'wrong-key'), status: 401, code: 'project_token_invalid' },
      { name: 'wrong bot', bot: 'bot-project', token: marker(PROJECT, 'B9999'), status: 401, code: 'project_token_invalid' },
      {
        name: 'expired token',
        bot: 'bot-project',
        token: marker(PROJECT, BOT_NO, PROJECT_KEY, Date.now() - DEFAULT_PROJECT_TOKEN_TTL_MS - DEFAULT_PROJECT_TOKEN_SKEW_MS - 1000),
        status: 401,
        code: 'project_token_invalid',
      },
      { name: 'missing key', bot: 'bot-off', token: marker('proj-off', BOT_NO, 'sk-proj-off-key'), status: 401, code: 'project_token_invalid' },
      { name: 'missing session id', bot: 'bot-project', token: marker(PROJECT, BOT_NO, PROJECT_KEY, 0, ''), status: 401, code: 'project_token_invalid' },
    ]
    for (const testCase of cases) {
      const response = await post(
        port,
        testCase.bot,
        chat([{ role: 'user', content: testCase.token }]),
        { 'x-rock-session-id': `invalid-${testCase.name}` },
      )
      expect(response.status, testCase.name).toBe(testCase.status)
      expect((await response.json() as { error: { code: string } }).error.code, testCase.name).toBe(testCase.code)
    }
  })

  it('lets a global bot pass without a token and without declaring a project', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await post(
      port,
      'bot-global',
      chat([{ role: 'user', content: 'global task' }]),
      { 'x-rock-session-id': 'global-no-token' },
    )

    expect(response.status).toBe(200)
    expect(((forward.mock.calls[0]![1] as RequestInit).headers as Headers).get('x-seagull-project-id')).toBeNull()
  })

  it('validates a global bot token and declares the project', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await post(
      port,
      'bot-global',
      chat([{ role: 'user', content: marker() }]),
      { 'x-rock-session-id': 'global-with-token' },
    )

    expect(response.status).toBe(200)
    expect(((forward.mock.calls[0]![1] as RequestInit).headers as Headers).get('x-seagull-project-id')).toBe(PROJECT)
  })

  it('verifies an empty-project global bot token without resolving project auth', async () => {
    const { server, forward } = makeRelay({
      resolveProjectAuth: (projectId) => {
        if (projectId === '') throw new Error('projectDir must be a non-empty path segment')
        return AUTH[projectId]
      },
    })
    const port = await server.start()

    const response = await post(
      port,
      'bot-global',
      chat([{ role: 'user', content: marker('', BOT_NO, DEFAULT_GLOBAL_BOT_AUTH_KEY, Date.now(), 'session-global-empty') }]),
      { 'x-rock-session-id': 'global-empty-project-token' },
    )

    expect(response.status).toBe(200)
    expect(((forward.mock.calls[0]![1] as RequestInit).headers as Headers).get('x-seagull-project-id')).toBeNull()
  })

  it('rejects a global bot token that does not belong to the routed bot', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await post(
      port,
      'bot-global',
      chat([{ role: 'user', content: marker(PROJECT, 'B9999') }]),
      { 'x-rock-session-id': 'global-invalid-token' },
    )

    expect(response.status).toBe(401)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('project_token_invalid')
    expect(forward).not.toHaveBeenCalled()
  })

  it('extracts tokens from chat, Anthropic, and responses message/tool-result texts', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()
    const token = marker()
    const cases: Array<{ name: string; body: unknown }> = [
      {
        name: 'chat-content-blocks',
        body: chat([{ role: 'user', content: [{ type: 'text', text: `context\n${token}` }] }]),
      },
      {
        name: 'anthropic-system',
        body: { model: 'seagull-relay', system: [{ type: 'text', text: token }], messages: [{ role: 'user', content: 'hi' }] },
      },
      {
        name: 'anthropic-tool-result',
        body: {
          model: 'seagull-relay',
          messages: [{
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: token }] }],
          }],
        },
      },
      {
        name: 'responses-message',
        body: {
          model: 'seagull-relay',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: token }] }],
        },
      },
      {
        name: 'responses-tool-output',
        body: { model: 'seagull-relay', input: [{ type: 'function_call_output', call_id: 'c1', output: token }] },
      },
    ]

    for (const testCase of cases) {
      const response = await post(port, 'bot-project', testCase.body, {
        'x-rock-session-id': `protocol-${testCase.name}`,
      })
      expect(response.status, testCase.name).toBe(200)
    }
    expect(forward).toHaveBeenCalledTimes(cases.length)
    for (let i = 0; i < cases.length; i += 1) {
      expect(((forward.mock.calls[i]![1] as RequestInit).headers as Headers).get('x-seagull-project-id')).toBe(PROJECT)
    }
  })

  it('only scans the configured leading message count for a token', async () => {
    const { server, forward } = makeRelay({ projectTokenScanMessages: 1 })
    const port = await server.start()

    const response = await post(
      port,
      'bot-project',
      chat([
        { role: 'user', content: 'first message' },
        { role: 'user', content: marker() },
      ]),
      { 'x-rock-session-id': 'scan-limit' },
    )

    expect(response.status).toBe(401)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('project_token_required')
    expect(forward).not.toHaveBeenCalled()
  })
})
