import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { mapToM3 } from '../src/m3.ts'

/** Build a minimal session-event fixture (branded seq/time are test-owned). */
function event(type: string, data: unknown): SessionEvent {
  return { type, seq: 1, time: Date.now(), data } as unknown as SessionEvent
}

describe('mapToM3', () => {
  it('maps tool/call to tool.call', () => {
    const mapped = mapToM3(event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' }))
    expect(mapped.type).toBe('tool.call')
    expect(mapped.payload).toMatchObject({ toolId: 'bash', stepId: 1, args: { cmd: 'ls' } })
  })

  it('maps tool/result to tool.result with ok flag and content', () => {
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
    expect(mapped.payload).toMatchObject({ toolId: 'call-1', ok: true, stepId: 1, content: 'file list...' })
  })

  it('maps assistant/message usage to llm.usage tokens', () => {
    const mapped = mapToM3(event('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: 2 },
    }))
    expect(mapped.type).toBe('llm.usage')
    expect(mapped.payload.tokens).toMatchObject({ input: 10, output: 5, reasoning: 2 })
  })

  it('preserves assistant reasoning and tool-call content', () => {
    const mapped = mapToM3(event('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'let me think' },
          { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }))
    expect(mapped.payload.content).toBeUndefined()
    expect(mapped.payload.reasoning).toBe('let me think')
    expect(mapped.payload.toolCalls).toEqual([{ id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' }])
  })

  it('preserves assistant visible text content', () => {
    const mapped = mapToM3(event('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    }))
    expect(mapped.payload.content).toBe('hello')
  })

  it('maps step/start and turn/end', () => {
    expect(mapToM3(event('step/start', { turn: 1, step: 1 }))).toMatchObject({
      type: 'step.start',
      payload: { stepId: 1 },
    })
    expect(mapToM3(event('turn/end', { turn: 1, reason: { kind: 'completed' } }))).toMatchObject({
      type: 'run.complete',
      payload: { outcome: 'success' },
    })
    expect(mapToM3(event('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }))).toMatchObject({
      type: 'run.complete',
      payload: { outcome: 'cancelled' },
    })
    expect(mapToM3(event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }))).toMatchObject({
      type: 'run.complete',
      payload: { outcome: 'failed' },
    })
  })

  it('passes unknown event types through unchanged', () => {
    const mapped = mapToM3(event('custom/thing', { a: 1 }))
    expect(mapped.type).toBe('custom/thing')
    expect(mapped.payload).toEqual({ a: 1 })
  })
})
