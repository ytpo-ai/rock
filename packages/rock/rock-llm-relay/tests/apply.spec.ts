import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as relay from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rock-llm-relay-apply-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('rock-llm-relay apply', () => {
  it('declares rockWorkspace as a dependency so it activates after the provider', () => {
    expect(relay.inject).toContain('rockWorkspace')
  })

  it('activates with rockWorkspace injected and resolves the runtime-data file at apply', async () => {
    const dir = await tempDir()
    const ctx = new Context()
    ctx.provide('rockWorkspace', { rockDataDir: () => join(dir, '.rock') })
    const fiber = ctx.plugin(relay, {
      host: '127.0.0.1',
      port: 4090,
      cloudBaseUrl: 'http://cloud.test',
      connectorClientId: 'rock-a',
      keyPath: join(dir, 'relay-key.json'),
      // `logPath` is omitted so `apply` resolves it through `ctx.get('rockWorkspace')`.
    })
    cleanups.push(async () => { await fiber.dispose() })
    await fiber
    expect(ctx.get('rockLlmRelay')).toBeDefined()
  })
})
