/**
 * Plugin entry tests: the per-event identity resolver reads the onboarding
 * record on every call instead of caching it at mount time.
 */

import { describe, expect, it } from 'vitest'
import { resolveIdentity } from '../src/index.ts'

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
