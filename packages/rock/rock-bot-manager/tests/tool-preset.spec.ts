import { describe, expect, it } from 'vitest'
import { presetForToolType } from '../src/tool-preset.ts'

describe('presetForToolType', () => {
  it('routes codex, dsh, and opencode to their thin-relay presets', () => {
    expect(presetForToolType('codex')).toBe('rock-codex')
    expect(presetForToolType('dsh')).toBe('rock-dsh-remote')
    expect(presetForToolType('opencode')).toBe('rock-opencode')
  })

  it('rejects unknown bindings instead of falling back to codex', () => {
    expect(() => presetForToolType('pi')).toThrow()
    expect(() => presetForToolType('acp')).toThrow()
    expect(() => presetForToolType('')).toThrow()
  })
})
