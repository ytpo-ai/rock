/**
 * Project activation file plumbing (REQ-0239): writes the per-project secret
 * file `.seagull/project.json` and persists the independent activation state
 * `.rock/project-activations.json` that `syncProjects` must never overwrite.
 *
 * @module @ytpo-ai/rock-project-manager/activation
 */
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { ProjectActivation } from './types.ts'

/** Directory under a project root that hosts `project.json` and `tasks/`. */
export const SEAGULL_DIR = '.seagull'
/** File name of the secret project file inside `.seagull/`. */
export const PROJECT_FILE = 'project.json'
/** File name of the activation store under the workspace `.rock/` data directory. */
export const ACTIVATIONS_FILE = 'project-activations.json'

/** Content of `.seagull/project.json` (schemaVersion 1). */
export interface ProjectFileContent {
  schemaVersion: 1
  projectId: string
  slug?: string
  name: string
  seagullBaseUrl: string
  botAuthKey: string
}

/** Build the secret project file content for one enabled project. */
export function projectFileContent(
  project: { id: string; name: string; slug?: string },
  seagullBaseUrl: string,
  botAuthKey: string,
): ProjectFileContent {
  return {
    schemaVersion: 1,
    projectId: project.id,
    name: project.name,
    ...(project.slug === undefined ? {} : { slug: project.slug }),
    seagullBaseUrl,
    botAuthKey,
  }
}

/** Short, collision-resistant fingerprint of a botAuthKey, used to detect rotation. */
export function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 12)
}

/**
 * Write the secret project file atomically (temp file + rename) with mode 0600,
 * then ensure the `.seagull/` directory is gitignored.
 */
export function writeProjectFile(dir: string, content: ProjectFileContent): void {
  const seagullDir = join(dir, SEAGULL_DIR)
  mkdirSync(seagullDir, { recursive: true })
  atomicWrite(join(seagullDir, PROJECT_FILE), `${JSON.stringify(content, null, 2)}\n`, 0o600)
  ensureGitignored(dir)
}

/** Remove a project's secret file when disabling; history under `.seagull/tasks` is left in place. */
export function removeProjectFile(dir: string): void {
  const path = join(dir, SEAGULL_DIR, PROJECT_FILE)
  try {
    unlinkSync(path)
  } catch (error) {
    // ENOENT means the file is already gone (idempotent disable); rethrow anything else.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Merge-copy one directory's `.seagull` folder into another directory (used
 * after a project's working directory is re-bound). Same-named destination
 * files are overwritten by the source; destination-only files are preserved.
 * @returns false when the source has no `.seagull` folder (nothing to copy).
 */
export function copySeagullInto(fromDir: string, toDir: string): boolean {
  const from = join(fromDir, SEAGULL_DIR)
  if (!existsSync(from) || !statSync(from).isDirectory()) return false
  copyTree(from, join(toDir, SEAGULL_DIR))
  return true
}

/** Recursively copy `from` into `to`, overwriting files and preserving destination-only entries. */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name)
    const dest = join(to, entry.name)
    if (entry.isDirectory()) copyTree(src, dest)
    else if (entry.isFile()) copyFileSync(src, dest)
  }
}

/** Read the persisted activation map, returning an empty map for an absent or malformed file. */
export function readActivations(dataDir: string): Record<string, ProjectActivation> {
  let raw: string
  try {
    raw = readFileSync(join(dataDir, ACTIVATIONS_FILE), 'utf8')
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null) return {}
  const activations = (parsed as { activations?: unknown }).activations
  if (typeof activations !== 'object' || activations === null || Array.isArray(activations)) return {}
  const result: Record<string, ProjectActivation> = {}
  for (const [projectId, value] of Object.entries(activations as Record<string, unknown>)) {
    if (!isActivation(value)) continue
    result[projectId] = value
  }
  return result
}

/**
 * Read the auth fields of a project's `.seagull/project.json`, returning null
 * when the file is absent or malformed. Callers use the key to verify or sign
 * project tokens; the key is never logged or returned to the panel.
 * @param dir - Project working directory that owns `.seagull/`.
 * @returns The project id and bot-auth key, or null when unreadable.
 */
export function readProjectAuthFile(dir: string): { projectId: string; botAuthKey: string } | null {
  let raw: string
  try {
    raw = readFileSync(join(dir, SEAGULL_DIR, PROJECT_FILE), 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  if (record.schemaVersion !== 1) return null
  if (typeof record.projectId !== 'string' || record.projectId.length === 0) return null
  if (typeof record.botAuthKey !== 'string' || record.botAuthKey.length === 0) return null
  return { projectId: record.projectId, botAuthKey: record.botAuthKey }
}

/** Persist the activation map atomically beside the other workspace runtime data. */
export function writeActivations(dataDir: string, activations: Record<string, ProjectActivation>): void {
  mkdirSync(dataDir, { recursive: true })
  atomicWrite(join(dataDir, ACTIVATIONS_FILE), `${JSON.stringify({ version: 1, activations }, null, 2)}\n`, 0o600)
}

/** Append `.seagull/` to a directory's `.gitignore` when it is not already listed. */
function ensureGitignored(dir: string): void {
  const gitignore = join(dir, '.gitignore')
  let existing = ''
  try {
    existing = readFileSync(gitignore, 'utf8')
  } catch (error) {
    // A missing `.gitignore` is the normal first-enable case; anything else is a real read error.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (existing.split(/\r?\n/).some(line => line.trim() === SEAGULL_DIR || line.trim() === `${SEAGULL_DIR}/`)) return
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
  appendFileSync(gitignore, `${prefix}${SEAGULL_DIR}/\n`, 'utf8')
}

/** Write one file atomically with the requested mode (temp file + rename). */
function atomicWrite(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf8', mode })
  renameSync(tmp, path)
}

/** Whether an unknown value is a well-formed activation record. */
function isActivation(value: unknown): value is ProjectActivation {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.projectId === 'string' && record.projectId.length > 0
    && typeof record.enabled === 'boolean'
    && typeof record.activatedAt === 'string'
    && typeof record.keyId === 'string'
}
