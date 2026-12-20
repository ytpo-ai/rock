import { describe, expect, it } from 'vitest'
import { botMayRunTask } from '../src/project-token.ts'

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
