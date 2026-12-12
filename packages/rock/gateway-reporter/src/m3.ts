/**
 * Maps one harness session event into the M3 outbound event vocabulary
 * (`system.message` / `user.message` / `assistant.message` / `tool.call` /
 * `tool.result` / `step.*` / `turn.*`) that the Seagull ConnectorGateway
 * rebuilds into `agent_messages` + `agent_parts`. Unknown event types pass
 * through unchanged, so the durable log never silently drops a required event.
 *
 * Payloads carry the DSH turn/step coordinates where the event provides them,
 * so the cloud can group a session trace into「第 N 轮 · 第 K 步 · 工具调用」.
 *
 * @module @ytpo-ai/rock-gateway-reporter/m3
 */
import type {
  AssistantMessage,
  SessionEvent,
  SystemMessage,
  ToolResultMessage,
  UserMessage,
} from '@deepseek-ai/dsh-session'

/** One M3-mapped event: a stable type plus a JSON payload. */
export interface M3Event {
  type: string
  payload: Record<string, unknown>
}

/** A content block narrowed to the fields the mapper reads (text blocks). */
type TextBlockView = { type: string; text?: string }

/** Flatten the visible `text` blocks of a message into one string. */
function visibleText(blocks: readonly TextBlockView[]): string {
  let text = ''
  for (const block of blocks) {
    if (block.type === 'text') text += block.text ?? ''
  }
  return text
}

/** Extract visible text / reasoning / tool calls from an assistant message's content blocks. */
function assistantMessageContent(message: AssistantMessage): {
  text: string
  reasoning: string
  toolCalls: Array<{ id?: string; name: string; arguments?: string }>
} {
  let text = ''
  let reasoning = ''
  const toolCalls: Array<{ id?: string; name: string; arguments?: string }> = []
  for (const block of message.content) {
    if (block.type === 'text') text += block.text
    else if (block.type === 'reasoning') reasoning += block.text
    else if (block.type === 'tool-call') toolCalls.push({ id: String(block.id), name: block.name, arguments: block.arguments })
  }
  return { text, reasoning, toolCalls }
}

/** Flatten a tool result message's visible text blocks. */
function toolResultContent(message: ToolResultMessage): string {
  return visibleText(message.content)
}

/** Map one harness session event to its M3 outbound form. */
export function mapToM3(event: SessionEvent): M3Event {
  switch (event.type) {
    case 'system/message': {
      const message: SystemMessage = event.data.message
      return {
        type: 'system.message',
        payload: {
          turn: event.data.turn,
          step: event.data.step,
          text: visibleText(message.content),
        },
      }
    }
    case 'user/message': {
      const message: UserMessage = event.data
      const source = message.source as { kind?: string; form?: string }
      const payload: Record<string, unknown> = { text: visibleText(message.content) }
      if (source.kind !== undefined) payload.source = source.kind
      if (source.form !== undefined) payload.form = source.form
      return { type: 'user.message', payload }
    }
    case 'assistant/message': {
      const usage = event.data.usage
      const content = assistantMessageContent(event.data.message)
      const payload: Record<string, unknown> = {
        turn: event.data.turn,
        step: event.data.step,
      }
      if (content.text) payload.text = content.text
      if (content.reasoning) payload.reasoning = content.reasoning
      if (content.toolCalls.length > 0) payload.toolCalls = content.toolCalls
      if (usage !== undefined) {
        payload.tokens = {
          input: usage.inputTokens,
          output: usage.outputTokens,
          ...usage.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens },
          ...usage.cacheReadTokens === undefined ? {} : { cacheRead: usage.cacheReadTokens },
        }
      }
      return { type: 'assistant.message', payload }
    }
    case 'tool/call':
      return {
        type: 'tool.call',
        payload: {
          turn: event.data.turn,
          step: event.data.step,
          callId: String(event.data.callId),
          name: event.data.name,
          arguments: event.data.arguments,
        },
      }
    case 'tool/result':
      return {
        type: 'tool.result',
        payload: {
          turn: event.data.turn,
          step: event.data.step,
          toolCallId: String(event.data.message.toolCallId),
          content: toolResultContent(event.data.message),
          isError: event.data.message.isError === true,
          ...event.data.error?.reason === undefined ? {} : { error: event.data.error.reason },
        },
      }
    case 'step/start':
      return { type: 'step.start', payload: { turn: event.data.turn, step: event.data.step } }
    case 'step/end':
      return { type: 'step.complete', payload: { turn: event.data.turn, step: event.data.step } }
    case 'turn/start':
      return { type: 'turn.start', payload: { turn: event.data.turn } }
    case 'turn/end':
      return { type: 'turn.complete', payload: { turn: event.data.turn, outcome: turnEndOutcome(event.data.reason) } }
    default:
      return { type: event.type, payload: (event.data ?? {}) as Record<string, unknown> }
  }
}

/** Map a harness turn-end reason to the Seagull `turn.complete` outcome enum. */
function turnEndOutcome(reason: { kind: string }): 'success' | 'failed' | 'cancelled' {
  switch (reason.kind) {
    case 'completed':
    case 'max-tokens':
      return 'success'
    case 'aborted':
    case 'interrupted':
    case 'forked':
      return 'cancelled'
    default:
      return 'failed'
  }
}
