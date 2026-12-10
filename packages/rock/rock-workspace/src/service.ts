/**
 * Durable Rock workspace store: owns the local employee workspace root and the
 * task archive skeleton (`.tasks/` + `projects/<projectId>/.tasks/`). State and
 * the mirrored project list persist as small JSON files beside the connector
 * key.
 *
 * @module @ytpo-ai/rock-workspace/service
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ProjectDirOverrides, WorkspaceProject, WorkspaceState } from './types.ts'

/** Constructor options owned by the plugin's `apply`. */
export interface WorkspaceServiceOptions {
  /** Local JSON file persisting the workspace state. */
  workspacePath: string
  /** Default workspace root used on first run (may contain a leading `~`). */
  defaultRoot: string
}

/** Durable workspace state plus the archive path and project-mirror helpers. */
export class WorkspaceService {
  private state: WorkspaceState | null
  private projects: WorkspaceProject[]
  private dirs: Map<string, string>

  constructor(private readonly options: WorkspaceServiceOptions) {
    this.state = readState(options.workspacePath)
    this.projects = readProjects(options.workspacePath)
    this.dirs = new Map(Object.entries(readProjectDirs(options.workspacePath)))
    this.migrateLegacyTasks()
  }

  /** The persisted workspace state, or null when not yet initialized. */
  getState(): WorkspaceState | null {
    return this.state
  }

  /** The absolute workspace root, or null when not yet initialized. */
  rootPath(): string | null {
    return this.state?.rootPath ?? null
  }

  /** The default workspace root, expanded to an absolute path (for onboarding prefill). */
  defaultRoot(): string {
    return resolve(expandHome(this.options.defaultRoot))
  }

  /** Initialize (or re-point) the workspace root, creating the archive skeleton. */
  initialize(rootPath: string): WorkspaceState {
    const absolute = resolve(expandHome(rootPath))
    if (absolute.length === 0) throw new Error('workspace root must be non-empty')
    const next: WorkspaceState = { rootPath: absolute, initializedAt: new Date().toISOString() }
    this.state = next
    persistState(this.options.workspacePath, next)
    // Migrate any legacy `tasks/` tree before creating `.tasks/`, so a re-point
    // to an existing directory keeps its history instead of stranding it.
    this.migrateLegacyTasks()
    mkdirSync(join(absolute, '.tasks'), { recursive: true })
    mkdirSync(join(absolute, 'projects'), { recursive: true })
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
      return join(this.effectiveProjectDir(projectId), '.tasks', `${taskId}.jsonl`)
    }
    return join(root, '.tasks', `${taskId}.jsonl`)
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

  /** The effective project directory (override wins, else the default), created with a `.tasks/` skeleton. */
  projectDir(projectId: string): string {
    const dir = this.effectiveProjectDir(projectId)
    mkdirSync(join(dir, '.tasks'), { recursive: true })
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
      mkdirSync(join(absolute, '.tasks'), { recursive: true })
    }
    persistProjectDirs(this.options.workspacePath, Object.fromEntries(this.dirs))
    return this.projectDir(projectId)
  }

  /** Mirror the cloud project list as `projects/<dir>/.tasks/` directories. */
  syncProjects(projects: WorkspaceProject[]): WorkspaceProject[] {
    const root = this.requireRoot()
    for (const project of projects) {
      const dir = project.slug?.trim() || project.id
      assertSegment(dir, 'projectDir')
      mkdirSync(join(root, 'projects', dir, '.tasks'), { recursive: true })
    }
    this.projects = projects
    persistProjects(this.options.workspacePath, projects)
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

  /** Rename legacy `tasks/` directories to `.tasks/` (idempotent, keeps existing history). */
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
function readProjects(workspacePath: string): WorkspaceProject[] {
  const projectsPath = projectsPathOf(workspacePath)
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
function persistProjects(workspacePath: string, projects: WorkspaceProject[]): void {
  const projectsPath = projectsPathOf(workspacePath)
  mkdirSync(dirname(projectsPath), { recursive: true })
  writeFileSync(projectsPath, `${JSON.stringify(projects, null, 2)}\n`, 'utf8')
}

/** The `projects.json` beside the workspace state file. */
function projectsPathOf(workspacePath: string): string {
  return join(dirname(workspacePath), 'projects.json')
}

/** Expand a leading `~` to the user's home directory. */
function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/** Rename a directory's legacy `tasks/` child to `.tasks/` when the target is absent. */
function migrateTasksDir(dir: string): void {
  const legacy = join(dir, 'tasks')
  const target = join(dir, '.tasks')
  if (existsSync(legacy) && !existsSync(target)) renameSync(legacy, target)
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
function readProjectDirs(workspacePath: string): ProjectDirOverrides {
  let raw: string
  try {
    raw = readFileSync(projectDirsPathOf(workspacePath), 'utf8')
  } catch {
    return {}
  }
  const parsed: unknown = JSON.parse(raw)
  if (!isProjectDirs(parsed)) return {}
  return parsed
}

/** Persist the per-project directory overrides atomically. */
function persistProjectDirs(workspacePath: string, dirs: ProjectDirOverrides): void {
  const projectDirsPath = projectDirsPathOf(workspacePath)
  mkdirSync(dirname(projectDirsPath), { recursive: true })
  writeFileSync(projectDirsPath, `${JSON.stringify(dirs, null, 2)}\n`, 'utf8')
}

/** The `project-dirs.json` beside the workspace state file. */
function projectDirsPathOf(workspacePath: string): string {
  return join(dirname(workspacePath), 'project-dirs.json')
}

/** Whether an unknown value is a well-formed directory-override map. */
function isProjectDirs(value: unknown): value is ProjectDirOverrides {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every(entry => typeof entry === 'string')
}
