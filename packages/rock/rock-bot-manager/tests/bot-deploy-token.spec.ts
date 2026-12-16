import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import RockBotController from '../src/index.ts'

/** A fixed 64-hex signature so the marker format is stable under test. */
const FIXED_SIG = 'a'.repeat(64)

async function mountController(options: {
  claims: ReadonlyArray<{ agentBotId: string; name?: string; no?: string; projectId?: string }>
  projectAuth: Record<string, { enabled: boolean; botAuthKey?: string }>
}): Promise<{ controller: RockBotController; followups: unknown[]; ensureProjectFile: ReturnType<typeof vi.fn> }> {
  const root = await mkdtemp(join(tmpdir(), 'rock-bot-manager-token-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const followups: unknown[] = []
  const ensureProjectFile = vi.fn()

  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('rockWorkspace', {
    onReady: () => () => {},
    rootPath: () => root,
  })
  ctx.provide('seagullIdentity', {
    getClaims: () => options.claims,
    getAssistants: () => [],
    toolBindingOf: () => 'dsh',
    sync: async () => {},
  })
  ctx.provide('rockProjects', {
    resolveProjectAuth: (projectId: string) => options.projectAuth[projectId],
    buildProjectToken: (projectId: string, botNo: string) =>
      `[SEAGULL-BOT-AUTH v1 project=${projectId} bot=${botNo} ts=1700000000123 sig=${FIXED_SIG}]`,
    ensureProjectFile,
  })
  ctx.provide('agentPresets', {
    resolve: async (id: string) => ({ id }),
    acquireScope: async () => ({ key: 'scope', [Symbol.asyncDispose]: async () => {} }),
    mount: async () => {},
  })
  ctx.provide('agents', {
    create: async () => ({ agent: { followup: (message: unknown) => { followups.push(message) } } }),
  })

  await ctx.plugin(RockBotController, {
    storePath: join(root, 'bots.json'),
    bindingsPath: join(root, 'bindings.json'),
    deploymentsPath: join(root, 'deployments.json'),
  })
  return { controller: ctx.rockBots, followups, ensureProjectFile }
}

describe('RockBotController project token gate', () => {
  it('ensures the project file instead of rejecting when deploying a project bot', async () => {
    const { controller, ensureProjectFile } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a' }],
      projectAuth: { 'proj-a': { enabled: false } },
    })
    // Deployment no longer gates on enablement; it fails later for the missing
    // relay facts, but ensureProjectFile must have been called first.
    await expect(controller.deployBot('bot-project')).rejects.toMatchObject({ code: 'rockBots/invalid' })
    expect(ensureProjectFile).toHaveBeenCalledWith('proj-a')
  })

  it('injects the project token into the debug smoke-test prompt for a project bot', async () => {
    const { controller, followups } = await mountController({
      claims: [{ agentBotId: 'bot-project', no: 'B0005', projectId: 'proj-a' }],
      projectAuth: { 'proj-a': { enabled: true, botAuthKey: 'sk-proj-key' } },
    })
    void controller.testBot('bot-project')
    await vi.waitFor(() => { expect(followups).toHaveLength(1) })
    const prompt = (followups[0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(prompt).toContain('[SEAGULL-BOT-AUTH v1 project=proj-a bot=B0005 ts=1700000000123')
  })

  it('does not inject a token for a global bot', async () => {
    const { controller, followups } = await mountController({
      claims: [{ agentBotId: 'bot-global', no: 'B0006' }],
      projectAuth: {},
    })
    void controller.testBot('bot-global')
    await vi.waitFor(() => { expect(followups).toHaveLength(1) })
    const prompt = (followups[0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(prompt).not.toContain('SEAGULL-BOT-AUTH')
  })
})
