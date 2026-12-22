import { afterEach, describe, expect, it, vi } from 'vitest'
import { RockLlmRelay } from '../src/relay.ts'
import { enrichForwardLog } from '../src/index.ts'
import type { RelayForwardLog } from '../src/types.ts'

/** Derived relay session id format: `rock-relay-{UUID}`. */
const DERIVED_ID = /^rock-relay-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function relay(overrides: Partial<ConstructorParameters<typeof RockLlmRelay>[0]> = {}): RockLlmRelay {
  return new RockLlmRelay({
    host: '127.0.0.1',
    port: 0,
    localKey: 'sk-rock-test',
    cloudBaseUrl: 'http://cloud.test',
    resolveConnectorKey: () => 'sk-connector-test',
    connectorClientId: 'rock-a',
    resolveEmployeeId: agentBotId => agentBotId === 'agent-bot-C' ? 'employee-a' : undefined,
    ...overrides,
  })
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

describe('RockLlmRelay', () => {
  let servers: RockLlmRelay[] = []

  afterEach(async () => {
    await Promise.all(servers.map(server => server.stop()))
    servers = []
  })

  it('parses the agent bot from the base_url path and forwards with provenance', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward })
    servers.push(server)
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('data:')

    expect(forward).toHaveBeenCalledTimes(1)
    const [url, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/v1/bots/agent-bot-C/chat/completions')
    const headers = init.headers as Headers
    expect(headers.get('x-seagull-agent-bot-id')).toBe('agent-bot-C')
    expect(headers.get('x-seagull-employee-id')).toBe('employee-a')
    expect(headers.get('x-seagull-connector-client-id')).toBe('rock-a')
    expect(headers.get('x-seagull-relayed')).toBe('true')
    expect(headers.get('x-rock-llm-source')).toBe('llm-relay')
    expect(headers.get('authorization')).toBe('Bearer sk-connector-test')
  })

  it('replaces the request model with the bot-binding placeholder', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'gpt-5', messages: [] }),
    })

    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    const body = JSON.parse(init.body as string) as { model: string }
    expect(body.model).toBe('seagull-relay')
  })

  it('forwards to the onboarding base URL when the resolver returns one', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, resolveCloudBaseUrl: () => 'https://seagull.example' })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    const [url] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('https://seagull.example/v1/bots/agent-bot-C/chat/completions')
  })

  it('falls back to the configured cloudBaseUrl when the resolver returns undefined', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, resolveCloudBaseUrl: () => undefined })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    const [url] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/v1/bots/agent-bot-C/chat/completions')
  })

  it('forwards the /responses suffix to the per-bot cloud endpoint', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', input: [] }),
    })

    const [url, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/v1/bots/agent-bot-C/responses')
    expect((init.headers as Headers).get('authorization')).toBe('Bearer sk-connector-test')
  })

  it('canonicalizes the Anthropic SDK `/v1/messages` suffix to `/messages`', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const onForward = vi.fn()
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    const [url, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/v1/bots/agent-bot-C/messages')
    expect((init.headers as Headers).get('authorization')).toBe('Bearer sk-connector-test')

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.pathSuffix).toBe('/messages')
    expect(log.wireProtocol).toBe('anthropic-messages')
  })

  it('authenticates the Anthropic `x-api-key` header', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward })
    servers.push(server)
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    expect(response.status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
    const [url, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/v1/bots/agent-bot-C/messages')
    expect((init.headers as Headers).get('authorization')).toBe('Bearer sk-connector-test')
  })

  it('preserves the query string while canonicalizing the Anthropic path', async () => {
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const onForward = vi.fn()
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    const [url] = forward.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://cloud.test/v1/bots/agent-bot-C/messages?beta=true')

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.pathSuffix).toBe('/messages')
    expect(log.wireProtocol).toBe('anthropic-messages')
  })

  it('returns 401 for a request missing the local bearer key', async () => {
    const forward = vi.fn()
    const server = relay({ forward })
    servers.push(server)
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    expect(response.status).toBe(401)
    expect(forward).not.toHaveBeenCalled()
  })

  it('returns 401 for a request with the wrong local bearer key', async () => {
    const forward = vi.fn()
    const server = relay({ forward })
    servers.push(server)
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-wrong' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [] }),
    })

    expect(response.status).toBe(401)
    expect(forward).not.toHaveBeenCalled()
  })

  it('returns 404 for a path that does not name an agent bot', async () => {
    const server = relay({ forward: vi.fn() })
    servers.push(server)
    const port = await server.start()

    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-rock-test' },
    })
    expect(response.status).toBe(404)
  })

  it('records the forward model mapping and session ids via onForward', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-rock-test',
        'x-rock-session-id': 'bot-test-123',
        'x-session-id': 'tool-session-456',
      },
      body: JSON.stringify({ model: 'gpt-5', messages: [] }),
    })

    expect(onForward).toHaveBeenCalledTimes(1)
    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.agentBotId).toBe('agent-bot-C')
    expect(log.pathSuffix).toBe('/chat/completions')
    expect(log.requestModel).toBe('gpt-5')
    expect(log.mappedModel).toBe('seagull-relay')
    expect(log.rockSessionId).toBe('bot-test-123')
    expect(log.toolSessionId).toBe('tool-session-456')
    expect(log.status).toBe(200)
    expect(log.startedAt).toBeTypeOf('string')
    expect(log.durationMs).toBeTypeOf('number')
    expect(log.durationMs).toBeGreaterThanOrEqual(0)

    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    const forwarded = init.headers as Headers
    expect(forwarded.get('x-rock-session-id')).toBe('bot-test-123')
    // The inbound `x-session-id` is ignored; with no bound info entry or body
    // `sessionId`, the relay does not stamp `x-session-id`.
    expect(forwarded.get('x-session-id')).toBeNull()
  })

  it('falls back to the body sessionId as the tool session id and forwards x-session-id', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'gpt-5', sessionId: 'bot-test-789', messages: [] }),
    })

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.rockSessionId).toBeUndefined()
    expect(log.toolSessionId).toBe('bot-test-789')

    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    const forwarded = init.headers as Headers
    expect(forwarded.get('x-rock-session-id')).toBeNull()
    expect(forwarded.get('x-session-id')).toBe('bot-test-789')
  })

  it('records a forward failure with an error diagnostic', async () => {
    const onForward = vi.fn()
    const server = relay({ forward: vi.fn().mockRejectedValue(new Error('upstream down')), onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({ model: 'gpt-5', messages: [] }),
    })

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.status).toBeUndefined()
    expect(log.error).toBe('upstream down')
  })

  it('derives a stable session id from the first user message when the executor sends none', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-rock-test' },
      body: JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: 'build the thing' }] }),
    })

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.rockSessionId).toMatch(DERIVED_ID)

    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect((init.headers as Headers).get('x-rock-session-id')).toBe(log.rockSessionId)
  })

  it('reuses the derived session id for the same first user message as the conversation grows', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    const first = JSON.stringify({
      model: 'seagull-relay',
      messages: [{ role: 'user', content: 'same task' }],
    })
    const second = JSON.stringify({
      model: 'seagull-relay',
      messages: [
        { role: 'user', content: 'same task' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'more' },
      ],
    })
    for (const body of [first, second]) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body,
      })
    }

    const ids = onForward.mock.calls.map(call => (call[0] as RelayForwardLog).rockSessionId)
    expect(ids[0]).toMatch(DERIVED_ID)
    expect(ids[1]).toBe(ids[0])
  })

  it('starts a new generation when a completed session repeats with the same message count', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    const body = JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: 'same task' }] })
    for (let i = 0; i < 2; i += 1) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body,
      })
    }

    const ids = onForward.mock.calls.map(call => (call[0] as RelayForwardLog).rockSessionId)
    expect(ids[0]).toMatch(DERIVED_ID)
    expect(ids[1]).toMatch(DERIVED_ID)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('derives a different session id for a different first user message', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    for (const text of ['task one', 'task two']) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body: JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: text }] }),
      })
    }

    const ids = onForward.mock.calls.map(call => (call[0] as RelayForwardLog).rockSessionId)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('keeps an inbound x-rock-session-id over the derived fingerprint id', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-rock-test',
        'x-rock-session-id': 'parent-session-1',
      },
      body: JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: 'task' }] }),
    })

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.rockSessionId).toBe('parent-session-1')
    const [, init] = forward.mock.calls[0]! as [string, RequestInit]
    expect((init.headers as Headers).get('x-rock-session-id')).toBe('parent-session-1')
  })

  it('mints a new generation id when the same first message restarts with a smaller message count', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    const live = JSON.stringify({
      model: 'seagull-relay',
      messages: [
        { role: 'user', content: 'same task' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'more' },
      ],
    })
    const restarted = JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: 'same task' }] })
    for (const body of [live, restarted]) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body,
      })
    }

    const ids = onForward.mock.calls.map(call => (call[0] as RelayForwardLog).rockSessionId)
    expect(ids[0]).toMatch(DERIVED_ID)
    expect(ids[1]).toMatch(DERIVED_ID)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('includes the request model in the fingerprint', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    for (const model of ['seagull-relay', 'other-model']) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'same task' }] }),
      })
    }

    const ids = onForward.mock.calls.map(call => (call[0] as RelayForwardLog).rockSessionId)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('matches by the first assistant tool call even when the message count drops', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    const bodies = [
      JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: 'same task' }] }),
      JSON.stringify({
        model: 'seagull-relay',
        messages: [
          { role: 'user', content: 'same task' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_A', name: 'skill', input: { id: 'bot-x' } }] },
          { role: 'user', content: 'more' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_B', name: 'read', input: { path: '/x' } }] },
          { role: 'user', content: 'more' },
        ],
      }),
      // Compaction drops the message count, but the first assistant tool call is unchanged.
      JSON.stringify({
        model: 'seagull-relay',
        messages: [
          { role: 'user', content: 'same task' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_A', name: 'skill', input: { id: 'bot-x' } }] },
          { role: 'user', content: 'summary' },
        ],
      }),
    ]
    for (const body of bodies) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body,
      })
    }

    const ids = onForward.mock.calls.map(call => (call[0] as RelayForwardLog).rockSessionId)
    expect(ids[0]).toMatch(DERIVED_ID)
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).toBe(ids[0])
  })

  it('matches by the first responses function_call when the message count drops', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    const bodies = [
      JSON.stringify({ model: 'seagull-relay', input: [{ type: 'message', role: 'user', content: 'same task' }] }),
      JSON.stringify({
        model: 'seagull-relay',
        input: [
          { type: 'message', role: 'user', content: 'same task' },
          { type: 'function_call', call_id: 'call_A', name: 'skill', arguments: '{"id":"bot-x"}' },
          { type: 'function_call_output', call_id: 'call_A', output: 'ok' },
          { type: 'function_call', call_id: 'call_B', name: 'read', arguments: '{"path":"/x"}' },
        ],
      }),
      // Compaction drops the message count, but the first function_call is unchanged.
      JSON.stringify({
        model: 'seagull-relay',
        input: [
          { type: 'message', role: 'user', content: 'same task' },
          { type: 'function_call', call_id: 'call_A', name: 'skill', arguments: '{"id":"bot-x"}' },
          { type: 'message', role: 'user', content: 'summary' },
        ],
      }),
    ]
    for (const body of bodies) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body,
      })
    }

    const logs = onForward.mock.calls.map(call => call[0] as RelayForwardLog)
    expect(logs[0]!.rockSessionId).toMatch(DERIVED_ID)
    expect(logs[1]!.rockSessionId).toBe(logs[0]!.rockSessionId)
    expect(logs[2]!.rockSessionId).toBe(logs[0]!.rockSessionId)
    expect(logs[1]!.toolUseHash).toMatch(/^[0-9a-f]{64}$/)
    expect(logs[2]!.toolUseHash).toBe(logs[1]!.toolUseHash)
  })

  it('matches by the first chat-completions tool_calls entry when the message count drops', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    const bodies = [
      JSON.stringify({ model: 'seagull-relay', messages: [{ role: 'user', content: 'same task' }] }),
      JSON.stringify({
        model: 'seagull-relay',
        messages: [
          { role: 'user', content: 'same task' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_A',
              type: 'function',
              function: { name: 'skill', arguments: '{"id":"bot-x"}' },
            }],
          },
          { role: 'tool', tool_call_id: 'call_A', content: 'ok' },
          { role: 'user', content: 'more' },
        ],
      }),
      // Compaction drops the message count, but the first tool_calls entry is unchanged.
      JSON.stringify({
        model: 'seagull-relay',
        messages: [
          { role: 'user', content: 'same task' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_A',
              type: 'function',
              function: { name: 'skill', arguments: '{"id":"bot-x"}' },
            }],
          },
          { role: 'user', content: 'summary' },
        ],
      }),
    ]
    for (const body of bodies) {
      await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
        body,
      })
    }

    const logs = onForward.mock.calls.map(call => call[0] as RelayForwardLog)
    expect(logs[0]!.rockSessionId).toMatch(DERIVED_ID)
    expect(logs[1]!.rockSessionId).toBe(logs[0]!.rockSessionId)
    expect(logs[2]!.rockSessionId).toBe(logs[0]!.rockSessionId)
    expect(logs[1]!.toolUseHash).toMatch(/^[0-9a-f]{64}$/)
    expect(logs[2]!.toolUseHash).toBe(logs[1]!.toolUseHash)
  })

  it('records the first assistant tool use hash in the forward log', async () => {
    const onForward = vi.fn()
    const forward = vi.fn().mockResolvedValue(sseResponse())
    const server = relay({ forward, onForward })
    servers.push(server)
    const port = await server.start()

    await fetch(`http://127.0.0.1:${port}/v1/bots/agent-bot-C/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-rock-test' },
      body: JSON.stringify({
        model: 'seagull-relay',
        messages: [
          { role: 'user', content: 'same task' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: { path: '/a' } }] },
          { role: 'user', content: 'more' },
        ],
      }),
    })

    const log = onForward.mock.calls[0]![0] as RelayForwardLog
    expect(log.toolUseHash).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('enrichForwardLog', () => {
  it('attaches bot name, bound model, and bound tool when the identity resolves them', () => {
    const log: RelayForwardLog = { timestamp: 't', agentBotId: 'bot-a', pathSuffix: '/chat/completions', mappedModel: 'seagull-relay' }
    const enriched = enrichForwardLog(log, {
      getClaims: () => [{ agentBotId: 'bot-a', name: 'Bot A', employeeId: 'e1', model: { model: 'gpt-5' } }],
      getAssistants: () => [],
      toolBindingOf: id => id === 'bot-a' ? 'codex' : undefined,
    })
    expect(enriched).toEqual({
      timestamp: 't',
      agentBotId: 'bot-a',
      pathSuffix: '/chat/completions',
      mappedModel: 'seagull-relay',
      botName: 'Bot A',
      boundModel: 'gpt-5',
      toolType: 'codex',
    })
  })

  it('leaves the record unchanged when the identity is absent', () => {
    const log: RelayForwardLog = { timestamp: 't', agentBotId: 'bot-a', pathSuffix: '/chat/completions', mappedModel: 'seagull-relay' }
    expect(enrichForwardLog(log, undefined)).toBe(log)
  })
})
