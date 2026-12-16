/**
 * Rock project manager plugin: syncs employee-visible Seagull projects (plus
 * each project's bot-auth key) and serves the projected rows, per-workbench
 * working-directory overrides, and project enable/disable/rotate-key actions as
 * a Remote service (`ctx.rockProjects`).
 *
 * ```yaml
 * - id: rock-project-manager
 *   name: '@ytpo-ai/rock-project-manager'
 *   config:
 *     projectsUrl: http://127.0.0.1:3100/v1/connectors/gateway/projects
 *     employeeId: employee-a
 * ```
 *
 * @module @ytpo-ai/rock-project-manager
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { buildProjectRow, buildProjectRows, projectsFrom, type ProjectDirResolver } from './projects.ts'
import {
  keyFingerprint,
  projectFileContent,
  readActivations,
  readProjectAuthFile,
  removeProjectFile,
  writeActivations,
  writeProjectFile,
} from './activation.ts'
import { buildProjectTokenMarker } from './project-token.ts'
import type { ProjectActivation, ProjectAuth, ProjectRow } from './types.ts'

export type * from './types.ts'
export { buildProjectTokenMarker } from './project-token.ts'

/** Interval between project-list syncs. */
const DEFAULT_SYNC_INTERVAL_MS = 60_000

/** Deployment-owned gateway facts; patchable from cordis.yml. */
export interface Config {
  /** Full projects endpoint URL (no query). */
  projectsUrl?: string
  /** Employee id the projects endpoint filters by. */
  employeeId?: string
  /** Interval between project-list syncs. */
  syncIntervalMs?: number
}

/** The rock-workspace service surface the controller reads/writes, structurally typed to avoid a package cycle. */
interface WorkspaceLike {
  listProjects(): Array<{ id: string; name: string; slug?: string }>
  syncProjects(projects: Array<{ id: string; name: string; slug?: string }>): Array<{ id: string; name: string; slug?: string }>
  setProjectDir(projectId: string, dir: string | null): string
  defaultProjectDir(projectId: string): string
  projectDir(projectId: string): string
  projectDirOverride(projectId: string): string | undefined
  rockDataDir(): string
}

/** Remote service carrying the synced project list, directory overrides, and project activation. */
export default class RockProjectController extends TypertRemoteService {
  static inject = []
  static Config: z<Config> = z.object({
    projectsUrl: z.string().default(''),
    employeeId: z.string().min(1).default(''),
    syncIntervalMs: z.number().min(1).default(DEFAULT_SYNC_INTERVAL_MS),
  })

  private readonly config: Config
  /** Latest synced bot-auth key per project id (secret, in-memory only). */
  private readonly projectSecrets = new Map<string, string>()
  /** Cached activation state; lazily read from the workspace `.rock` data directory. */
  private activations: Map<string, ProjectActivation> | null = null

  constructor(ctx: Context, config: Config) {
    super(ctx, 'rockProjects')
    this.config = config
    void this.sync()
    ctx.effect(() => {
      const timer = setInterval(() => { void this.sync() }, this.config.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS)
      timer.unref()
      return () => { clearInterval(timer) }
    }, 'rock-project-manager: sync interval')
  }

  /** Employee-visible projects with their effective and default working directories. */
  @Remote
  async listProjects(): Promise<ProjectRow[]> {
    await this.sync()
    const workspace = this.workspace()
    if (workspace === undefined) return []
    return buildProjectRows(workspace.listProjects(), this.resolver(workspace))
  }

  /** Set (or clear, with `null`) a project's working-directory override; returns the updated row. */
  @Remote
  setProjectDir(projectId: string, dir: string | null): ProjectRow {
    const workspace = this.requireWorkspace()
    const project = workspace.listProjects().find(entry => entry.id === projectId)
    if (project === undefined) {
      throw new RemoteError('rockProjects/unknown', `no project with id "${projectId}"`, {})
    }
    workspace.setProjectDir(projectId, dir)
    return buildProjectRow(project, this.resolver(workspace))
  }

  /**
   * Resolve the project's bot-auth key for host-side consumers (the relay token
   * gate, the task dispatcher, and the deploy token). The key is read from the
   * project secret file first, then from the synced connector key, and is
   * returned whenever either is readable — independent of the enable/disable
   * toggle, which no longer gates Rock delegation. Not a Remote method: the key
   * must never be sent to the browser.
   * @param projectId - Project id to resolve.
   * @returns the enablement flag (informational) and readable key, or `undefined` before the workspace exists.
   */
  resolveProjectAuth(projectId: string): ProjectAuth | undefined {
    const workspace = this.workspace()
    if (workspace === undefined) return undefined
    const activation = this.activationsForRead().get(projectId)
    const file = readProjectAuthFile(this.effectiveDir(workspace, projectId))
    const synced = this.projectSecrets.get(projectId)
    const key = file === null ? synced : file.projectId === projectId ? file.botAuthKey : undefined
    return {
      projectId,
      enabled: activation?.enabled ?? false,
      ...(key === undefined || key.length === 0 ? {} : { botAuthKey: key }),
    }
  }

  /**
   * Ensure a project's secret file exists, writing it from the synced connector
   * key when missing. Idempotent and non-gating: the deploy flow calls this so
   * a project bot can be deployed regardless of the enable/disable toggle.
   * @param projectId - Project id to ensure the secret file for.
   */
  ensureProjectFile(projectId: string): void {
    const workspace = this.workspace()
    if (workspace === undefined) return
    const project = workspace.listProjects().find(entry => entry.id === projectId)
    if (project === undefined) return
    const dir = this.effectiveDir(workspace, projectId)
    const existing = readProjectAuthFile(dir)
    if (existing !== null && existing.projectId === projectId) return
    const key = this.projectSecrets.get(projectId)
    if (key === undefined || key.length === 0) {
      this.ctx.logger.warn(`rock-project-manager: cannot ensure project file for "${projectId}" (no synced botAuthKey)`)
      return
    }
    writeProjectFile(dir, projectFileContent(project, this.resolveBaseUrl(), key))
  }

  /**
   * Build a project token marker for a project bot (host-side, for Rock-driven
   * deploy/debug flows). Not a Remote method: the key must never be sent to the
   * browser. Returns `undefined` when no readable key exists or the bot has no
   * 工号.
   * @param projectId - Project id the token is issued for.
   * @param botNo - Bot number (工号) the token is issued for.
   * @param now - Issue timestamp in epoch milliseconds; defaults to `Date.now()`.
   * @returns The marker line, or `undefined` when the token cannot be issued.
   */
  buildProjectToken(projectId: string, botNo: string, now: number = Date.now()): string | undefined {
    const no = botNo.trim()
    if (no.length === 0) return undefined
    const auth = this.resolveProjectAuth(projectId)
    if (auth === undefined || auth.botAuthKey === undefined || auth.botAuthKey.length === 0) return undefined
    return buildProjectTokenMarker(projectId, no, auth.botAuthKey, now)
  }

  /** Enable a project: write `.seagull/project.json` (0600) and record activation. Idempotent. */
  @Remote
  async enableProject(projectId: string): Promise<ProjectRow> {
    await this.sync()
    const workspace = this.requireWorkspace()
    const project = workspace.listProjects().find(entry => entry.id === projectId)
    if (project === undefined) {
      throw new RemoteError('rockProjects/unknown', `no project with id "${projectId}"`, {})
    }
    const key = this.projectSecrets.get(projectId)
    if (key === undefined || key.length === 0) {
      throw new RemoteError('rockProjects/invalid', `project "${projectId}" has no botAuthKey from connector sync`, {})
    }
    const dir = workspace.projectDir(projectId)
    writeProjectFile(dir, projectFileContent(project, this.resolveBaseUrl(), key))
    this.mutateActivations(map => map.set(projectId, {
      projectId,
      enabled: true,
      activatedAt: new Date().toISOString(),
      keyId: keyFingerprint(key),
    }))
    return buildProjectRow(project, this.resolver(workspace))
  }

  /** Disable a project: remove `.seagull/project.json` (history stays) and persist the disabled state. */
  @Remote
  disableProject(projectId: string): ProjectRow {
    const workspace = this.requireWorkspace()
    const project = workspace.listProjects().find(entry => entry.id === projectId)
    if (project === undefined) {
      throw new RemoteError('rockProjects/unknown', `no project with id "${projectId}"`, {})
    }
    removeProjectFile(this.effectiveDir(workspace, projectId))
    const previous = this.activationsForRead().get(projectId)
    this.mutateActivations(map => map.set(projectId, {
      projectId,
      enabled: false,
      activatedAt: previous?.activatedAt ?? new Date().toISOString(),
      keyId: previous?.keyId ?? '',
    }))
    return buildProjectRow(project, this.resolver(workspace))
  }

  /**
   * Re-apply the freshly synced botAuthKey to an enabled project's secret file.
   * After the cloud side rotates a key, the next sync delivers the new key and
   * this rewrites `.seagull/project.json` so the old key stops working locally.
   */
  @Remote
  async rotateBotAuthKey(projectId: string): Promise<ProjectRow> {
    await this.sync()
    const workspace = this.requireWorkspace()
    const project = workspace.listProjects().find(entry => entry.id === projectId)
    if (project === undefined) {
      throw new RemoteError('rockProjects/unknown', `no project with id "${projectId}"`, {})
    }
    const activation = this.activationsForRead().get(projectId)
    if (activation === undefined || !activation.enabled) {
      throw new RemoteError('rockProjects/notEnabled', `project "${projectId}" is not enabled`, {})
    }
    const key = this.projectSecrets.get(projectId)
    if (key === undefined || key.length === 0) {
      throw new RemoteError('rockProjects/invalid', `project "${projectId}" has no botAuthKey from connector sync`, {})
    }
    const dir = this.effectiveDir(workspace, projectId)
    writeProjectFile(dir, projectFileContent(project, this.resolveBaseUrl(), key))
    this.mutateActivations(map => map.set(projectId, {
      projectId,
      enabled: true,
      activatedAt: activation.activatedAt,
      keyId: keyFingerprint(key),
    }))
    return buildProjectRow(project, this.resolver(workspace))
  }

  /** Fetch employee-visible projects and mirror them (id/name/slug) into the local workspace. */
  private async sync(): Promise<void> {
    const url = this.resolveProjectsUrl()
    const employeeId = this.resolveEmployeeId()
    if (url.length === 0 || employeeId.length === 0) return
    try {
      const response = await fetch(`${url}?employeeId=${encodeURIComponent(employeeId)}`)
      if (!response.ok) {
        this.ctx.logger.warn(`rock-project-manager: projects sync failed HTTP ${response.status} for ${url}`)
        return
      }
      const projects = projectsFrom(await response.json())
      this.projectSecrets.clear()
      for (const project of projects) {
        if (project.botAuthKey !== undefined) this.projectSecrets.set(project.id, project.botAuthKey)
      }
      this.workspace()?.syncProjects(projects.map(({ botAuthKey: _ignored, ...rest }) => rest))
      this.ctx.logger.info(`rock-project-manager: synced ${projects.length} project(s)`)
    } catch (error) {
      this.ctx.logger.warn(`rock-project-manager: projects sync failed for ${url}: ${messageOf(error)}`)
    }
  }

  /** A resolver folding the workspace directory facts with the local activation state. */
  private resolver(workspace: WorkspaceLike): ProjectDirResolver {
    return {
      defaultProjectDir: projectId => workspace.defaultProjectDir(projectId),
      projectDir: projectId => workspace.projectDir(projectId),
      projectDirOverride: projectId => workspace.projectDirOverride(projectId),
      isProjectEnabled: projectId => this.activationsForRead().get(projectId)?.enabled ?? false,
    }
  }

  /** The effective (override or default) project directory without creating a skeleton. */
  private effectiveDir(workspace: WorkspaceLike, projectId: string): string {
    const override = workspace.projectDirOverride(projectId)
    return override !== undefined && override.trim().length > 0 ? override : workspace.defaultProjectDir(projectId)
  }

  /** The cached activation map, read from the workspace `.rock` data directory on first use. */
  private activationsForRead(): Map<string, ProjectActivation> {
    if (this.activations !== null) return this.activations
    const workspace = this.workspace()
    if (workspace === undefined) return new Map()
    let dataDir: string
    try {
      dataDir = workspace.rockDataDir()
    } catch {
      return new Map()
    }
    this.activations = new Map(Object.entries(readActivations(dataDir)))
    return this.activations
  }

  /** Apply a mutation to the activation map and persist it to the workspace `.rock` data directory. */
  private mutateActivations(mutate: (map: Map<string, ProjectActivation>) => void): void {
    const workspace = this.requireWorkspace()
    const map = this.activationsForRead()
    mutate(map)
    writeActivations(workspace.rockDataDir(), Object.fromEntries(map))
  }

  /** The optional workspace service, structurally typed to avoid a package cycle. */
  private workspace(): WorkspaceLike | undefined {
    return this.ctx.get('rockWorkspace') as WorkspaceLike | undefined
  }

  /** The workspace service, or a typed error before onboarding completes. */
  private requireWorkspace(): WorkspaceLike {
    const workspace = this.workspace()
    if (workspace === undefined) {
      throw new RemoteError('rockProjects/invalid', 'rock workspace unavailable; complete onboarding first', {})
    }
    return workspace
  }

  /** Resolve the employee id from the onboarding record, falling back to static config. */
  private resolveEmployeeId(): string {
    const onboarding = this.ctx.get('rockOnboarding') as { getRecord(): { employeeId: string } | null } | undefined
    const record = onboarding?.getRecord()
    if (record?.employeeId) return record.employeeId
    return this.config.employeeId ?? ''
  }

  /** Resolve the projects endpoint URL, preferring the onboarding base URL over static config. */
  private resolveProjectsUrl(): string {
    const onboarding = this.ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string } | null } | undefined
    const baseUrl = onboarding?.getRecord()?.baseUrl
    if (baseUrl) return `${trimTrailingSlash(baseUrl)}/v1/connectors/gateway/projects`
    return this.config.projectsUrl ?? ''
  }

  /** Resolve the Seagull base URL written into `.seagull/project.json`. */
  private resolveBaseUrl(): string {
    const onboarding = this.ctx.get('rockOnboarding') as { getRecord(): { baseUrl: string } | null } | undefined
    const baseUrl = onboarding?.getRecord()?.baseUrl
    if (baseUrl) return trimTrailingSlash(baseUrl)
    return trimTrailingSlash(this.config.projectsUrl ?? '').replace(/\/v1\/connectors\/gateway\/projects$/, '')
  }
}

/** Remove trailing slashes from a URL string. */
function trimTrailingSlash(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

/** A safe, secret-free diagnostic for an unknown thrown value. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The project-management Remote (sync + per-project directory overrides + activation). */
    rockProjects: RockProjectController
  }
}
