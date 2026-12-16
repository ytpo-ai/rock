import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildProjectTokenMarker } from '../src/project-token.ts'

describe('buildProjectTokenMarker', () => {
  it('signs <projectId>|<botNo>|<ts> with HMAC-SHA256 and formats the marker', () => {
    const ts = 1700000000123
    const marker = buildProjectTokenMarker('proj-a', 'B0005', 'sk-proj-key', ts)
    const sig = createHmac('sha256', 'sk-proj-key').update('proj-a|B0005|1700000000123').digest('hex')
    expect(marker).toBe(`[SEAGULL-BOT-AUTH v1 project=proj-a bot=B0005 ts=${ts} sig=${sig}]`)
  })

  it('defaults the timestamp to Date.now() and produces a 64-hex signature', () => {
    const before = Date.now()
    const marker = buildProjectTokenMarker('proj-a', 'B0005', 'sk-proj-key')
    const after = Date.now()
    const match = /^\[SEAGULL-BOT-AUTH v1 project=proj-a bot=B0005 ts=(\d+) sig=([0-9a-f]{64})\]$/.exec(marker)
    expect(match).not.toBeNull()
    const ts = Number(match![1])
    expect(ts).toBeGreaterThanOrEqual(before)
    expect(ts).toBeLessThanOrEqual(after)
  })
})
