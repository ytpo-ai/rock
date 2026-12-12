import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { mapToM3 } from '../src/m3.ts'

/** Build a minimal session-event fixture (branded seq/time are test-owned). */
function event(type: string, data: unknown): SessionEvent {
  return { type, seq: 1, time: Date.now(), data } as unknown as SessionEvent
}

describe('mapToM3', () => {
  it('maps system/message to system.message with turn/step/text', () => {
    const mapped = mapToM3(event('system/message', {
      turn: 1,
      step: 1,
      message: { role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
    }))
    expect(mapped.type).toBe('system.message')
    expect(mapped.payload).toMatchObject({ turn: 1, step: 1, text: 'system prompt' })
  })

  it('maps user/message to user.message with text and source', () => {
    const mapped = mapToM3(event('user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'build a todo app' }],
      source: { kind: 'user' },
    }))
    expect(mapped.type).toBe('user.message')
    expect(mapped.payload).toMatchObject({ text: 'build a todo app', source: 'user' })
  })

  it('maps tool/call to tool.call with turn/step/name/arguments', () => {
    const mapped = mapToM3(event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' }))
    expect(mapped.type).toBe('tool.call')
    expect(mapped.payload).toMatchObject({ turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' })
  })

  it('maps tool/result to tool.result with turn/step/content/isError', () => {
    const mapped = mapToM3(event('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'call-1',
        isError: false,
        content: [{ type: 'text', text: 'file list...' }],
        source: { kind: 'tool', callId: 'call-1' },
      },
    }))
    expect(mapped.type).toBe('tool.result')
    expect(mapped.payload).toMatchObject({ turn: 1, step: 1, toolCallId: 'call-1', content: 'file list...', isError: false })
  })

  it('maps assistant/message to assistant.message with turn/step/text/reasoning/toolCalls/tokens', () => {
    const mapped = mapToM3(event('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'let me think' },
          { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' },
          { type: 'text', text: 'done' },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: 2 },
    }))
    expect(mapped.type).toBe('assistant.message')
    expect(mapped.payload).toMatchObject({
      turn: 1,
      step: 1,
      text: 'done',
      reasoning: 'let me think',
      toolCalls: [{ id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' }],
    })
    expect(mapped.payload.tokens).toMatchObject({ input: 10, output: 5, reasoning: 2 })
  })

  it('omits empty assistant text/reasoning/toolCalls', () => {
    const mapped = mapToM3(event('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
    }))
    expect(mapped.type).toBe('assistant.message')
    expect(mapped.payload.text).toBeUndefined()
    expect(mapped.payload.reasoning).toBeUndefined()
    expect(mapped.payload.toolCalls).toBeUndefined()
  })

  it('maps step/start, step/end, turn/start, turn/end', () => {
    expect(mapToM3(event('step/start', { turn: 1, step: 1 }))).toMatchObject({
      type: 'step.start',
      payload: { turn: 1, step: 1 },
    })
    expect(mapToM3(event('step/end', { turn: 1, step: 1 }))).toMatchObject({
      type: 'step.complete',
      payload: { turn: 1, step: 1 },
    })
    expect(mapToM3(event('turn/start', { turn: 1 }))).toMatchObject({
      type: 'turn.start',
      payload: { turn: 1 },
    })
    expect(mapToM3(event('turn/end', { turn: 1, reason: { kind: 'completed' } }))).toMatchObject({
      type: 'turn.complete',
      payload: { turn: 1, outcome: 'success' },
    })
    expect(mapToM3(event('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }))).toMatchObject({
      type: 'turn.complete',
      payload: { turn: 1, outcome: 'cancelled' },
    })
    expect(mapToM3(event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }))).toMatchObject({
      type: 'turn.complete',
      payload: { turn: 1, outcome: 'failed' },
    })
  })

  it('passes unknown event types through unchanged', () => {
    const mapped = mapToM3(event('custom/thing', { a: 1 }))
    expect(mapped.type).toBe('custom/thing')
    expect(mapped.payload).toEqual({ a: 1 })
  })
})
