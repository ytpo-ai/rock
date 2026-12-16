import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { botMayRunTask, buildProjectTokenMarker } from '../src/project-token.ts'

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

describe('buildProjectTokenMarker', () => {
  it('formats the marker and signs <projectId>|<botNo>|<ts> with HMAC-SHA256', () => {
    const ts = 1700000000123
    const marker = buildProjectTokenMarker('proj-a', 'B0005', 'sk-proj-key', ts)
    const sig = createHmac('sha256', 'sk-proj-key').update('proj-a|B0005|1700000000123').digest('hex')
    expect(marker).toBe(`[SEAGULL-BOT-AUTH v1 project=proj-a bot=B0005 ts=${ts} sig=${sig}]`)
  })
})
