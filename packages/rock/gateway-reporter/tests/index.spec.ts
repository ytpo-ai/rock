/**
 * Plugin entry tests: the per-event identity resolver reads the onboarding
 * record on every call instead of caching it at mount time.
 */

import { describe, expect, it } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { resolveAgentBotId, resolveGatewayUrl, resolveIdentity, toReportEvent } from '../src/index.ts'

describe('resolveIdentity', () => {
  it('uses the onboarding record when present', () => {
    const onboarding = { getRecord: () => ({ clientId: 'real-a', employeeId: 'real-emp' }) }
    expect(resolveIdentity({ connectorClientId: 'static-a', employeeId: 'static-emp' }, onboarding))
      .toEqual({ connectorClientId: 'real-a', employeeId: 'real-emp' })
  })

  it('falls back to the static config when onboarding is absent', () => {
    expect(resolveIdentity({ connectorClientId: 'static-a', employeeId: 'static-emp' }, undefined))
      .toEqual({ connectorClientId: 'static-a', employeeId: 'static-emp' })
    expect(resolveIdentity({ connectorClientId: 'static-a' }, { getRecord: () => null }))
      .toEqual({ connectorClientId: 'static-a' })
  })

  it('re-reads the onboarding record on every call', () => {
    let record: { clientId: string; employeeId: string } | null = null
    const onboarding = { getRecord: () => record }
    const config = { connectorClientId: 'static-a', employeeId: 'static-emp' }

    expect(resolveIdentity(config, onboarding)).toEqual({ connectorClientId: 'static-a', employeeId: 'static-emp' })
    record = { clientId: 'real-a', employeeId: 'real-emp' }
    expect(resolveIdentity(config, onboarding)).toEqual({ connectorClientId: 'real-a', employeeId: 'real-emp' })
  })
})

describe('resolveGatewayUrl', () => {
  it('uses the onboarding base URL when present', () => {
    const onboarding = { getRecord: () => ({ baseUrl: 'https://seagull.example' }) }
    expect(resolveGatewayUrl({ gatewayUrl: 'http://static.test/report' }, onboarding))
      .toBe('https://seagull.example/v1/connectors/report')
  })

  it('falls back to the static config when onboarding is absent or has no base URL', () => {
    expect(resolveGatewayUrl({ gatewayUrl: 'http://static.test/report' }, undefined))
      .toBe('http://static.test/report')
    expect(resolveGatewayUrl({ gatewayUrl: 'http://static.test/report' }, { getRecord: () => null }))
      .toBe('http://static.test/report')
    expect(resolveGatewayUrl({ gatewayUrl: 'http://static.test/report' }, { getRecord: () => ({ baseUrl: '' }) }))
      .toBe('http://static.test/report')
  })
})

describe('resolveAgentBotId', () => {
  it('returns the live agent\'s options.agentId for the session', () => {
    const agents = { get: (id: string) => id === 'sess-1' ? { options: { agentId: 'bot-42' } } : undefined }
    expect(resolveAgentBotId(agents, 'sess-1')).toBe('bot-42')
  })

  it('returns undefined when the agent is missing or has no agentId', () => {
    expect(resolveAgentBotId({ get: () => undefined }, 'sess-1')).toBeUndefined()
    expect(resolveAgentBotId({ get: () => ({ options: {} }) }, 'sess-1')).toBeUndefined()
    expect(resolveAgentBotId({ get: () => ({ options: { agentId: '' } }) }, 'sess-1')).toBeUndefined()
    expect(resolveAgentBotId(undefined, 'sess-1')).toBeUndefined()
  })
})

describe('toReportEvent', () => {
  const session = { id: 'sess-1' } as unknown as Session
  const event = { seq: 7, time: 1700000000000, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model' } }, stream: [] } } as unknown as SessionEvent
  const identity = { connectorClientId: 'rock-a', employeeId: 'emp-a' }

  it('stamps the resolved agentBotId onto the envelope for path① (cloud-llm-adapter)', () => {
    const report = toReportEvent(session, event, identity, 'bot-42')
    expect(report.agentBotId).toBe('bot-42')
    expect(report.sessionId).toBe('sess-1')
    expect(report.eventId).toBe('sess-1:7')
    expect(report.type).toBe('assistant.message')
    expect(report.relayed).toBe(true)
  })

  it('omits agentBotId when none was resolved', () => {
    const report = toReportEvent(session, event, identity, undefined)
    expect(report.agentBotId).toBeUndefined()
  })
})
