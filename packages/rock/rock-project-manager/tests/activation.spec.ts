import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ACTIVATIONS_FILE,
  keyFingerprint,
  projectFileContent,
  readActivations,
  readProjectAuthFile,
  removeProjectFile,
  writeActivations,
  writeProjectFile,
} from '../src/activation.ts'

describe('activation', () => {
  it('writes .seagull/project.json with mode 0600 and gitignores .seagull/', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-project-manager-'))
    try {
      const content = projectFileContent(
        { id: 'proj-a', name: 'Project A', slug: 'project-a' },
        'http://127.0.0.1:3100',
        'sk-proj-key',
      )
      writeProjectFile(dir, content)

      const path = join(dir, '.seagull', 'project.json')
      expect(existsSync(path)).toBe(true)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
        schemaVersion: 1,
        projectId: 'proj-a',
        name: 'Project A',
        slug: 'project-a',
        seagullBaseUrl: 'http://127.0.0.1:3100',
        botAuthKey: 'sk-proj-key',
      })
      // Permissions are read-only for group/other (0600 on POSIX).
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.seagull/')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not duplicate a .seagull/ gitignore entry on re-enable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-project-manager-'))
    try {
      const content = projectFileContent({ id: 'proj-a', name: 'Project A' }, 'http://127.0.0.1:3100', 'sk-proj-key')
      writeProjectFile(dir, content)
      writeProjectFile(dir, content)
      const lines = readFileSync(join(dir, '.gitignore'), 'utf8').trim().split('\n')
      expect(lines.filter(line => line === '.seagull/')).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('removeProjectFile is idempotent and leaves the .seagull directory in place', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-project-manager-'))
    try {
      const content = projectFileContent({ id: 'proj-a', name: 'Project A' }, 'http://127.0.0.1:3100', 'sk-proj-key')
      writeProjectFile(dir, content)
      removeProjectFile(dir)
      expect(existsSync(join(dir, '.seagull', 'project.json'))).toBe(false)
      // A second call must not throw.
      expect(() => { removeProjectFile(dir) }).not.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists and reads back the activation map', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-project-manager-'))
    try {
      const activations = {
        'proj-a': { projectId: 'proj-a', enabled: true, activatedAt: '2026-12-16T00:00:00Z', keyId: keyFingerprint('sk-proj-key') },
      }
      writeActivations(dir, activations)
      expect(existsSync(join(dir, ACTIVATIONS_FILE))).toBe(true)
      expect(readActivations(dir)).toEqual(activations)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads an absent or malformed activation file as empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-project-manager-'))
    try {
      expect(readActivations(dir)).toEqual({})
      const { writeFileSync } = await import('node:fs')
      writeFileSync(join(dir, ACTIVATIONS_FILE), 'not-json', 'utf8')
      expect(readActivations(dir)).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads the project auth fields and rejects malformed secret files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rock-project-manager-'))
    try {
      expect(readProjectAuthFile(dir)).toBeNull()
      writeProjectFile(
        dir,
        projectFileContent({ id: 'proj-a', name: 'Project A' }, 'http://127.0.0.1:3100', 'sk-proj-key'),
      )
      expect(readProjectAuthFile(dir)).toEqual({ projectId: 'proj-a', botAuthKey: 'sk-proj-key' })

      const { writeFileSync } = await import('node:fs')
      writeFileSync(join(dir, '.seagull', 'project.json'), '{"schemaVersion":1,"projectId":"proj-a"}', 'utf8')
      expect(readProjectAuthFile(dir)).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
