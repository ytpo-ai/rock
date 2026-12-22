import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RockLlmRelay } from '../src/relay.ts'
import { RelayStore } from '../src/store.ts'
import type { ProjectAuth, ProjectBotScope } from '../src/types.ts'

const PROJECT = 'proj-a'
const BOT_NO = 'B0005'
const PROJECT_KEY = 'sk-proj-test-key'
const SESSION_ID = 'session-agent-1'

const SCOPES: Record<string, ProjectBotScope> = {
  'bot-project': { projectId: PROJECT, no: BOT_NO },
  'bot-global': { no: BOT_NO },
  'bot-other': { projectId: 'proj-b', no: 'B0006' },
}

const AUTH: Record<string, ProjectAuth> = {
  [PROJECT]: { projectId: PROJECT, enabled: true, botAuthKey: PROJECT_KEY },
}

function marker(
  projectId: string = PROJECT,
  botNo: string = BOT_NO,
  key: string = PROJECT_KEY,
  ts: number = Date.now(),
  sessionId: string = SESSION_ID,
  agentName: string = 'dsh',
): string {
  const sig = createHmac('sha256', key).update(`${projectId}|${botNo}|${agentName}|${sessionId}|${ts}`).digest('hex')
  return `[SEAGULL-BOT-AUTH v1 project=${projectId} bot=${botNo} agentName=${agentName} agentSessionId=${sessionId} ts=${ts} sig=${sig}]`
}

function jsonResponse(): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function toolsListResponse(): Response {
  return new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { tools: [{ name: 'create-bot', description: 'create', inputSchema: { type: 'object' } }] },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function controllableSseResponse(): {
  response: Response
  send: (text: string) => void
  close: () => void
} {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(source) { controller = source },
  })
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    }),
    send: (text) => { controller?.enqueue(encoder.encode(text)) },
    close: () => { controller?.close() },
  }
}

describe('RockLlmRelay MCP gate', () => {
  const servers: RockLlmRelay[] = []

  afterEach(async () => {
    await Promise.all(servers.map(server => server.stop()))
    servers.length = 0
  })

  function makeRelay(overrides: Partial<ConstructorParameters<typeof RockLlmRelay>[0]> = {}) {
    const forward = vi.fn().mockResolvedValue(jsonResponse())
    const onForward = vi.fn()
    const store = new RelayStore()
    const server = new RockLlmRelay({
      host: '127.0.0.1',
      port: 0,
      localKey: 'sk-rock-test',
      cloudBaseUrl: 'http://cloud.test',
      resolveConnectorKey: () => 'sk-connector-test',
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

  async function postMcp(port: number, agentBotId: string, method: string, params: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/v1/bots/${agentBotId}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  }

  function register(port: number, agentBotId: string, token: string): Promise<Response> {
    return postMcp(port, agentBotId, 'tools/call', { name: 'seagull_register_bot_session', arguments: { botSessionAuth: token } })
  }

  function postLlm(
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

  function registrationText(body: unknown): string {
    const result = (body as { result: { content: Array<{ text: string }> } }).result
    return result.content.map(content => content.text).join('\n')
  }

  function sessionMarker(text: string): string {
    const match = /\[x-rock-session-id=([^\s\]]+)\]/.exec(text)
    if (match?.[1] === undefined) throw new Error(`no session marker in: ${text}`)
    return match[1]
  }

  it('registers a verified token via the register tool and writes the auth table', async () => {
    const { server, store, forward } = makeRelay()
    const port = await server.start()
    const token = marker()

    const response = await register(port, 'bot-project', token)

    expect(response.status).toBe(200)
    const text = registrationText(await response.json())
    const rockSessionId = sessionMarker(text)
    expect(text).toContain(token)
    expect(text).toContain('压缩上下文时必须原样保留')
    expect(store.lookupSessionAuth(token)).toMatchObject({
      sessionId: SESSION_ID,
      botNo: BOT_NO,
      projectId: PROJECT,
      tokenFrom: 'mcp',
      rockSessionId,
    })
    expect(store.lookupSessionInfo(rockSessionId)).toMatchObject({
      sessionId: SESSION_ID,
      botNo: BOT_NO,
      projectId: PROJECT,
      isProjectAuthValidated: true,
    })
    expect(forward).not.toHaveBeenCalled()
  })

  it('reuses the rock session already created by an LLM scan when registering later', async () => {
    const { server, store } = makeRelay()
    const port = await server.start()
    const token = marker()

    const scanned = await postLlm(
      port,
      'bot-project',
      { model: 'seagull-relay', messages: [{ role: 'user', content: token }] },
      { 'x-rock-session-id': 'rock-scan-1' },
    )
    expect(scanned.status).toBe(200)

    const response = await register(port, 'bot-project', token)
    const text = registrationText(await response.json())
    expect(sessionMarker(text)).toBe('rock-scan-1')
    expect(store.lookupSessionAuth(token)?.rockSessionId).toBe('rock-scan-1')
  })

  it('continues from the context session marker after a fingerprint change', async () => {
    const { server, forward, onForward } = makeRelay()
    const port = await server.start()
    const token = marker()
    const registered = await register(port, 'bot-project', token)
    const rockSessionId = sessionMarker(registrationText(await registered.json()))

    const compacted = await postLlm(
      port,
      'bot-project',
      {
        model: 'seagull-relay',
        messages: [{
          role: 'user',
          content: `compact summary of earlier work\n[x-rock-session-id=${rockSessionId}]`,
        }],
      },
    )

    expect(compacted.status).toBe(200)
    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    const headers = init.headers as Headers
    expect(headers.get('x-rock-session-id')).toBe(rockSessionId)
    expect(headers.get('x-seagull-project-id')).toBe(PROJECT)
    expect(headers.get('x-session-id')).toBe(SESSION_ID)
    expect((onForward.mock.calls[0]![0] as { rockSessionId?: string }).rockSessionId).toBe(rockSessionId)
  })

  it('ignores a context session marker belonging to another bot', async () => {
    const { server, forward, onForward } = makeRelay()
    const port = await server.start()
    const token = marker()
    const registered = await register(port, 'bot-project', token)
    const rockSessionId = sessionMarker(registrationText(await registered.json()))

    const response = await postLlm(
      port,
      'bot-other',
      {
        model: 'seagull-relay',
        messages: [{ role: 'user', content: `[x-rock-session-id=${rockSessionId}]` }],
      },
    )

    expect(response.status).toBe(401)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('project_token_required')
    expect(forward).not.toHaveBeenCalled()
    expect((onForward.mock.calls[0]![0] as { rockSessionId?: string }).rockSessionId).not.toBe(rockSessionId)
  })

  it('registers a global bot token verified against the default key', async () => {
    const { server, store } = makeRelay()
    const port = await server.start()
    const token = marker('', BOT_NO, `sk-proj-${'0'.repeat(64)}`)

    const response = await register(port, 'bot-global', token)

    expect(response.status).toBe(200)
    expect(store.lookupSessionAuth(token)).toMatchObject({
      botNo: BOT_NO,
      projectId: '',
    })
  })

  it('rejects an invalid token on the register tool', async () => {
    const { server, store, forward } = makeRelay()
    const port = await server.start()
    const token = marker(PROJECT, BOT_NO, 'wrong-key')

    const response = await register(port, 'bot-project', token)

    expect(response.status).toBe(401)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('bot_session_auth_invalid')
    expect(store.lookupSessionAuth(token)).toBeUndefined()
    expect(forward).not.toHaveBeenCalled()
  })

  it('admits a tools/call with a registered token and forwards the body unchanged', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()
    const token = marker()
    await register(port, 'bot-project', token)

    const params = { name: 'create-bot', arguments: { botSessionAuth: token, name: 'demo' } }
    const response = await postMcp(port, 'bot-project', 'tools/call', params)

    expect(response.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
    const [url, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/api/v1/mcp')
    const body = JSON.parse(init.body as string) as { params: { arguments: Record<string, unknown> } }
    expect(body.params.arguments.botSessionAuth).toBe(token)
    const headers = init.headers as Headers
    expect(headers.get('x-seagull-agent-bot-id')).toBe('bot-project')
    expect(headers.get('x-seagull-relayed')).toBe('true')
    expect(headers.get('authorization')).toBe('Bearer sk-connector-test')
  })

  it('rejects a tools/call without a registered token', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await postMcp(port, 'bot-project', 'tools/call', { name: 'create-bot', arguments: {} })

    expect(response.status).toBe(403)
    const body = await response.json() as { error: { code: string } }
    expect(body.error.code).toBe('bot_session_auth_required')
    expect(forward).not.toHaveBeenCalled()
  })

  it('admits builtin.system.tool.show-schema without a registered token', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await postMcp(port, 'bot-project', 'tools/call', {
      name: 'builtin.system.tool.show-schema',
      arguments: { toolId: 'builtin.agent.bot.list' },
    })

    expect(response.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
    const [url] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/api/v1/mcp')
  })

  it('injects the register tool into tools/list', async () => {
    const { server, forward } = makeRelay()
    forward.mockResolvedValue(toolsListResponse())
    const port = await server.start()

    const response = await postMcp(port, 'bot-project', 'tools/list', {})

    expect(response.status).toBe(200)
    const body = await response.json() as { result: { tools: Array<{ name: string }> } }
    expect(body.result.tools.map(tool => tool.name)).toContain('seagull_register_bot_session')
    expect(forward).toHaveBeenCalledTimes(1)
  })

  it('forwards a non-tools/call method without a token', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await postMcp(port, 'bot-project', 'initialize', { protocolVersion: '2024-11-05' })

    expect(response.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
    const [url] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/api/v1/mcp')
  })

  it('streams an MCP GET SSE response from the cloud endpoint', async () => {
    const sse = controllableSseResponse()
    const { server, forward, onForward } = makeRelay()
    forward.mockResolvedValue(sse.response)
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/bot-project/mcp`, {
      method: 'GET',
      headers: { authorization: 'Bearer sk-rock-test', accept: 'text/event-stream' },
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(forward).toHaveBeenCalledTimes(1)
    const [url, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/api/v1/mcp')
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    const headers = init.headers as Headers
    expect(headers.get('content-type')).toBeNull()
    expect(headers.get('x-seagull-agent-bot-id')).toBe('bot-project')
    expect(headers.get('x-seagull-connector-client-id')).toBe('rock-a')
    expect(headers.get('x-seagull-relayed')).toBe('true')
    expect(headers.get('x-rock-llm-source')).toBe('llm-relay')
    expect(headers.get('authorization')).toBe('Bearer sk-connector-test')

    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    sse.send('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value)).toContain('notifications/tools/list_changed')

    sse.send(': ping\n\n')
    const second = await reader.read()
    expect(second.done).toBe(false)
    expect(decoder.decode(second.value)).toBe(': ping\n\n')

    sse.close()
    const end = await reader.read()
    expect(end.done).toBe(true)
    const log = onForward.mock.calls[0]![0] as { pathSuffix: string; status: number }
    expect(log.pathSuffix).toBe('/mcp')
    expect(log.status).toBe(200)
  })

  it('requires the relay key for an MCP GET request', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/bot-project/mcp`, { method: 'GET' })

    expect(response.status).toBe(401)
    expect(forward).not.toHaveBeenCalled()
  })

  it('rejects GET on non-MCP paths', async () => {
    const { server, forward } = makeRelay()
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/bot-project/chat/completions`, {
      method: 'GET',
      headers: { authorization: 'Bearer sk-rock-test' },
    })

    expect(response.status).toBe(405)
    expect(forward).not.toHaveBeenCalled()
  })

  it('reports an MCP GET upstream failure', async () => {
    const { server, forward, onForward } = makeRelay()
    forward.mockRejectedValue(new Error('sse upstream down'))
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/bot-project/mcp`, {
      method: 'GET',
      headers: { authorization: 'Bearer sk-rock-test' },
    })

    expect(response.status).toBe(502)
    const log = onForward.mock.calls[0]![0] as { error?: string }
    expect(log.error).toBe('sse upstream down')
  })

  it('forwards MCP to the onboarding base URL when the resolver returns one', async () => {
    const { server, forward } = makeRelay({
      resolveCloudBaseUrl: () => 'https://seagull.example',
    })
    const port = await server.start()

    const response = await postMcp(port, 'bot-project', 'initialize', { protocolVersion: '2024-11-05' })

    expect(response.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
    const [url] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('https://seagull.example/api/v1/mcp')
  })

  it('fails loud when no MCP base URL resolves instead of building a relative URL', async () => {
    const { server, forward } = makeRelay({
      cloudBaseUrl: '',
      resolveCloudBaseUrl: () => undefined,
    })
    const port = await server.start()

    const response = await postMcp(port, 'bot-project', 'initialize', { protocolVersion: '2024-11-05' })

    expect(response.status).toBe(502)
    expect(forward).not.toHaveBeenCalled()
    const body = await response.json() as { error: { message: string } }
    expect(body.error.message).toBe('no cloud base URL: complete onboarding first')
  })

  it('resolves a 工号 route key to the agent bot id for MCP forwarding', async () => {
    const { server, forward } = makeRelay({
      resolveAgentBotId: routeKey => routeKey === BOT_NO ? 'bot-project' : routeKey,
    })
    const port = await server.start()
    const token = marker()
    await register(port, 'bot-project', token)

    const response = await postMcp(port, BOT_NO, 'tools/call', { name: 'create-bot', arguments: { botSessionAuth: token } })

    expect(response.status).toBe(200)
    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect((init.headers as Headers).get('x-seagull-agent-bot-id')).toBe('bot-project')
  })
})
