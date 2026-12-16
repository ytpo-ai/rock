/**
 * Rock project management vocabulary: employee-visible Seagull projects and
 * their per-workbench working-directory overrides.
 *
 * @module @ytpo-ai/rock-project-manager/types
 */

/** One employee-visible project row for the management panel. */
export interface ProjectRow {
  /** Project id (Mongo ObjectId hex). */
  id: string
  /** Display name from Seagull. */
  name: string
  /** URL-safe directory name; falls back to `id` when absent. */
  slug?: string
  /** Effective local working directory (override wins, else the default). */
  dir: string
  /** Default directory `<workspaceRoot>/projects/<slug|id>`. */
  defaultDir: string
  /** Whether the project carries a per-workbench directory override. */
  hasOverride: boolean
  /** Whether the project has been locally enabled (`.seagull/project.json` written). */
  enabled: boolean
}

/**
 * One project as synced from the connector `gateway/projects` endpoint. The
 * `botAuthKey` is the project bot-auth root key (REQ-0239); it never reaches
 * the panel row and is only persisted into the enabled project's secret file.
 */
export interface SyncedProject {
  /** Project id (Mongo ObjectId hex). */
  id: string
  /** Display name from Seagull. */
  name: string
  /** URL-safe directory name; falls back to `id` when absent. */
  slug?: string
  /** Project bot-auth root key; present only on the connector sync payload. */
  botAuthKey?: string
}

/** Persistent local activation state for one project (REQ-0239), stored in `.rock/project-activations.json`. */
export interface ProjectActivation {
  /** Project id (Mongo ObjectId hex). */
  projectId: string
  /** Whether the project file is written (informational; no longer an auth gate). */
  enabled: boolean
  /** ISO-8601 timestamp of the last enable (or re-enable) action. */
  activatedAt: string
  /** Short fingerprint of the current botAuthKey, used to detect cloud-side rotation. */
  keyId: string
}

/**
 * Auth facts for one project, resolved host-side for the relay token gate and
 * task dispatcher. The key is present whenever a secret file or synced
 * connector key is readable, independent of `enabled`; it never crosses a
 * Remote endpoint.
 */
export interface ProjectAuth {
  /** Project id (Mongo ObjectId hex). */
  projectId: string
  /** Whether the project file is written (informational; not an auth gate). */
  enabled: boolean
  /** Project bot-auth root key, present when the file or synced key is readable. */
  botAuthKey?: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** No project with the requested id exists. */
    'rockProjects/unknown': Record<string, never>
    /** The operation cannot proceed (rock workspace unavailable). */
    'rockProjects/invalid': Record<string, never>
    /** The project is not enabled (no `.seagull/project.json` to act on). */
    'rockProjects/notEnabled': Record<string, never>
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** No project with the requested id exists. */
    'rockProjects/unknown': Record<string, never>
    /** The operation cannot proceed (rock workspace unavailable). */
    'rockProjects/invalid': Record<string, never>
  }
}
