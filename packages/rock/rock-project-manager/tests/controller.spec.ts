import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import RockProjectController from '../src/index.ts'

async function mountController(options: {
  projects: Array<{ id: string; name: string; slug?: string; botAuthKey?: string }>
}): Promise<{ controller: RockProjectController; projectDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rock-project-manager-ctrl-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const projectDir = join(root, 'projects', 'proj-a')

  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('rockWorkspace', {
    listProjects: () => options.projects.map(project => ({
      id: project.id,
      name: project.name,
      ...(project.slug === undefined ? {} : { slug: project.slug }),
    })),
    syncProjects: (projects: unknown) => projects,
    setProjectDir: () => '',
    defaultProjectDir: (id: string) => join(root, 'projects', id),
    projectDir: (id: string) => join(root, 'projects', id),
    projectDirOverride: () => undefined,
    rockDataDir: () => join(root, '.rock'),
  })

  vi.stubGlobal('fetch', vi.fn(async () =>
    new Response(JSON.stringify({ data: { projects: options.projects } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ))

  await ctx.plugin(RockProjectController, {
    projectsUrl: 'http://test.local/v1/connectors/gateway/projects',
    employeeId: 'emp-a',
    syncIntervalMs: 60_000,
  })

  return { controller: ctx.rockProjects, projectDir }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('RockProjectController.ensureProjectFile', () => {
  it('writes .seagull/project.json from the synced key when missing', async () => {
    const { controller, projectDir } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A', slug: 'a', botAuthKey: 'sk-proj-key' }],
    })
    await controller.listProjects()
    controller.ensureProjectFile('proj-a')

    const path = join(projectDir, '.seagull', 'project.json')
    expect(existsSync(path)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      projectId: 'proj-a',
      name: 'Project A',
      slug: 'a',
      botAuthKey: 'sk-proj-key',
    })
  })

  it('is idempotent: leaves an existing valid file untouched', async () => {
    const { controller, projectDir } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key' }],
    })
    await controller.listProjects()
    controller.ensureProjectFile('proj-a')

    const path = join(projectDir, '.seagull', 'project.json')
    const before = readFileSync(path, 'utf8')
    controller.ensureProjectFile('proj-a')
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('re-writes when the existing file belongs to a different project', async () => {
    const { controller, projectDir } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key' }],
    })
    await controller.listProjects()

    const seagullDir = join(projectDir, '.seagull')
    mkdirSync(seagullDir, { recursive: true })
    writeFileSync(join(seagullDir, 'project.json'), JSON.stringify({ schemaVersion: 1, projectId: 'proj-other', botAuthKey: 'stale' }), { flag: 'w' })

    controller.ensureProjectFile('proj-a')
    expect(JSON.parse(readFileSync(join(seagullDir, 'project.json'), 'utf8'))).toMatchObject({
      projectId: 'proj-a',
      botAuthKey: 'sk-proj-key',
    })
  })

  it('does nothing when the synced key is absent', async () => {
    const { controller, projectDir } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A' }],
    })
    await controller.listProjects()
    controller.ensureProjectFile('proj-a')
    expect(existsSync(join(projectDir, '.seagull', 'project.json'))).toBe(false)
  })
})

describe('RockProjectController.copySeagullDir', () => {
  it('merges the source .seagull folder into the destination', async () => {
    const { controller } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key' }],
    })
    await controller.listProjects()
    const from = await mkdtemp(join(tmpdir(), 'rock-pm-from-'))
    const to = await mkdtemp(join(tmpdir(), 'rock-pm-to-'))
    onTestFinished(() => rm(from, { recursive: true, force: true }))
    onTestFinished(() => rm(to, { recursive: true, force: true }))

    mkdirSync(join(from, '.seagull', 'tasks'), { recursive: true })
    writeFileSync(join(from, '.seagull', 'project.json'), JSON.stringify({ schemaVersion: 1, projectId: 'proj-a', botAuthKey: 'sk-proj-key' }))
    writeFileSync(join(from, '.seagull', 'tasks', 't1.jsonl'), 'line\n')

    expect(controller.copySeagullDir('proj-a', from, to)).toEqual({ copied: true })
    expect(existsSync(join(to, '.seagull', 'project.json'))).toBe(true)
    expect(existsSync(join(to, '.seagull', 'tasks', 't1.jsonl'))).toBe(true)
  })

  it('is a no-op when the source has no .seagull folder', async () => {
    const { controller } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key' }],
    })
    await controller.listProjects()
    const from = await mkdtemp(join(tmpdir(), 'rock-pm-empty-'))
    const to = await mkdtemp(join(tmpdir(), 'rock-pm-emptyto-'))
    onTestFinished(() => rm(from, { recursive: true, force: true }))
    onTestFinished(() => rm(to, { recursive: true, force: true }))

    expect(controller.copySeagullDir('proj-a', from, to)).toEqual({ copied: false })
  })
})

describe('RockProjectController.convergeProjectAuthFiles', () => {
  it('rewrites a stale project file to the newly synced key on sync', async () => {
    const projects = [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key-v1' }]
    const { controller, projectDir } = await mountController({ projects })
    await controller.listProjects()
    controller.ensureProjectFile('proj-a')

    const path = join(projectDir, '.seagull', 'project.json')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ botAuthKey: 'sk-proj-key-v1' })

    projects[0]!.botAuthKey = 'sk-proj-key-v2'
    await controller.listProjects()

    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ botAuthKey: 'sk-proj-key-v2' })
  })

  it('does not re-enable a project with no secret file on sync', async () => {
    const projects = [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key-v1' }]
    const { controller, projectDir } = await mountController({ projects })
    await controller.listProjects()

    projects[0]!.botAuthKey = 'sk-proj-key-v2'
    await controller.listProjects()

    expect(existsSync(join(projectDir, '.seagull', 'project.json'))).toBe(false)
  })
})

describe('RockProjectController.enabled reflects the secret file', () => {
  it('flips to enabled once the file is written', async () => {
    const { controller } = await mountController({
      projects: [{ id: 'proj-a', name: 'Project A', botAuthKey: 'sk-proj-key' }],
    })

    let rows = await controller.listProjects()
    expect(rows[0]?.enabled).toBe(false)

    controller.ensureProjectFile('proj-a')
    rows = await controller.listProjects()
    expect(rows[0]?.enabled).toBe(true)
  })
})
