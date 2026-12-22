/**
 * Persistence for the relay's session mappings. It owns three JSON files under
 * the Rock data dir:
 *
 * - `relay-sessions.json` — `fingerprint → DerivedSession[]`, so a restart keeps
 *   minting the same `rock-relay-<uuid>` for a known first-user-message.
 * - `relay-session-auth.json` — `botSessionAuth → SessionAuthEntry`, the token
 *   registration table that gates MCP tool calls (the MCP register tool writes
 *   it, the MCP `tools/call` path looks it up).
 * - `relay-session-info.json` — `rock-session-id → SessionInfoEntry`, the LLM
 *   path's project-compliance cache and the source of the forwarded
 *   `x-session-id` header.
 *
 * Each file is written atomically (tmp + rename). A store constructed without
 * paths is a pure in-memory instance used by tests.
 *
 * @module @ytpo-ai/rock-llm-relay/store
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { DerivedSession, SessionAuthEntry, SessionInfoEntry } from './types.ts'

/** Default registered-token lifetime: 24 hours (matches the project token TTL). */
export const DEFAULT_SESSION_AUTH_TTL_MS = 24 * 60 * 60 * 1000
/** Registered-token entry cap, evicting the oldest token first. */
const MAX_SESSION_AUTH_ENTRIES = 2000
/** Session-info entry cap, evicting the oldest entry first. */
const MAX_SESSION_INFO_ENTRIES = 2000

/** Persisted file paths the store reads and writes, resolved lazily. */
export interface RelayStorePaths {
  /** `fingerprint → DerivedSession[]` file. */
  sessionsPath?: string
  /** `botSessionAuth → SessionAuthEntry` file. */
  authPath?: string
  /** `rock-session-id → SessionInfoEntry` file. */
  infoPath?: string
}

/** Owns the relay's persisted session + token-registration state. */
export class RelayStore {
  /** fingerprint → derived session generations (FIFO eviction lives in the relay). */
  readonly derivedSessions = new Map<string, DerivedSession[]>()
  /** token string → registration entry. */
  readonly sessionAuth = new Map<string, SessionAuthEntry>()
  /** rock-session-id → session info entry (LLM project-compliance cache). */
  readonly sessionInfo = new Map<string, SessionInfoEntry>()

  private readonly ttlMs: number

  /**
   * @param resolvePaths - Lazily resolves the three file paths; a store without
   *   paths is a pure in-memory instance. Lazy so the Rock data dir can become
   *   available after workspace initialization.
   */
  constructor(
    private readonly resolvePaths?: () => RelayStorePaths,
    ttlMs: number = DEFAULT_SESSION_AUTH_TTL_MS,
  ) {
    this.ttlMs = ttlMs
  }

  private get sessionsPath(): string | undefined {
    return this.resolvePaths?.().sessionsPath
  }

  private get authPath(): string | undefined {
    return this.resolvePaths?.().authPath
  }

  private get infoPath(): string | undefined {
    return this.resolvePaths?.().infoPath
  }

  /** Load all persisted files (when paths resolve), dropping expired entries. */
  async load(): Promise<void> {
    this.derivedSessions.clear()
    this.sessionAuth.clear()
    this.sessionInfo.clear()
    await this.loadSessions()
    await this.loadAuth()
    await this.loadInfo()
  }

  /**
   * Register one verified token, evicting the oldest entry past the cap. The
   * first registration for a token wins so `tokenFrom` records the earliest
   * discovery source (an LLM message scan does not overwrite an earlier MCP
   * registration, and vice versa).
   */
  registerSessionAuth(token: string, entry: SessionAuthEntry): void {
    const existing = this.sessionAuth.get(token)
    if (existing !== undefined) {
      if (existing.rockSessionId === undefined && entry.rockSessionId !== undefined) {
        existing.rockSessionId = entry.rockSessionId
      }
      return
    }
    this.sessionAuth.set(token, entry)
    if (this.sessionAuth.size > MAX_SESSION_AUTH_ENTRIES) {
      const oldest = this.sessionAuth.keys().next().value
      if (oldest !== undefined) this.sessionAuth.delete(oldest)
    }
  }

  /** Look up a token, dropping it once past its TTL. */
  lookupSessionAuth(token: string, now: number = Date.now()): SessionAuthEntry | undefined {
    const entry = this.sessionAuth.get(token)
    if (entry === undefined) return undefined
    if (now - entry.createTs > this.ttlMs) {
      this.sessionAuth.delete(token)
      return undefined
    }
    return entry
  }

  /** Register one session-info entry, evicting the oldest entry past the cap. */
  registerSessionInfo(rockSessionId: string, entry: SessionInfoEntry): void {
    this.sessionInfo.set(rockSessionId, entry)
    if (this.sessionInfo.size > MAX_SESSION_INFO_ENTRIES) {
      const oldest = this.sessionInfo.keys().next().value
      if (oldest !== undefined) this.sessionInfo.delete(oldest)
    }
  }

  /** Look up a session-info entry, dropping it once past its TTL. */
  lookupSessionInfo(rockSessionId: string, now: number = Date.now()): SessionInfoEntry | undefined {
    const entry = this.sessionInfo.get(rockSessionId)
    if (entry === undefined) return undefined
    if (now - entry.createTs > this.ttlMs) {
      this.sessionInfo.delete(rockSessionId)
      return undefined
    }
    return entry
  }

  /** Persist all files atomically (no-op for an in-memory store). */
  async persist(): Promise<void> {
    if (this.sessionsPath !== undefined) await this.persistSessions()
    if (this.authPath !== undefined) await this.persistAuth()
    if (this.infoPath !== undefined) await this.persistInfo()
  }

  private async loadSessions(): Promise<void> {
    const raw = await readJson(this.sessionsPath)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [fingerprint, sessions] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(sessions)) continue
      const parsed = sessions
        .map(parseDerivedSession)
        .filter((entry): entry is DerivedSession => entry !== undefined)
      if (parsed.length > 0) this.derivedSessions.set(fingerprint, parsed)
    }
  }

  private async loadAuth(): Promise<void> {
    const raw = await readJson(this.authPath)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const now = Date.now()
    for (const [token, value] of Object.entries(raw as Record<string, unknown>)) {
      const entry = parseSessionAuthEntry(value)
      if (entry === undefined) continue
      if (now - entry.createTs > this.ttlMs) continue
      this.sessionAuth.set(token, entry)
    }
  }

  private async loadInfo(): Promise<void> {
    const raw = await readJson(this.infoPath)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const now = Date.now()
    for (const [rockSessionId, value] of Object.entries(raw as Record<string, unknown>)) {
      const entry = parseSessionInfoEntry(value)
      if (entry === undefined) continue
      if (now - entry.createTs > this.ttlMs) continue
      this.sessionInfo.set(rockSessionId, entry)
    }
  }

  private async persistSessions(): Promise<void> {
    const record: Record<string, DerivedSession[]> = {}
    for (const [fingerprint, sessions] of this.derivedSessions) record[fingerprint] = sessions
    await persistJson(this.sessionsPath, record)
  }

  private async persistAuth(): Promise<void> {
    const record: Record<string, SessionAuthEntry> = {}
    for (const [token, entry] of this.sessionAuth) record[token] = entry
    await persistJson(this.authPath, record)
  }

  private async persistInfo(): Promise<void> {
    const record: Record<string, SessionInfoEntry> = {}
    for (const [rockSessionId, entry] of this.sessionInfo) record[rockSessionId] = entry
    await persistJson(this.infoPath, record)
  }
}

/** Read and parse one JSON file, returning null for an absent or malformed file. */
async function readJson(path: string | undefined): Promise<unknown> {
  if (path === undefined) return null
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return null
  }
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** Write one JSON object atomically (tmp + rename). */
async function persistJson(path: string | undefined, value: unknown): Promise<void> {
  if (path === undefined) return
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}

/** Parse one persisted derived-session entry, or undefined when malformed. */
function parseDerivedSession(value: unknown): DerivedSession | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const sessionId = record.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  if (typeof record.maxMessageCount !== 'number') return undefined
  if (typeof record.createdAt !== 'number') return undefined
  return {
    sessionId,
    ...(typeof record.toolUseHash === 'string' ? { toolUseHash: record.toolUseHash } : {}),
    maxMessageCount: record.maxMessageCount,
    createdAt: record.createdAt,
  }
}

/** Parse one persisted session-auth entry, or undefined when malformed. */
function parseSessionAuthEntry(value: unknown): SessionAuthEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const sessionId = record.sessionId
  const botNo = record.botNo
  const projectId = record.projectId
  if (typeof sessionId !== 'string') return undefined
  if (typeof botNo !== 'string') return undefined
  if (typeof projectId !== 'string') return undefined
  if (typeof record.createTs !== 'number') return undefined
  const tokenFrom = record.tokenFrom === 'messages' ? 'messages' : 'mcp'
  return {
    sessionId,
    ...(typeof record.rockSessionId === 'string' ? { rockSessionId: record.rockSessionId } : {}),
    botNo,
    projectId,
    createTs: record.createTs,
    tokenFrom,
  }
}

/** Parse one persisted session-info entry, or undefined when malformed. */
function parseSessionInfoEntry(value: unknown): SessionInfoEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const sessionId = record.sessionId
  const botNo = record.botNo
  const projectId = record.projectId
  if (typeof sessionId !== 'string') return undefined
  if (typeof botNo !== 'string') return undefined
  if (typeof projectId !== 'string') return undefined
  if (typeof record.createTs !== 'number') return undefined
  return {
    sessionId,
    botNo,
    projectId,
    createTs: record.createTs,
    isProjectAuthValidated: record.isProjectAuthValidated === true,
  }
}
