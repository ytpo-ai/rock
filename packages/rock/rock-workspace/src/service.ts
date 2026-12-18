/**
 * Durable Rock workspace store: owns the local employee workspace root and the
 * task archive skeleton (`.seagull/tasks/` + `projects/<projectId>/.seagull/tasks/`). The
 * workspace pointer persists in the Harness home (`~/.rock`), while the runtime
 * data directory (`.rock/`) and the mirrored project list live under the
 * workspace root.
 *
 * @module @ytpo-ai/rock-workspace/service
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { arch, homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProjectDirOverrides, WorkspaceProject, WorkspaceState } from './types.ts'

/** Directory name of the per-task archive tree (`.seagull/tasks`), after REQ-0239 migration. */
const TASKS_DIR = join('.seagull', 'tasks')

/** Pre-anchor workspace pointer location (repo-relative), migrated into the Harness home on first load. */
const LEGACY_WORKSPACE_PATH = '../.rock/workspace.json'
/** Pre-onboarding runtime-data directory (repo-relative), used before the workspace is initialized. */
const LEGACY_DATA_DIR = '../.rock'
/** Directory name of the runtime data store under the workspace root. */
const ROCK_DATA_DIR = '.rock'
/** File name of the pre-onboarding workspace pointer kept in place during data migration. */
const LEGACY_WORKSPACE_FILE = 'workspace.json'

/** Base directory of the precompiled `seagull-bot-token/bin/` assets (repo group `packages/rock/exec_tools`). */
export const DEFAULT_EXEC_TOOLS_DIR = fileURLToPath(new URL('../../exec_tools/', import.meta.url))

/** Constructor options owned by the plugin's `apply`. */
export interface WorkspaceServiceOptions {
  /** Local JSON file persisting the workspace pointer (in the Harness home). */
  workspacePath: string
  /** Default workspace root used on first run (may contain a leading `~`). */
  defaultRoot: string
  /** Pre-onboarding runtime-data directory migrated from; defaults to the repo-relative `../.rock`. */
  legacyDataDir?: string
  /** Base directory containing the precompiled `seagull-bot-token/bin/` assets. */
  execToolsDir?: string
  /** Target install directory for the token binary; defaults to the executor-visible cache dir. */
  execToolsBinDir?: string
}

/** Durable workspace state plus the archive path and project-mirror helpers. */
export class WorkspaceService {
  private state: WorkspaceState | null
  private projects: WorkspaceProject[]
  private dirs: Map<string, string>
  private readonly legacyDataDir: string
  private readonly execToolsDir: string
  private readonly execToolsBinDir: string
  private readonly readyListeners: Array<() => void> = []

  constructor(private readonly options: WorkspaceServiceOptions) {
    this.legacyDataDir = options.legacyDataDir ?? resolve(LEGACY_DATA_DIR)
    this.execToolsDir = options.execToolsDir ?? DEFAULT_EXEC_TOOLS_DIR
    this.execToolsBinDir = options.execToolsBinDir ?? defaultExecToolsBinDir()
    this.state = readState(options.workspacePath)
    if (this.state === null) {
      // Migrate the legacy repo-relative pointer (pre-anchor) into the home pointer.
      const legacy = readState(LEGACY_WORKSPACE_PATH)
      if (legacy !== null) {
        this.state = legacy
        persistState(options.workspacePath, legacy)
      }
    }
    this.migrateLegacyData()
    this.projects = this.state === null ? [] : readProjects(this.rockDataDir())
    this.dirs = this.state === null ? new Map() : new Map(Object.entries(readProjectDirs(this.rockDataDir())))
    this.migrateLegacyTasks()
    if (this.state !== null) this.provisionExecTools()
  }

  /** The persisted workspace state, or null when not yet initialized. */
  getState(): WorkspaceState | null {
    return this.state
  }

  /** The absolute workspace root, or null when not yet initialized. */
  rootPath(): string | null {
    return this.state?.rootPath ?? null
  }

  /** Whether the workspace root has been initialized. */
  isInitialized(): boolean {
    return this.state !== null
  }

  /**
   * Run `listener` once the workspace is initialized, or immediately when it
   * already is. Returns a disposer that removes the listener before it runs.
   * @param listener - callback run with the workspace ready.
   * @returns a disposer for the pending registration.
   */
  onReady(listener: () => void): () => void {
    if (this.state !== null) {
      listener()
      return () => {}
    }
    this.readyListeners.push(listener)
    return () => {
      const index = this.readyListeners.indexOf(listener)
      if (index !== -1) this.readyListeners.splice(index, 1)
    }
  }

  /** The default workspace root, expanded to an absolute path (for onboarding prefill). */
  defaultRoot(): string {
    return resolve(expandHome(this.options.defaultRoot))
  }

  /** The runtime data directory (`<root>/.rock`); throws before the workspace is initialized. */
  rockDataDir(): string {
    const root = this.state?.rootPath
    if (root === undefined || root === null) {
      throw new Error('rock workspace is not initialized; complete onboarding first')
    }
    return join(root, ROCK_DATA_DIR)
  }

  /** Initialize (or re-point) the workspace root, creating the archive skeleton. */
  initialize(rootPath: string): WorkspaceState {
    const absolute = resolve(expandHome(rootPath))
    if (absolute.length === 0) throw new Error('workspace root must be non-empty')
    const next: WorkspaceState = { rootPath: absolute, initializedAt: new Date().toISOString() }
    this.state = next
    persistState(this.options.workspacePath, next)
    // Migrate any legacy `tasks/`/`.tasks/` tree before creating `.seagull/tasks/`,
    // so a re-point to an existing directory keeps its history instead of stranding it.
    this.migrateLegacyTasks()
    mkdirSync(join(absolute, ROCK_DATA_DIR), { recursive: true })
    mkdirSync(join(absolute, TASKS_DIR), { recursive: true })
    mkdirSync(join(absolute, 'projects'), { recursive: true })
    this.migrateLegacyData()
    this.provisionExecTools()
    this.notifyReady()
    return next
  }

  /** First-run default: initialize to the default root when not yet set. */
  ensureInitialized(): WorkspaceState {
    if (this.state !== null) return this.state
    return this.initialize(this.options.defaultRoot)
  }

  /** Absolute archive file path for one task (project tasks nest under the project). */
  resolveTaskPath(taskId: string, projectId?: string | null): string {
    const root = this.requireRoot()
    assertSegment(taskId, 'taskId')
    if (projectId) {
      return join(this.effectiveProjectDir(projectId), TASKS_DIR, `${taskId}.jsonl`)
    }
    return join(root, TASKS_DIR, `${taskId}.jsonl`)
  }

  /** Absolute project workspace directory for a task's owning project (created when absent). */
  resolveProjectDir(projectId: string): string {
    return this.projectDir(projectId)
  }

  /** The default project directory `<root>/projects/<slug|id>` (no filesystem write). */
  defaultProjectDir(projectId: string): string {
    const root = this.requireRoot()
    return join(root, 'projects', this.projectDirName(projectId))
  }

  /** The effective project directory (override wins, else the default), created with a `.seagull/tasks/` skeleton. */
  projectDir(projectId: string): string {
    const dir = this.effectiveProjectDir(projectId)
    mkdirSync(join(dir, TASKS_DIR), { recursive: true })
    return dir
  }

  /** The persisted per-workbench directory override for a project, or `undefined` when unset. */
  projectDirOverride(projectId: string): string | undefined {
    return this.dirs.get(projectId)
  }

  /** All persisted per-workbench directory overrides (id → absolute path). */
  listProjectDirs(): ProjectDirOverrides {
    return Object.fromEntries(this.dirs)
  }

  /**
   * Set (or clear, with `null`) a project's working-directory override, persist
   * it beside the workspace state, and return the new effective directory.
   */
  setProjectDir(projectId: string, dir: string | null): string {
    this.requireRoot()
    const trimmed = dir === null ? '' : dir.trim()
    if (trimmed.length === 0) {
      this.dirs.delete(projectId)
    } else {
      const absolute = resolve(expandHome(trimmed))
      this.dirs.set(projectId, absolute)
      migrateTasksDir(absolute)
      mkdirSync(join(absolute, TASKS_DIR), { recursive: true })
    }
    persistProjectDirs(this.rockDataDir(), Object.fromEntries(this.dirs))
    return this.projectDir(projectId)
  }

  /** Mirror the cloud project list as `projects/<dir>/.seagull/tasks/` directories. */
  syncProjects(projects: WorkspaceProject[]): WorkspaceProject[] {
    const root = this.requireRoot()
    for (const project of projects) {
      const dir = project.slug?.trim() || project.id
      assertSegment(dir, 'projectDir')
      migrateTasksDir(join(root, 'projects', dir))
      mkdirSync(join(root, 'projects', dir, TASKS_DIR), { recursive: true })
    }
    this.projects = projects
    persistProjects(this.rockDataDir(), projects)
    return projects
  }

  /** The mirrored project list (id → name), for UI display. */
  listProjects(): WorkspaceProject[] {
    return this.projects
  }

  /** Directory name for a project: its slug when known, else the raw projectId. */
  private projectDirName(projectId: string): string {
    const project = this.projects.find(entry => entry.id === projectId)
    const dir = project?.slug?.trim() || projectId
    assertSegment(dir, 'projectDir')
    return dir
  }

  /** The project directory a task resolves to: its override when set, else the default. */
  private effectiveProjectDir(projectId: string): string {
    const override = this.dirs.get(projectId)
    if (override !== undefined && override.trim().length > 0) return override
    return this.defaultProjectDir(projectId)
  }

  private requireRoot(): string {
    if (this.state === null) {
      throw new Error('rock workspace is not initialized; complete onboarding first')
    }
    return this.state.rootPath
  }

  /** Run and clear every pending ready listener. */
  private notifyReady(): void {
    const listeners = this.readyListeners.splice(0)
    for (const listener of listeners) listener()
  }

  /**
   * Copy the precompiled `seagull-bot-token` binary for the local platform/arch
   * into the executor-visible cache directory. Missing assets (unsupported
   * platform, or a source tree without the bundled tools) are a no-op; the
   * identity skill's `seagull-bot-token-install` step stays the fallback.
   */
  private provisionExecTools(): void {
    const asset = botTokenAssetName(platform(), arch())
    if (asset === null) return
    const source = join(this.execToolsDir, 'seagull-bot-token', 'bin', asset)
    if (!existsSync(source)) return
    const target = join(this.execToolsBinDir, botTokenFileName(platform()))
    try {
      mkdirSync(this.execToolsBinDir, { recursive: true })
      copyFileSync(source, target)
      if (platform() !== 'win32') chmodSync(target, 0o755)
    } catch (error) {
      // A failed copy must not break onboarding; the install skill remains the fallback.
      console.warn(`rock-workspace: failed to provision ${botTokenFileName(platform())}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Move pre-onboarding runtime-data files from the legacy directory into
   * `<root>/.rock`. The legacy directory only hosts data before the workspace
   * pointer exists; once initialized, the files belong under the workspace root.
   * The pre-onboarding workspace pointer is left in place.
   */
  private migrateLegacyData(): void {
    const root = this.state?.rootPath
    if (root === undefined || root === null) return
    const from = this.legacyDataDir
    const to = join(root, ROCK_DATA_DIR)
    if (from === to) return
    let entries: Dirent[]
    try {
      entries = readdirSync(from, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === LEGACY_WORKSPACE_FILE) continue
      moveFileOverwrite(join(from, entry.name), join(to, entry.name))
    }
  }

  /** Migrate legacy `tasks/` and `.tasks/` trees into `.seagull/tasks/` (idempotent, keeps existing history). */
  private migrateLegacyTasks(): void {
    const root = this.state?.rootPath
    if (root === undefined) return
    migrateTasksDir(root)
    const projectsDir = join(root, 'projects')
    if (!existsSync(projectsDir)) return
    for (const name of readdirSync(projectsDir)) {
      migrateTasksDir(join(projectsDir, name))
    }
  }
}

/** Read a persisted workspace state, returning null for an absent or malformed file. */
function readState(workspacePath: string): WorkspaceState | null {
  let raw: string
  try {
    raw = readFileSync(workspacePath, 'utf8')
  } catch {
    return null
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isState(parsed)) return null
  return parsed
}

/** Persist one workspace state atomically. */
function persistState(workspacePath: string, state: WorkspaceState): void {
  mkdirSync(dirname(workspacePath), { recursive: true })
  writeFileSync(workspacePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/** Read the mirrored project list, defaulting to empty. */
function readProjects(dataDir: string): WorkspaceProject[] {
  const projectsPath = projectsPathOf(dataDir)
  let raw: string
  try {
    raw = readFileSync(projectsPath, 'utf8')
  } catch {
    return []
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isProjects(parsed)) return []
  return parsed
}

/** Persist the mirrored project list atomically. */
function persistProjects(dataDir: string, projects: WorkspaceProject[]): void {
  const projectsPath = projectsPathOf(dataDir)
  mkdirSync(dirname(projectsPath), { recursive: true })
  writeFileSync(projectsPath, `${JSON.stringify(projects, null, 2)}\n`, 'utf8')
}

/** The `projects.json` inside the runtime data directory. */
function projectsPathOf(dataDir: string): string {
  return join(dataDir, 'projects.json')
}

/** Expand a leading `~` to the user's home directory. */
function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/** The executor-visible install directory for the token binary (`~/.cache/seagull/bin`, Windows `%LOCALAPPDATA%\seagull\bin`). */
export function defaultExecToolsBinDir(): string {
  if (platform() === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(localAppData, 'seagull', 'bin')
  }
  return join(homedir(), '.cache', 'seagull', 'bin')
}

/** The precompiled asset filename for a platform/arch pair, or null when no asset ships for it. */
export function botTokenAssetName(platformName: NodeJS.Platform, archName: string): string | null {
  const os = platformName === 'linux' ? 'linux' : platformName === 'darwin' ? 'darwin' : platformName === 'win32' ? 'windows' : null
  if (os === null) return null
  const mappedArch = archName === 'x64' ? 'amd64' : archName === 'arm64' ? 'arm64' : null
  if (mappedArch === null) return null
  return `seagull-bot-token-${os}-${mappedArch}${os === 'windows' ? '.exe' : ''}`
}

/** The installed binary file name for the local platform (`seagull-bot-token`, Windows `seagull-bot-token.exe`). */
export function botTokenFileName(platformName: NodeJS.Platform): string {
  return platformName === 'win32' ? 'seagull-bot-token.exe' : 'seagull-bot-token'
}

/** Migrate a directory's legacy `tasks/` and `.tasks/` archive files into `.seagull/tasks/` (idempotent). */
function migrateTasksDir(dir: string): void {
  const target = join(dir, TASKS_DIR)
  for (const legacyName of ['tasks', '.tasks']) {
    migrateTaskFiles(join(dir, legacyName), target)
  }
}

/** Move every `.jsonl` archive file from `src` into `target`, preserving history and never overwriting. */
function migrateTaskFiles(src: string, target: string): void {
  if (!existsSync(src) || !statSync(src).isDirectory()) return
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(src)) {
    if (!name.endsWith('.jsonl')) continue
    const from = join(src, name)
    const to = join(target, name)
    if (existsSync(to)) unlinkSync(from)
    else renameSync(from, to)
  }
  // Remove the legacy directory once empty; non-jsonl leftovers keep it in place.
  try {
    rmdirSync(src)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error
  }
}

/** Move one file into the target directory, replacing any existing file (cross-device safe). */
function moveFileOverwrite(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    copyFileSync(from, to)
    unlinkSync(from)
  }
}

/** Reject a path segment that could escape the archive tree. */
function assertSegment(value: string, label: string): void {
  const segment = value.trim()
  if (segment.length === 0 || segment === '.' || segment === '..') {
    throw new Error(`${label} must be a non-empty path segment`)
  }
  if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
    throw new Error(`${label} must not contain path separators`)
  }
}

/** Whether an unknown value is a well-formed workspace state. */
function isState(value: unknown): value is WorkspaceState {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.rootPath === 'string' && record.rootPath.length > 0
    && typeof record.initializedAt === 'string' && record.initializedAt.length > 0
}

/** Whether an unknown value is a well-formed project list. */
function isProjects(value: unknown): value is WorkspaceProject[] {
  if (!Array.isArray(value)) return false
  return value.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false
    const record = entry as Record<string, unknown>
    return typeof record.id === 'string' && record.id.length > 0
      && typeof record.name === 'string'
      && (record.slug === undefined || typeof record.slug === 'string')
  })
}

/** Read the per-project directory overrides, defaulting to empty. */
function readProjectDirs(dataDir: string): ProjectDirOverrides {
  let raw: string
  try {
    raw = readFileSync(projectDirsPathOf(dataDir), 'utf8')
  } catch {
    return {}
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isProjectDirs(parsed)) return {}
  return parsed
}

/** Persist the per-project directory overrides atomically. */
function persistProjectDirs(dataDir: string, dirs: ProjectDirOverrides): void {
  const projectDirsPath = projectDirsPathOf(dataDir)
  mkdirSync(dirname(projectDirsPath), { recursive: true })
  writeFileSync(projectDirsPath, `${JSON.stringify(dirs, null, 2)}\n`, 'utf8')
}

/** The `project-dirs.json` inside the runtime data directory. */
function projectDirsPathOf(dataDir: string): string {
  return join(dataDir, 'project-dirs.json')
}

/** Whether an unknown value is a well-formed directory-override map. */
function isProjectDirs(value: unknown): value is ProjectDirOverrides {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every(entry => typeof entry === 'string')
}
