/**
 * OpenAI-compatible loopback relay for Rock ConnectorClient. External tools
 * (Codex/Pi) point their base_url at `/v1/bots/{agentBotId}`, so the relay can
 * resolve the agent bot from the path, stamp the forwarded request with Rock
 * provenance (D-034), and stream the cloud LLM Proxy response back.
 *
 * @module @ytpo-ai/rock-llm-relay/relay
 */
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { PROVENANCE_HEADERS, type RelayRoute, type RockLlmRelayOptions } from './types.ts'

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

/** Loopback LLM relay: forwards external-tool calls to the cloud Proxy. */
export class RockLlmRelay {
  private server: Server | undefined
  /** 请求内容指纹 → 派生会话列表（一个指纹下可有多代会话；首次出现记录创建时间）。 */
  private readonly derivedSessions = new Map<string, DerivedSession[]>()
  /** 指纹条目上限，避免长驻 relay 内存无限增长（FIFO 淘汰）。 */
  private static readonly MAX_DERIVED_FINGERPRINTS = 2000
  /** 单个指纹下保留的会话代数上限。 */
  private static readonly MAX_SESSIONS_PER_FINGERPRINT = 50

  constructor(private readonly options: RockLlmRelayOptions) {}

  /** Start listening and resolve with the bound port. */
  async start(): Promise<number> {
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
    try {
      const info = relayModelInfo(await this.readBody(req))
      const fingerprintSessionId = info.fingerprint === undefined
        ? undefined
        : this.sessionForFingerprint(info.fingerprint, info.replyHash, info.messageCount)
      const sessionIds = this.sessionIds(req, info.sessionId, fingerprintSessionId)
      let upstream: Response
      try {
        upstream = await this.forward(route, info.mappedBody, this.sessionHeaders(req, info.sessionId, fingerprintSessionId))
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
    const sessions = this.derivedSessions.get(fingerprint)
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
    const sessions = this.derivedSessions.get(fingerprint) ?? []
    const session: DerivedSession = {
      sessionId: `rock-relay-${randomUUID()}`,
      ...(replyHash === undefined ? {} : { replyHash }),
      maxMessageCount: messageCount + RESPONSE_MESSAGE_ESTIMATE,
      createdAt: Date.now(),
    }
    sessions.push(session)
    if (sessions.length > RockLlmRelay.MAX_SESSIONS_PER_FINGERPRINT) sessions.shift()
    this.derivedSessions.set(fingerprint, sessions)
    if (this.derivedSessions.size > RockLlmRelay.MAX_DERIVED_FINGERPRINTS) {
      const oldest = this.derivedSessions.keys().next().value
      if (oldest !== undefined) this.derivedSessions.delete(oldest)
    }
    return session.sessionId
  }

  private async forward(route: RelayRoute, mappedBody: string, sessionHeaders: Record<string, string>): Promise<Response> {
    // A relayed request follows the employee's onboarding base URL at request
    // time, so the LLM call lands on the same gateway the employee connected to.
    // This mirrors `cloud-llm-adapter`'s `resolveBaseUrl`; an unresolved value
    // falls back to the configured `cloudBaseUrl`.
    const baseUrl = this.options.resolveCloudBaseUrl?.() ?? this.options.cloudBaseUrl
    // No gateway to forward to (onboarding not completed): fail loud instead of
    // building a relative URL that `fetch` cannot parse.
    if (baseUrl === '') throw new Error('no cloud base URL: complete onboarding first')
    const url = `${baseUrl.replace(/\/$/, '')}/v1/bots/${route.agentBotId}${route.pathSuffix}${route.query ?? ''}`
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
  mappedBody: string
}

/** Opportunistically extracted session ids from an inbound request. */
interface SessionIds {
  rockSessionId?: string
  toolSessionId?: string
}

/** Cache entry for one fingerprint-derived session. */
interface DerivedSession {
  sessionId: string
  /** 首条 assistant 回复的 sha256；有值后按 (fingerprint, replyHash) 匹配。 */
  replyHash?: string
  maxMessageCount: number
  createdAt: number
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
    return { messageCount: 0, mappedBody: body }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { messageCount: 0, mappedBody: body }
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
    mappedBody: JSON.stringify(parsed),
  }
}
