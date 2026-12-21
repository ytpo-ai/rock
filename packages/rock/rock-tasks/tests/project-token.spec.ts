import { describe, expect, it } from 'vitest'
import { botMayRunTask, botSelectionBlock } from '../src/project-token.ts'

describe('botMayRunTask', () => {
  it('matches bot project ownership to task project ownership', () => {
    expect(botMayRunTask('proj-a', 'proj-a')).toBe(true)
    expect(botMayRunTask('proj-a', 'proj-b')).toBe(false)
    expect(botMayRunTask(undefined, 'proj-a')).toBe(true)
    expect(botMayRunTask('', 'proj-a')).toBe(true)
    expect(botMayRunTask('proj-a', undefined)).toBe(false)
    expect(botMayRunTask('proj-a', '')).toBe(false)
    expect(botMayRunTask(undefined, undefined)).toBe(true)
    expect(botMayRunTask('', '')).toBe(true)
  })
})

describe('botSelectionBlock', () => {
  it('returns unbound for a bot without an execution tool, regardless of project', () => {
    expect(botSelectionBlock({ toolType: undefined, projectId: 'proj-a' }, 'proj-a')).toBe('unbound')
    expect(botSelectionBlock({ toolType: undefined }, undefined)).toBe('unbound')
  })

  it('returns other-project for a bound bot that does not own the task', () => {
    expect(botSelectionBlock({ toolType: 'codex', projectId: 'proj-b' }, 'proj-a')).toBe('other-project')
    expect(botSelectionBlock({ toolType: 'codex', projectId: 'proj-a' }, undefined)).toBe('other-project')
  })

  it('returns undefined for a selectable bot (global or matching project)', () => {
    expect(botSelectionBlock({ toolType: 'codex', projectId: 'proj-a' }, 'proj-a')).toBeUndefined()
    expect(botSelectionBlock({ toolType: 'codex', projectId: undefined }, 'proj-a')).toBeUndefined()
    expect(botSelectionBlock({ toolType: 'codex', projectId: '' }, 'proj-a')).toBeUndefined()
    expect(botSelectionBlock({ toolType: 'codex', projectId: undefined }, undefined)).toBeUndefined()
  })
})
