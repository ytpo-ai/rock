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

  it('registers a verified token via the register tool and writes the auth table', async () => {
    const { server, store, forward } = makeRelay()
    const port = await server.start()
    const token = marker()

    const response = await register(port, 'bot-project', token)

    expect(response.status).toBe(200)
    expect(store.lookupSessionAuth(token)).toMatchObject({
      sessionId: SESSION_ID,
      botNo: BOT_NO,
      projectId: PROJECT,
      tokenFrom: 'mcp',
    })
    expect(forward).not.toHaveBeenCalled()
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
