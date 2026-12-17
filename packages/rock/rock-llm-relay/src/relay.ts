/**
 * OpenAI-compatible loopback relay for Rock ConnectorClient. External tools
 * (Codex/Pi) point their base_url at `/v1/bots/{agentBotId}`, so the relay can
 * resolve the agent bot from the path, stamp the forwarded request with Rock
 * provenance (D-034), and stream the cloud LLM Proxy response back.
 *
 * @module @ytpo-ai/rock-llm-relay/relay
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { RelayStore } from './store.ts'
import {
  PROVENANCE_HEADERS,
  type DerivedSession,
  type ProjectAuth,
  type ProjectBotScope,
  type ProjectTokenClaim,
  type ProjectTokenRejectionCode,
  type RelayRoute,
  type RockLlmRelayOptions,
  type SessionBinding,
} from './types.ts'

/** Default project token lifetime: 24 hours. */
export const DEFAULT_PROJECT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
/** Default clock skew allowed around token timestamps: 5 minutes. */
export const DEFAULT_PROJECT_TOKEN_SKEW_MS = 5 * 60 * 1000
/**
 * Default number of leading conversation messages scanned for a token marker.
 * DSH/OpenCode responses carry the leading skill/system-reminder text and the
 * bot's tool-call rounds before the token is generated, so the marker routinely
 * lands beyond the original 10-message window; 30 keeps the scan bounded while
 * covering that real conversation prefix.
 */
export const DEFAULT_PROJECT_TOKEN_SCAN_MESSAGES = 30
/** Default number of requests a project bot may make before presenting a token when its identity skill is present. */
export const DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS = 3

/**
 * Default HMAC key used to sign a global bot's token when the executor has no
 * `.seagull/project.json`. It is the `seagull-bot-token` fallback key: a
 * `sk-proj-` prefix followed by 64 zeroes (projectId is empty for global bots).
 */
export const DEFAULT_GLOBAL_BOT_AUTH_KEY = `sk-proj-${'0'.repeat(64)}`

/** Fixed marker format shared with the `seagull-bot-token` binary (project id may be empty for a global bot). */
const PROJECT_TOKEN_MARKER_PATTERN = /\[SEAGULL-BOT-AUTH v1 project=([^\s\]]*) bot=([^\s\]]+) ts=(\d+) sig=([0-9a-fA-F]{64})\]/g

/** Wire protocol inferred from a relay path suffix. */
const WIRE_PROTOCOL_BY_PATH_SUFFIX: Readonly<Record<string, string>> = {
  '/messages': 'anthropic-messages',
  '/responses': 'openai-responses',
  '/chat/completions': 'chat-completions',
}

/**
 * Session headers the relay forwards verbatim from the inbound request to the
 * cloud Proxy, so Seagull can group the LLM calls under the caller's session.
 */
const SESSION_HEADER_NAMES = [
  PROVENANCE_HEADERS.sessionId,
  'x-session-id',
  'x-conversation-id',
] as const

/**
 * One completed response adds one assistant message, so a request that loses to
 * the last observed request count cannot be the same conversation continuing.
 * The relay streams the response without parsing it, so this stays an estimate.
 */
const RESPONSE_MESSAGE_ESTIMATE = 1

/**
 * Strip a redundant `/v1` prefix before a known protocol suffix. The Anthropic
 * SDK requests `{baseURL}/v1/messages`, so a caller whose base_url already ends
 * in `/v1/bots/{agentBotId}` produces the suffix `/v1/messages`; canonicalize it
 * to `/messages` so the relay logs the right protocol and forwards the supported path.
 */
function canonicalPathSuffix(pathSuffix: string): string {
  if (!pathSuffix.startsWith('/v1/')) return pathSuffix
  const stripped = pathSuffix.slice('/v1'.length)
  return WIRE_PROTOCOL_BY_PATH_SUFFIX[stripped] === undefined ? pathSuffix : stripped
}

/** Parses `/v1/bots/{agentBotId}{pathSuffix}[?query]` into its route parts. */
export function parseRelayRoute(pathname: string): RelayRoute | undefined {
  const queryIndex = pathname.indexOf('?')
  const path = queryIndex === -1 ? pathname : pathname.slice(0, queryIndex)
  const query = queryIndex === -1 ? undefined : pathname.slice(queryIndex)
  const match = /^\/v1\/bots\/([^/]+)(\/.*)?$/.exec(path)
  if (match === null || match[1] === undefined) return undefined
  return {
    agentBotId: decodeURIComponent(match[1]),
    pathSuffix: canonicalPathSuffix(match[2] ?? '/chat/completions'),
    ...(query === undefined ? {} : { query }),
  }
}

/** Resolve the wire protocol from a path suffix, or `undefined` when unknown. */
function wireProtocolOf(pathSuffix: string): string | undefined {
  return WIRE_PROTOCOL_BY_PATH_SUFFIX[pathSuffix]
}

/**
 * Extract every project-token marker from the supplied message texts in order.
 * @param texts - Message texts from the scanned conversation prefix.
 * @returns The parsed claims, in encounter order.
 */
export function extractProjectTokenClaims(texts: readonly string[]): ProjectTokenClaim[] {
  const claims: ProjectTokenClaim[] = []
  for (const text of texts) {
    PROJECT_TOKEN_MARKER_PATTERN.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PROJECT_TOKEN_MARKER_PATTERN.exec(text)) !== null) {
      const projectId = match[1]
      const botNo = match[2]
      const ts = Number(match[3])
      const sig = match[4]
      if (projectId === undefined || botNo === undefined || sig === undefined) continue
      if (!Number.isSafeInteger(ts)) continue
      claims.push({ projectId, botNo, ts, sig: sig.toLowerCase(), raw: match[0] })
    }
  }
  return claims
}

/** Options for verifying one parsed project-token claim. */
export interface ProjectTokenVerifyOptions {
  /** Routed bot ownership facts. */
  scope: ProjectBotScope
  /** Resolve local project enablement and the bot-auth key. */
  resolveProjectAuth: (projectId: string) => ProjectAuth | undefined
  /** Current time in epoch milliseconds; defaults to `Date.now()`. */
  now?: number
  /** Token lifetime in milliseconds; defaults to {@link DEFAULT_PROJECT_TOKEN_TTL_MS}. */
  ttlMs?: number
  /** Allowed clock skew in milliseconds; defaults to {@link DEFAULT_PROJECT_TOKEN_SKEW_MS}. */
  skewMs?: number
}

/** Result of verifying one project-token claim. */
export interface ProjectTokenVerification {
  /** Whether the claim is valid for the routed bot. */
  valid: boolean
  /** Project declared by a valid claim. */
  projectId?: string
  /** The exact marker text of a valid claim (used as the token registration key). */
  token?: string
  /** Machine-readable rejection code when invalid. */
  code?: ProjectTokenRejectionCode
  /** Secret-free diagnostic when invalid. */
  reason?: string
}

/**
 * Verify one parsed project-token claim: bot binding, key availability, time
 * window, and the HMAC over `<projectId>|<botNo>|<ts>`.
 * @param claim - Parsed marker claim.
 * @param options - Routed bot scope, project auth resolver, and token timing.
 * @returns The verification result with the declared project when valid.
 */
export function verifyProjectTokenClaim(
  claim: ProjectTokenClaim,
  options: ProjectTokenVerifyOptions,
): ProjectTokenVerification {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? DEFAULT_PROJECT_TOKEN_TTL_MS
  const skewMs = options.skewMs ?? DEFAULT_PROJECT_TOKEN_SKEW_MS
  const botNo = options.scope.no?.trim() ?? ''
  if (botNo.length === 0) return invalidProjectToken('bot identity number unavailable')
  if (claim.botNo !== botNo) return invalidProjectToken('token bot does not match routed bot')
  const botProjectId = options.scope.projectId?.trim() ?? ''
  if (botProjectId.length > 0 && claim.projectId !== botProjectId) {
    return invalidProjectToken('token project does not match bot project')
  }
  const auth = options.resolveProjectAuth(claim.projectId)
  const key = auth?.botAuthKey ?? (claim.projectId === '' ? DEFAULT_GLOBAL_BOT_AUTH_KEY : undefined)
  if (key === undefined || key.length === 0) {
    return invalidProjectToken('project auth key unavailable')
  }
  const age = now - claim.ts
  if (age > ttlMs + skewMs) return invalidProjectToken('token expired')
  if (age < -skewMs) return invalidProjectToken('token timestamp is in the future')
  const expected = createHmac('sha256', key)
    .update(`${claim.projectId}|${claim.botNo}|${claim.ts}`)
    .digest()
  const actual = Buffer.from(claim.sig, 'hex')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return invalidProjectToken('token signature mismatch')
  }
  return { valid: true, projectId: claim.projectId, token: claim.raw }
}

/** Build an invalid-token verification result. */
function invalidProjectToken(reason: string): ProjectTokenVerification {
  return { valid: false, code: 'project_token_invalid', reason }
}

/**
 * Whether the scanned messages carry the bot identity skill instructions that
 * tell the model to generate a project token, which earns the finite grace.
 */
function hasIdentitySkill(texts: readonly string[], botNo: string | undefined): boolean {
  const no = botNo?.trim().toLowerCase() ?? ''
  for (const text of texts) {
    if (text.includes('SEAGULL-BOT-AUTH')) return true
    if (no.length === 0) continue
    const lower = text.toLowerCase()
    if (lower.includes(`<skill_content name="bot-${no}"`) || lower.includes(`<skill_content name='bot-${no}'`)) return true
    if (lower.includes(`name: bot-${no}`)) return true
    if (text.includes('身份与工作入口') && lower.includes(`bot-${no}`)) return true
  }
  return false
}

/** Loopback LLM relay: forwards external-tool calls to the cloud Proxy. */
export class RockLlmRelay {
  private server: Server | undefined
  /** Persisted derived sessions + `botSessionAuth` token registration table. */
  private readonly store: RelayStore
  /** Project-token validation state per (agent bot id, session id). */
  private readonly sessionBindings = new Map<string, SessionBinding>()
  /** 指纹条目上限，避免长驻 relay 内存无限增长（FIFO 淘汰）。 */
  private static readonly MAX_DERIVED_FINGERPRINTS = 2000
  /** 单个指纹下保留的会话代数上限。 */
  private static readonly MAX_SESSIONS_PER_FINGERPRINT = 50
  /** Project-token binding entries cap, avoiding unbounded growth (FIFO eviction). */
  private static readonly MAX_SESSION_BINDINGS = 2000

  constructor(private readonly options: RockLlmRelayOptions) {
    this.store = options.store ?? new RelayStore()
  }

  /** Start listening and resolve with the bound port. */
  async start(): Promise<number> {
    await this.store.load()
    const server = createServer((req, res) => { void this.handle(req, res) })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(this.options.port, this.options.host, () => { resolve() })
    })
    const address = server.address()
    return typeof address === 'object' && address !== null ? address.port : this.options.port
  }

  /** Stop listening and wait for the server to close. */
  stop(): Promise<void> {
    return new Promise((resolve) => {
      const server = this.server
      if (server === undefined) {
        resolve()
        return
      }
      this.server = undefined
      server.close(() => { resolve() })
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      this.writeJson(res, 405, { error: { message: 'method not allowed' } })
      return
    }
    if (!this.authorized(req)) {
      this.writeJson(res, 401, { error: { message: 'invalid api key', type: 'invalid_request_error', code: 'invalid_api_key' } })
      return
    }
    const route = parseRelayRoute(req.url ?? '')
    if (route === undefined) {
      this.writeJson(res, 404, { error: { message: 'not found' } })
      return
    }
    const resolvedAgentBotId = this.resolveAgentBotId(route.agentBotId)
    if (resolvedAgentBotId === undefined) {
      this.writeJson(res, 404, { error: { message: 'unknown bot' } })
      return
    }
    route.agentBotId = resolvedAgentBotId
    const startedAt = new Date().toISOString()
    if (route.pathSuffix === '/mcp') {
      await this.handleMcp(req, res, route, startedAt)
      return
    }
    try {
      const info = relayModelInfo(await this.readBody(req))
      const fingerprintSessionId = info.fingerprint === undefined
        ? undefined
        : this.sessionForFingerprint(info.fingerprint, info.replyHash, info.messageCount)
      const sessionIds = this.sessionIds(req, info.sessionId, fingerprintSessionId)
      const gate = this.evaluateProjectTokenGate(route.agentBotId, info, sessionIds)
      if (!gate.allowed) {
        this.record(route, info, sessionIds, startedAt, gate.status, gate.code)
        this.writeJson(res, gate.status ?? 401, {
          type: 'error',
          error: {
            message: gate.message ?? 'project token required',
            type: 'authentication_error',
            code: gate.code,
          },
        })
        return
      }
      let upstream: Response
      try {
        upstream = await this.forward(
          route,
          info.mappedBody,
          this.sessionHeaders(req, info.sessionId, fingerprintSessionId),
          gate.projectId,
        )
      } catch (error) {
        this.record(route, info, sessionIds, startedAt, undefined, diagnosticOf(error))
        this.writeJson(res, 502, { error: { message: diagnosticOf(error) } })
        return
      }
      this.record(route, info, sessionIds, startedAt, upstream.status)
      await this.pipeResponse(res, upstream)
    } catch (error) {
      this.writeJson(res, 502, { error: { message: diagnosticOf(error) } })
    }
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let raw = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => { raw += chunk })
      req.on('end', () => { resolve(raw) })
      req.on('error', reject)
    })
  }

  /** Whether the inbound request presents the loopback bearer key (OpenAI `Authorization`, Anthropic `x-api-key`). */
  private authorized(req: IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.options.localKey}`
      || req.headers['x-api-key'] === this.options.localKey
  }

  /** Resolve a route key (agent bot id or 工号 `B0004`) to the cloud agent bot id. */
  private resolveAgentBotId(routeKey: string): string | undefined {
    const resolver = this.options.resolveAgentBotId
    return resolver === undefined ? routeKey : resolver(routeKey)
  }

  /**
   * Resolve the derived session id for a request. Once a session carries its
   * first assistant reply, match by (fingerprint, replyHash): that reply is
   * probabilistic, so two identical openings rarely share it. Before any reply
   * exists, fall back to the message-count watermark.
   * @param fingerprint - sha256 of the first user message plus the request model.
   * @param replyHash - sha256 of the first assistant reply, when the request carries one.
   * @param messageCount - number of messages/input items in this request.
   * @returns the derived session id for this request.
   */
  private sessionForFingerprint(fingerprint: string, replyHash: string | undefined, messageCount: number): string {
    const sessions = this.store.derivedSessions.get(fingerprint)
    if (replyHash !== undefined && sessions !== undefined) {
      const matched = sessions.find(session => session.replyHash === replyHash)
      if (matched !== undefined) {
        matched.maxMessageCount = messageCount + RESPONSE_MESSAGE_ESTIMATE
        return matched.sessionId
      }
      const pending = [...sessions].reverse().find(session => session.replyHash === undefined)
      if (pending !== undefined) {
        pending.replyHash = replyHash
        pending.maxMessageCount = messageCount + RESPONSE_MESSAGE_ESTIMATE
        return pending.sessionId
      }
    }
    if (replyHash === undefined) {
      const latest = sessions?.[sessions.length - 1]
      if (latest !== undefined && messageCount >= latest.maxMessageCount) {
        latest.maxMessageCount = messageCount + RESPONSE_MESSAGE_ESTIMATE
        return latest.sessionId
      }
    }
    return this.startDerivedSession(fingerprint, replyHash, messageCount)
  }

  /** Mint and cache one derived session for a fingerprint. */
  private startDerivedSession(fingerprint: string, replyHash: string | undefined, messageCount: number): string {
    const sessions = this.store.derivedSessions.get(fingerprint) ?? []
    const session: DerivedSession = {
      sessionId: `rock-relay-${randomUUID()}`,
      ...(replyHash === undefined ? {} : { replyHash }),
      maxMessageCount: messageCount + RESPONSE_MESSAGE_ESTIMATE,
      createdAt: Date.now(),
    }
    sessions.push(session)
    if (sessions.length > RockLlmRelay.MAX_SESSIONS_PER_FINGERPRINT) sessions.shift()
    this.store.derivedSessions.set(fingerprint, sessions)
    if (this.store.derivedSessions.size > RockLlmRelay.MAX_DERIVED_FINGERPRINTS) {
      const oldest = this.store.derivedSessions.keys().next().value
      if (oldest !== undefined) this.store.derivedSessions.delete(oldest)
    }
    this.persistNow()
    return session.sessionId
  }

  /**
   * Enforce the project token gate for one request: cache a validated session,
   * verify a presented marker, or grant the identity-skill grace for a project
   * bot that has not generated its token yet.
   */
  private evaluateProjectTokenGate(
    agentBotId: string,
    info: RelayModelInfo,
    sessionIds: SessionIds,
  ): ProjectGateResult {
    const scope = this.options.resolveBotScope?.(agentBotId)
    const scanLimit = Math.max(0, this.options.projectTokenScanMessages ?? DEFAULT_PROJECT_TOKEN_SCAN_MESSAGES)
    const texts = info.messageTexts.slice(0, scanLimit)
    const claims = extractProjectTokenClaims(texts)
    const botProjectId = scope?.projectId?.trim() ?? ''
    const isProjectBot = botProjectId.length > 0
    const sessionKey = sessionIds.rockSessionId ?? sessionIds.toolSessionId ?? 'anonymous'
    const bindingKey = `${agentBotId}\u0000${sessionKey}`
    const cached = this.sessionBindings.get(bindingKey)
    if (cached?.validated === true) {
      return { allowed: true, ...(cached.projectId === undefined ? {} : { projectId: cached.projectId }) }
    }
    if (claims.length > 0) {
      const verified = this.verifyProjectClaims(claims, scope)
      if (verified.valid && verified.projectId !== undefined) {
        this.rememberBinding(bindingKey, { validated: true, projectId: verified.projectId, pendingRequests: 0 })
        this.registerSessionAuth(verified, scope, sessionKey)
        return { allowed: true, projectId: verified.projectId }
      }
      return this.rejectProjectToken(verified.code ?? 'project_token_invalid')
    }
    if (!isProjectBot) return { allowed: true }
    if (!hasIdentitySkill(texts, scope?.no)) return this.rejectProjectToken('project_token_required')
    const grace = Math.max(0, this.options.projectTokenGraceRequests ?? DEFAULT_PROJECT_TOKEN_GRACE_REQUESTS)
    const pendingRequests = (cached?.pendingRequests ?? 0) + 1
    this.rememberBinding(bindingKey, { validated: false, pendingRequests })
    if (pendingRequests <= grace) return { allowed: true }
    return this.rejectProjectToken('project_token_required')
  }

  /** Verify candidate claims against the routed bot and project auth store; first valid claim wins. */
  private verifyProjectClaims(claims: readonly ProjectTokenClaim[], scope: ProjectBotScope | undefined): ProjectTokenVerification {
    const resolveProjectAuth = this.options.resolveProjectAuth
    let firstFailure: ProjectTokenVerification | undefined
    for (const claim of claims) {
      if (resolveProjectAuth === undefined) {
        firstFailure ??= { valid: false, code: 'project_token_invalid', reason: 'project auth resolver unavailable' }
        continue
      }
      const result = verifyProjectTokenClaim(claim, {
        scope: scope ?? {},
        resolveProjectAuth,
        ...(this.options.projectTokenTtlMs === undefined ? {} : { ttlMs: this.options.projectTokenTtlMs }),
        ...(this.options.projectTokenSkewMs === undefined ? {} : { skewMs: this.options.projectTokenSkewMs }),
      })
      if (result.valid) return result
      firstFailure ??= result
    }
    return firstFailure ?? { valid: false, code: 'project_token_invalid', reason: 'no valid project token' }
  }

  /** Build a protocol-compatible rejection for one project token failure. */
  private rejectProjectToken(code: ProjectTokenRejectionCode): ProjectGateResult {
    const message = code === 'project_token_required'
      ? 'project bot requires a valid project token in the conversation context'
      : 'project token is invalid or expired'
    return { allowed: false, code, status: 401, message }
  }

  /** Store one session binding, evicting the oldest entry past the cap. */
  private rememberBinding(key: string, binding: SessionBinding): void {
    this.sessionBindings.set(key, binding)
    if (this.sessionBindings.size > RockLlmRelay.MAX_SESSION_BINDINGS) {
      const oldest = this.sessionBindings.keys().next().value
      if (oldest !== undefined) this.sessionBindings.delete(oldest)
    }
  }

  /** Register a verified token so the MCP path can admit tool calls for this session. */
  private registerSessionAuth(
    verified: ProjectTokenVerification,
    scope: ProjectBotScope | undefined,
    sessionKey: string,
  ): void {
    const token = verified.token
    if (token === undefined) return
    const projectId = verified.projectId ?? ''
    this.store.registerSessionAuth(token, {
      sessionId: sessionKey,
      botNo: scope?.no?.trim() ?? '',
      projectId,
      createTs: Date.now(),
      isProjectAuthValidated: projectId.length > 0,
    })
    this.persistNow()
  }

  /** Persist the store best-effort, reporting failures through the plugin hook. */
  private persistNow(): void {
    void this.store.persist().catch((error: unknown) => {
      this.options.onPersistError?.(error)
    })
  }

  /** Forward one MCP JSON-RPC request verbatim to the cloud MCP endpoint. */
  private async forwardMcp(route: RelayRoute, rawBody: string): Promise<Response> {
    const url = `${this.options.cloudBaseUrl.replace(/\/$/, '')}/api/v1/mcp`
    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set(PROVENANCE_HEADERS.agentBotId, route.agentBotId)
    headers.set(PROVENANCE_HEADERS.connectorClientId, this.options.connectorClientId)
    headers.set(PROVENANCE_HEADERS.relayed, 'true')
    headers.set(PROVENANCE_HEADERS.llmSource, 'llm-relay')
    const employeeId = this.options.resolveEmployeeId(route.agentBotId)
    if (employeeId !== undefined) headers.set(PROVENANCE_HEADERS.employeeId, employeeId)
    const connectorKey = this.options.resolveConnectorKey?.()
    if (connectorKey !== undefined && connectorKey !== '') headers.set('authorization', `Bearer ${connectorKey}`)

    const doForward = this.options.forward ?? ((target: string, init: RequestInit) => fetch(target, init))
    return doForward(url, { method: 'POST', headers, body: rawBody })
  }

  /**
   * Handle one `/mcp` relay request: admit `tools/call` only when the presented
   * `botSessionAuth` is registered, then forward the body unchanged.
   */
  private async handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    route: RelayRoute,
    startedAt: string,
  ): Promise<void> {
    const rawBody = await this.readBody(req)
    const info: RelayModelInfo = { messageCount: 0, messageTexts: [], mappedBody: rawBody }
    let record: Record<string, unknown> | undefined
    try {
      const parsed: unknown = JSON.parse(rawBody)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) record = parsed as Record<string, unknown>
    } catch {
      // Fall through with `record` undefined and reject below.
    }
    if (record?.method === 'tools/call') {
      const params = (record.params ?? {}) as Record<string, unknown>
      const args = (params.arguments ?? {}) as Record<string, unknown>
      const token = typeof args.botSessionAuth === 'string' && args.botSessionAuth.length > 0 ? args.botSessionAuth : undefined
      const entry = token === undefined ? undefined : this.store.lookupSessionAuth(token)
      if (entry === undefined) {
        this.record(route, info, this.sessionIds(req), startedAt, 403, 'bot_session_auth_required')
        this.writeJson(res, 403, {
          type: 'error',
          error: {
            message: 'MCP tool call requires a registered botSessionAuth',
            type: 'authentication_error',
            code: 'bot_session_auth_required',
          },
        })
        return
      }
    }
    let upstream: Response
    try {
      upstream = await this.forwardMcp(route, rawBody)
    } catch (error) {
      this.record(route, info, this.sessionIds(req), startedAt, undefined, diagnosticOf(error))
      this.writeJson(res, 502, { error: { message: diagnosticOf(error) } })
      return
    }
    this.record(route, info, this.sessionIds(req), startedAt, upstream.status)
    await this.pipeResponse(res, upstream)
  }

  private async forward(
    route: RelayRoute,
    mappedBody: string,
    sessionHeaders: Record<string, string>,
    projectId?: string,
  ): Promise<Response> {
    const url = `${this.options.cloudBaseUrl.replace(/\/$/, '')}/v1/bots/${route.agentBotId}${route.pathSuffix}${route.query ?? ''}`
    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set(PROVENANCE_HEADERS.agentBotId, route.agentBotId)
    headers.set(PROVENANCE_HEADERS.connectorClientId, this.options.connectorClientId)
    headers.set(PROVENANCE_HEADERS.relayed, 'true')
    headers.set(PROVENANCE_HEADERS.llmSource, 'llm-relay')
    const employeeId = this.options.resolveEmployeeId(route.agentBotId)
    if (employeeId !== undefined) headers.set(PROVENANCE_HEADERS.employeeId, employeeId)
    const connectorKey = this.options.resolveConnectorKey?.()
    if (connectorKey !== undefined && connectorKey !== '') headers.set('authorization', `Bearer ${connectorKey}`)
    for (const [name, value] of Object.entries(sessionHeaders)) headers.set(name, value)
    if (projectId !== undefined && projectId !== '') headers.set(PROVENANCE_HEADERS.projectId, projectId)

    const doForward = this.options.forward ?? ((target: string, init: RequestInit) => fetch(target, init))
    return doForward(url, { method: 'POST', headers, body: mappedBody })
  }

  /** Extract the two session ids the inbound request may carry, opportunistically. */
  private sessionIds(req: IncomingMessage, bodySessionId?: string, fingerprintSessionId?: string): SessionIds {
    const header = (name: string): string | undefined => {
      const value = req.headers[name]
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    }
    // Rock/父会话 id 优先取 `x-rock-session-id` header；执行器不携带时回退到请求指纹派生的稳定 id。
    const rockSessionId = header(PROVENANCE_HEADERS.sessionId) ?? fingerprintSessionId
    // 工具/外部执行器会话 id：header 优先，body.sessionId 兜底（DSH/Codex/OpenCode 常只带 body.sessionId）。
    const toolSessionId = header('x-session-id') ?? header('x-conversation-id') ?? bodySessionId
    return {
      ...(rockSessionId === undefined ? {} : { rockSessionId }),
      ...(toolSessionId === undefined ? {} : { toolSessionId }),
    }
  }

  /** Extract the inbound session headers to forward verbatim to the cloud Proxy. */
  private sessionHeaders(req: IncomingMessage, bodySessionId?: string, fingerprintSessionId?: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const name of SESSION_HEADER_NAMES) {
      const value = req.headers[name]
      if (typeof value === 'string' && value.trim() !== '') out[name] = value.trim()
    }
    // 执行器不携带 x-rock-session-id 时，用请求指纹派生的稳定 id 兜底，
    // 让云端 llm_logs 能按会话归并（由 relay 计算，不改执行器）。
    if (out['x-rock-session-id'] === undefined && fingerprintSessionId !== undefined && fingerprintSessionId !== '') {
      out['x-rock-session-id'] = fingerprintSessionId
    }
    // 兜底：外部执行器常只带 body.sessionId（不带 x-session-id header），
    // 把它填进 x-session-id，让云端 llm-proxy 能承接工具会话 id 归并 session。
    if (out['x-session-id'] === undefined && bodySessionId !== undefined && bodySessionId !== '') {
      out['x-session-id'] = bodySessionId
    }
    return out
  }

  /** Emit one forwarding attempt through the plugin's `onForward` hook, if present. */
  private record(
    route: RelayRoute,
    info: RelayModelInfo,
    sessionIds: SessionIds,
    startedAt: string,
    status?: number,
    error?: string,
  ): void {
    const wireProtocol = wireProtocolOf(route.pathSuffix)
    this.options.onForward?.({
      timestamp: new Date().toISOString(),
      startedAt,
      durationMs: Date.now() - Date.parse(startedAt),
      agentBotId: route.agentBotId,
      pathSuffix: route.pathSuffix,
      ...(wireProtocol === undefined ? {} : { wireProtocol }),
      ...(sessionIds.rockSessionId === undefined ? {} : { rockSessionId: sessionIds.rockSessionId }),
      ...(sessionIds.toolSessionId === undefined ? {} : { toolSessionId: sessionIds.toolSessionId }),
      ...(info.requestModel === undefined ? {} : { requestModel: info.requestModel }),
      ...(info.replyHash === undefined ? {} : { replyHash: info.replyHash }),
      mappedModel: RELAY_MODEL,
      messageCount: info.messageCount,
      ...(status === undefined ? {} : { status }),
      ...(error === undefined ? {} : { error }),
    })
  }

  private async pipeResponse(res: ServerResponse, upstream: Response): Promise<void> {
    res.statusCode = upstream.status
    const contentType = upstream.headers.get('content-type')
    if (contentType !== null) res.setHeader('content-type', contentType)
    res.flushHeaders()
    if (upstream.body === null) {
      res.end()
      return
    }
    const reader = upstream.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
      res.end()
    } finally {
      reader.releaseLock()
    }
  }

  private writeJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) {
      res.end()
      return
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
}

/** A safe, secret-free diagnostic for an unknown thrown value. */
function diagnosticOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown error'
}

/** The placeholder model id the relay stamps so Seagull routes by bot binding, not the caller's model. */
const RELAY_MODEL = 'seagull-relay'

/** Parsed inbound body: the original fields the relay logs plus the body it forwards. */
interface RelayModelInfo {
  requestModel?: string
  sessionId?: string
  /** 首条 user message + 请求模型的 sha256 指纹。 */
  fingerprint?: string
  /** 首条 assistant 回复的 sha256；会话有回复后用它做二级匹配。 */
  replyHash?: string
  /** 请求携带的消息/输入条目数。 */
  messageCount: number
  /** Ordered message texts (system + conversation items) scanned by the project token gate. */
  messageTexts: string[]
  mappedBody: string
}

/** Opportunistically extracted session ids from an inbound request. */
interface SessionIds {
  rockSessionId?: string
  toolSessionId?: string
}

/** Result of the project token gate for one request. */
interface ProjectGateResult {
  allowed: boolean
  projectId?: string
  code?: ProjectTokenRejectionCode
  status?: number
  message?: string
}

/** Collect text fragments from one content value, including nested tool results. */
function collectTextFragments(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectTextFragments(entry, out)
    return
  }
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  if (typeof record.text === 'string') out.push(record.text)
  if (record.content !== undefined) collectTextFragments(record.content, out)
  if (record.output !== undefined) collectTextFragments(record.output, out)
}

/**
 * Ordered texts of the system prompt and conversation items across
 * chat-completions (`messages`), Anthropic (`system`/`messages`), and
 * responses (`input` text and tool results) bodies.
 */
function messageTextsOf(body: Record<string, unknown>): string[] {
  const texts: string[] = []
  if (body.system !== undefined) {
    const systemParts: string[] = []
    collectTextFragments(body.system, systemParts)
    const systemText = systemParts.join('\n').trim()
    if (systemText.length > 0) texts.push(systemText)
  }
  const addItem = (item: unknown): void => {
    const parts: string[] = []
    if (typeof item === 'string') {
      parts.push(item)
    } else if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>
      if (record.content !== undefined) collectTextFragments(record.content, parts)
      if (record.output !== undefined) collectTextFragments(record.output, parts)
      if (typeof record.text === 'string') parts.push(record.text)
    }
    const text = parts.join('\n').trim()
    if (text.length > 0) texts.push(text)
  }
  if (Array.isArray(body.messages)) {
    for (const item of body.messages) addItem(item)
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) addItem(item)
  }
  return texts
}

/** Concatenate the text of one message content value (string or content blocks). */
function textOfContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (typeof part === 'object' && part !== null) {
      const record = part as Record<string, unknown>
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

/**
 * Extract the first user message text across chat-completions / responses / anthropic bodies.
 * @param body - the parsed request body.
 * @returns the trimmed text of the first user message, or `undefined` when absent.
 */
function firstUserText(body: Record<string, unknown>): string | undefined {
  const items: unknown[] = []
  if (Array.isArray(body.messages)) items.push(...(body.messages as unknown[]))
  if (Array.isArray(body.input)) items.push(...(body.input as unknown[]))
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (record.role !== 'user') continue
    const text = textOfContent(record.content)
    if (text !== undefined && text.trim() !== '') return text.trim()
  }
  return undefined
}

/**
 * Extract the first assistant message text (the LLM's first reply). A session's
 * later requests carry that reply in their history, so the relay can hash it
 * from the request instead of parsing the streamed response.
 * @param body - the parsed request body.
 * @returns the trimmed first assistant text, or `undefined` when there is none.
 */
function firstAssistantText(body: Record<string, unknown>): string | undefined {
  const items: unknown[] = []
  if (Array.isArray(body.messages)) items.push(...(body.messages as unknown[]))
  if (Array.isArray(body.input)) items.push(...(body.input as unknown[]))
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (record.role !== 'assistant') continue
    const text = textOfContent(record.content)
    if (text !== undefined && text.trim() !== '') return text.trim()
  }
  return undefined
}

/** sha256 of the first assistant reply, or `undefined` when the request has no reply yet. */
function replyHashOf(body: Record<string, unknown>): string | undefined {
  const text = firstAssistantText(body)
  if (text === undefined) return undefined
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Stable content fingerprint of the request: sha256 of the first user message
 * plus the requested model. That combination is identical across every request
 * in one session, so the hash stays stable and lets the relay group requests
 * whose executor sends no session id.
 * @param body - the parsed request body.
 * @param model - the original request `model` (before the relay placeholder).
 * @returns the hex fingerprint, or `undefined` when the body has no user message.
 */
function fingerprintOf(body: Record<string, unknown>, model: string | undefined): string | undefined {
  const text = firstUserText(body)
  if (text === undefined) return undefined
  return createHash('sha256').update(`${text}\n${model ?? ''}`).digest('hex')
}

/** Count the request's message/input items (one of the two is present per API). */
function messageCountOf(body: Record<string, unknown>): number {
  const messages = Array.isArray(body.messages) ? body.messages.length : 0
  const input = Array.isArray(body.input) ? body.input.length : 0
  return Math.max(messages, input)
}

/** Parse the body, capture the original `model`/`sessionId`/fingerprint, and stamp `model` with {@link RELAY_MODEL}. */
function relayModelInfo(body: string): RelayModelInfo {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { messageCount: 0, messageTexts: [], mappedBody: body }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { messageCount: 0, messageTexts: [], mappedBody: body }
  }
  const record = parsed as Record<string, unknown>
  const requestModel = typeof record.model === 'string' ? record.model : undefined
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
  const fingerprint = fingerprintOf(record, requestModel)
  const replyHash = replyHashOf(record)
  const messageCount = messageCountOf(record)
  record.model = RELAY_MODEL
  return {
    ...(requestModel === undefined ? {} : { requestModel }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(replyHash === undefined ? {} : { replyHash }),
    messageCount,
    messageTexts: messageTextsOf(record),
    mappedBody: JSON.stringify(parsed),
  }
}
