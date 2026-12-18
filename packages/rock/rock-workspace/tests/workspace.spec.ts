import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { botTokenAssetName, botTokenFileName, defaultExecToolsBinDir, WorkspaceService } from '../src/service.ts'

/** Build a service backed by a fresh temp directory. */
async function makeService() {
  const dir = await mkdtemp(join(tmpdir(), 'rock-workspace-'))
  const service = new WorkspaceService({
    workspacePath: join(dir, '.rock', 'workspace.json'),
    defaultRoot: join(dir, 'default-root'),
    legacyDataDir: join(dir, 'legacy-rock'),
    execToolsDir: join(dir, 'exec_tools'),
    execToolsBinDir: join(dir, 'cache', 'bin'),
  })
  return { dir, service }
}

describe('WorkspaceService', () => {
  it('starts uninitialized and ensureInitialized creates the default skeleton', async () => {
    const { dir, service } = await makeService()
    try {
      expect(service.getState()).toBeNull()

      const state = service.ensureInitialized()
      expect(state.rootPath).toBe(resolve(join(dir, 'default-root')))
      expect(existsSync(join(state.rootPath, '.seagull', 'tasks'))).toBe(true)
      expect(existsSync(join(state.rootPath, 'projects'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists state and replays it across restarts', async () => {
    const { dir, service } = await makeService()
    try {
      service.initialize(join(dir, 'my-root'))

      const revived = new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: join(dir, 'default-root'),
        legacyDataDir: join(dir, 'legacy-rock'),
        execToolsDir: join(dir, 'exec_tools'),
        execToolsBinDir: join(dir, 'cache', 'bin'),
      })
      expect(revived.rootPath()).toBe(resolve(join(dir, 'my-root')))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves the runtime data directory under the workspace root', async () => {
    const { dir, service } = await makeService()
    try {
      const root = service.ensureInitialized().rootPath
      expect(service.rockDataDir()).toBe(join(root, '.rock'))
      expect(existsSync(join(root, '.rock'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy tasks/ and .tasks/ directories into .seagull/tasks/ on load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-workspace-'))
    try {
      const root = resolve(join(dir, 'my-root'))

      // Simulate a workspace persisted by the previous `tasks/` and `.tasks/` naming.
      mkdirSync(join(dir, '.rock'), { recursive: true })
      writeFileSync(
        join(dir, '.rock', 'workspace.json'),
        `${JSON.stringify({ rootPath: root, initializedAt: new Date().toISOString() })}\n`,
        'utf8',
      )
      mkdirSync(join(root, 'tasks'), { recursive: true })
      writeFileSync(join(root, 'tasks', 'global.jsonl'), '{"type":"task"}\n', 'utf8')
      mkdirSync(join(root, '.tasks'), { recursive: true })
      writeFileSync(join(root, '.tasks', 'hidden-global.jsonl'), '{"type":"task"}\n', 'utf8')
      mkdirSync(join(root, 'projects', 'proj-a', 'tasks'), { recursive: true })
      writeFileSync(join(root, 'projects', 'proj-a', 'tasks', 'project.jsonl'), '{"type":"task"}\n', 'utf8')

      const revived = new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: join(dir, 'default-root'),
        legacyDataDir: join(dir, 'legacy-rock'),
        execToolsDir: join(dir, 'exec_tools'),
        execToolsBinDir: join(dir, 'cache', 'bin'),
      })

      expect(existsSync(join(root, '.seagull', 'tasks', 'global.jsonl'))).toBe(true)
      expect(existsSync(join(root, '.seagull', 'tasks', 'hidden-global.jsonl'))).toBe(true)
      expect(existsSync(join(root, 'tasks'))).toBe(false)
      expect(existsSync(join(root, '.tasks'))).toBe(false)
      expect(existsSync(join(root, 'projects', 'proj-a', '.seagull', 'tasks', 'project.jsonl'))).toBe(true)
      expect(existsSync(join(root, 'projects', 'proj-a', 'tasks'))).toBe(false)
      expect(revived.resolveTaskPath('global')).toBe(join(root, '.seagull', 'tasks', 'global.jsonl'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates pre-onboarding runtime-data files into the workspace on initialize', async () => {
    const { dir, service } = await makeService()
    try {
      const legacy = join(dir, 'legacy-rock')
      const root = join(dir, 'my-root')
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, 'tool-inventory.json'), '{"statuses":[]}\n', 'utf8')
      writeFileSync(join(legacy, 'events.jsonl'), '{"type":"e1"}\n', 'utf8')
      writeFileSync(join(legacy, 'workspace.json'), '{"rootPath":"old"}\n', 'utf8')

      service.initialize(root)

      expect(existsSync(join(root, '.rock', 'tool-inventory.json'))).toBe(true)
      expect(existsSync(join(root, '.rock', 'events.jsonl'))).toBe(true)
      expect(existsSync(join(legacy, 'tool-inventory.json'))).toBe(false)
      expect(existsSync(join(legacy, 'events.jsonl'))).toBe(false)
      // The pre-onboarding workspace pointer stays in place.
      expect(existsSync(join(legacy, 'workspace.json'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates leftover legacy runtime-data files on load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-workspace-'))
    try {
      const root = resolve(join(dir, 'my-root'))
      const legacy = join(dir, 'legacy-rock')
      mkdirSync(join(dir, '.rock'), { recursive: true })
      writeFileSync(
        join(dir, '.rock', 'workspace.json'),
        `${JSON.stringify({ rootPath: root, initializedAt: new Date().toISOString() })}\n`,
        'utf8',
      )
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, 'llm-adapter-logs.jsonl'), '{"ts":1}\n', 'utf8')

      new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: join(dir, 'default-root'),
        legacyDataDir: legacy,
        execToolsDir: join(dir, 'exec_tools'),
        execToolsBinDir: join(dir, 'cache', 'bin'),
      })

      expect(existsSync(join(root, '.rock', 'llm-adapter-logs.jsonl'))).toBe(true)
      expect(existsSync(join(legacy, 'llm-adapter-logs.jsonl'))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('replaces an existing target file with the legacy runtime-data file', async () => {
    const { dir, service } = await makeService()
    try {
      const legacy = join(dir, 'legacy-rock')
      const root = join(dir, 'my-root')
      mkdirSync(legacy, { recursive: true })
      mkdirSync(join(root, '.rock'), { recursive: true })
      writeFileSync(join(legacy, 'tool-connections.json'), '{"legacy":true}\n', 'utf8')
      writeFileSync(join(root, '.rock', 'tool-connections.json'), '{"stale":true}\n', 'utf8')

      service.initialize(root)

      expect(readFileSync(join(root, '.rock', 'tool-connections.json'), 'utf8')).toContain('legacy')
      expect(existsSync(join(legacy, 'tool-connections.json'))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves task paths by project presence', async () => {
    const { dir, service } = await makeService()
    try {
      const root = service.ensureInitialized().rootPath
      expect(service.resolveTaskPath('task-1')).toBe(join(root, '.seagull', 'tasks', 'task-1.jsonl'))
      expect(service.resolveTaskPath('task-2', 'proj-a')).toBe(
        join(root, 'projects', 'proj-a', '.seagull', 'tasks', 'task-2.jsonl'),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses the synced slug as the project directory name and resolves the project dir', async () => {
    const { dir, service } = await makeService()
    try {
      const root = service.ensureInitialized().rootPath
      service.syncProjects([{ id: 'proj-a', name: 'Project A', slug: 'project-a' }])

      expect(service.resolveTaskPath('task-2', 'proj-a')).toBe(
        join(root, 'projects', 'project-a', '.seagull', 'tasks', 'task-2.jsonl'),
      )
      expect(service.resolveProjectDir('proj-a')).toBe(join(root, 'projects', 'project-a'))
      expect(existsSync(join(root, 'projects', 'project-a'))).toBe(true)
      expect(existsSync(join(root, 'projects', 'project-a', '.seagull', 'tasks'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects path-traversal segments in task and project ids', async () => {
    const { dir, service } = await makeService()
    try {
      service.ensureInitialized()
      expect(() => service.resolveTaskPath('../evil')).toThrow()
      expect(() => service.resolveTaskPath('task-1', 'a/b')).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('mirrors the project list into project task directories', async () => {
    const { dir, service } = await makeService()
    try {
      const root = service.ensureInitialized().rootPath
      const projects = [{ id: 'proj-a', name: 'Project A' }]
      service.syncProjects(projects)

      expect(existsSync(join(root, 'projects', 'proj-a', '.seagull', 'tasks'))).toBe(true)
      expect(service.listProjects()).toEqual(projects)

      // The mirrored list persists under the workspace runtime data directory.
      const projectsPath = join(root, '.rock', 'projects.json')
      expect(JSON.parse(readFileSync(projectsPath, 'utf8'))).toEqual(projects)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('throws when resolving a path before initialization', async () => {
    const { dir, service } = await makeService()
    try {
      expect(() => service.resolveTaskPath('task-1')).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('exposes the expanded default root without initializing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-workspace-'))
    try {
      const service = new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: '~/Documents/SeagullWorkspace',
        legacyDataDir: join(dir, 'legacy-rock'),
        execToolsDir: join(dir, 'exec_tools'),
        execToolsBinDir: join(dir, 'cache', 'bin'),
      })
      expect(service.defaultRoot()).toBe(resolve(join(homedir(), 'Documents', 'SeagullWorkspace')))
      expect(service.getState()).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('applies a per-project directory override to resolution', async () => {
    const { dir, service } = await makeService()
    try {
      const root = service.ensureInitialized().rootPath
      service.syncProjects([{ id: 'proj-a', name: 'Project A', slug: 'project-a' }])
      const override = join(dir, 'custom-a')

      service.setProjectDir('proj-a', override)

      expect(service.projectDirOverride('proj-a')).toBe(resolve(override))
      expect(service.resolveProjectDir('proj-a')).toBe(resolve(override))
      expect(service.resolveTaskPath('task-2', 'proj-a')).toBe(
        join(resolve(override), '.seagull', 'tasks', 'task-2.jsonl'),
      )
      expect(existsSync(join(resolve(override), '.seagull', 'tasks'))).toBe(true)
      // Default directory remains computed, not used for this project.
      expect(service.defaultProjectDir('proj-a')).toBe(join(root, 'projects', 'project-a'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('clears a directory override back to the default', async () => {
    const { dir, service } = await makeService()
    try {
      const root = service.ensureInitialized().rootPath
      service.syncProjects([{ id: 'proj-a', name: 'Project A', slug: 'project-a' }])
      service.setProjectDir('proj-a', join(dir, 'custom-a'))
      service.setProjectDir('proj-a', null)

      expect(service.projectDirOverride('proj-a')).toBeUndefined()
      expect(service.resolveProjectDir('proj-a')).toBe(join(root, 'projects', 'project-a'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists directory overrides across restarts and sync keeps them', async () => {
    const { dir, service } = await makeService()
    try {
      service.ensureInitialized()
      service.syncProjects([{ id: 'proj-a', name: 'Project A', slug: 'project-a' }])
      service.setProjectDir('proj-a', join(dir, 'custom-a'))

      const revived = new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: join(dir, 'default-root'),
        legacyDataDir: join(dir, 'legacy-rock'),
        execToolsDir: join(dir, 'exec_tools'),
        execToolsBinDir: join(dir, 'cache', 'bin'),
      })
      expect(revived.projectDirOverride('proj-a')).toBe(resolve(join(dir, 'custom-a')))

      // Re-syncing the cloud list must not clear the override.
      revived.syncProjects([{ id: 'proj-a', name: 'Project A', slug: 'project-a' }])
      expect(revived.projectDirOverride('proj-a')).toBe(resolve(join(dir, 'custom-a')))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('maps the local platform/arch to the precompiled token asset', () => {
    expect(botTokenAssetName('linux', 'x64')).toBe('seagull-bot-token-linux-amd64')
    expect(botTokenAssetName('darwin', 'arm64')).toBe('seagull-bot-token-darwin-arm64')
    expect(botTokenAssetName('win32', 'x64')).toBe('seagull-bot-token-windows-amd64.exe')
    expect(botTokenAssetName('linux', 'ia32')).toBeNull()
    expect(botTokenAssetName('freebsd', 'x64')).toBeNull()
  })

  it('names the installed binary per platform and derives the default cache dir', () => {
    expect(botTokenFileName('darwin')).toBe('seagull-bot-token')
    expect(botTokenFileName('win32')).toBe('seagull-bot-token.exe')
    expect(defaultExecToolsBinDir()).toBe(join(homedir(), '.cache', 'seagull', 'bin'))
  })

  it('provisions the matching token binary into the install dir on initialize', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-workspace-'))
    try {
      const asset = botTokenAssetName(process.platform, process.arch)
      if (asset === null) return
      const execToolsDir = join(dir, 'exec_tools')
      const binDir = join(execToolsDir, 'seagull-bot-token', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, asset), '#!/bin/sh\necho token\n', 'utf8')
      const installDir = join(dir, 'cache', 'bin')

      const service = new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: join(dir, 'default-root'),
        legacyDataDir: join(dir, 'legacy-rock'),
        execToolsDir,
        execToolsBinDir: installDir,
      })
      service.initialize(join(dir, 'root'))

      const target = join(installDir, botTokenFileName(process.platform))
      expect(existsSync(target)).toBe(true)
      expect(readFileSync(target, 'utf8')).toContain('token')
      if (process.platform !== 'win32') {
        expect(statSync(target).mode & 0o777).toBe(0o755)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips provisioning when no asset ships for the platform', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-workspace-'))
    try {
      const installDir = join(dir, 'cache', 'bin')
      const service = new WorkspaceService({
        workspacePath: join(dir, '.rock', 'workspace.json'),
        defaultRoot: join(dir, 'default-root'),
        legacyDataDir: join(dir, 'legacy-rock'),
        execToolsDir: join(dir, 'empty-exec-tools'),
        execToolsBinDir: installDir,
      })
      service.initialize(join(dir, 'root'))

      expect(existsSync(join(installDir, botTokenFileName(process.platform)))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
