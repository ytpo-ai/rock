/**
 * Rock LLM relay vocabulary: the provenance header names (D-034) and the
 * resolved connection facts shared between the relay server and the plugin.
 */

import type { RelayStore } from './store.ts'

/** HTTP header names the relay stamps onto every forwarded request. */
export const PROVENANCE_HEADERS = {
  agentBotId: 'x-seagull-agent-bot-id',
  employeeId: 'x-seagull-employee-id',
  connectorClientId: 'x-seagull-connector-client-id',
  relayed: 'x-seagull-relayed',
  projectId: 'x-seagull-project-id',
  sessionId: 'x-rock-session-id',
  llmSource: 'x-rock-llm-source',
} as const

/** Resolved configuration for the relay server. */
export interface RockLlmRelayOptions {
  /** Loopback bind host (default `127.0.0.1`). */
  host: string
  /** Loopback bind port. */
  port: number
  /** Local inbound bearer key required on every request; distinct from the cloud connector key. */
  localKey: string
  /** Seagull cloud LLM Proxy origin; the relay appends `/v1/bots/{agentBotId}<path-suffix>`. */
  cloudBaseUrl: string
  /** Resolve the cloud base URL at request time; undefined falls back to `cloudBaseUrl`. */
  resolveCloudBaseUrl?: () => string | undefined
  /** Resolve the connector key presented as the cloud Bearer (D-034/REQ-013). */
  resolveConnectorKey?: () => string | undefined
  /** Rock instance identity stamped as `x-seagull-connector-client-id`. */
  connectorClientId: string
  /** Resolve the claiming employee for one agent bot, or `undefined`. */
  resolveEmployeeId: (agentBotId: string) => string | undefined
  /** Resolve a route key (agent bot id or 工号 `B0004`) to the cloud agent bot id, or `undefined` when unknown. */
  resolveAgentBotId?: (routeKey: string) => string | undefined
  /** Resolve the routed bot's owning project and number for the project token gate. */
  resolveBotScope?: (agentBotId: string) => ProjectBotScope | undefined
  /** Resolve the project bot-auth key used for token verification (independent of enable/disable). */
  resolveProjectAuth?: (projectId: string) => ProjectAuth | undefined
  /** Project token time-to-live in milliseconds (default 24h). */
  projectTokenTtlMs?: number
  /** Clock skew allowed when checking token timestamps (default 5min). */
  projectTokenSkewMs?: number
  /** Leading conversation messages scanned for a token marker (default 10). */
  projectTokenScanMessages?: number
  /** Requests a project bot may make before presenting a token when its identity skill is present (default 3). */
  projectTokenGraceRequests?: number
  /** Forward transport, injectable for tests. */
  forward?: (url: string, init: RequestInit) => Promise<Response>
  /** Record one forwarding attempt (success or failure); the plugin enriches and persists it. */
  onForward?: (log: RelayForwardLog) => void
  /** Persistence for derived sessions and the `botSessionAuth` registration table; defaults to in-memory only. */
  store?: RelayStore
  /** Report a persistence failure (best-effort); defaults to silent. */
  onPersistError?: (error: unknown) => void
}

/** Host-side facts the relay exposes to other plugins (the bot-manager drawer). */
export interface RockLlmRelayFacts {
  /** Loopback bind host. */
  host: string
  /** Actual bound port. */
  port: number
  /** Loopback origin, e.g. `http://127.0.0.1:4090`. */
  baseUrl: string
  /** Local inbound bearer key (distinct from the cloud connector key). */
  apiKey: string
}

/** One parsed relay route: `/v1/bots/{agentBotId}{pathSuffix}[?query]`. */
export interface RelayRoute {
  agentBotId: string
  /** Canonical path suffix without the query string, e.g. `/messages`. */
  pathSuffix: string
  /** Raw query string including the leading `?`, or `undefined` when absent. */
  query?: string
}

/** Bot ownership facts resolved from identity claims for the project token gate. */
export interface ProjectBotScope {
  /** Owning project id; absent or empty means a global bot. */
  projectId?: string
  /** Bot number (工号, e.g. B0005). */
  no?: string
}

/** Local project bot-auth key used to verify project tokens. */
export interface ProjectAuth {
  /** Project id (Mongo ObjectId hex). */
  projectId: string
  /** Whether the project file is written (informational; not an auth gate). */
  enabled: boolean
  /** Project bot-auth root key; present whenever the file or synced key is readable. */
  botAuthKey?: string
}

/** One parsed `[SEAGULL-BOT-AUTH v1 ...]` marker from the conversation context. */
export interface ProjectTokenClaim {
  /** Project id the token was issued for; empty for a global bot. */
  projectId: string
  /** Bot number (工号) the token was issued for. */
  botNo: string
  /** Agent/executor name (e.g. `dsh`) the token was issued for; empty when the token omitted `--agent-name`. */
  agentName: string
  /** Agent session id bound into the token; empty when the token omitted `--session-id`. */
  sessionId: string
  /** Issue timestamp in epoch milliseconds. */
  ts: number
  /** Lowercase hex HMAC-SHA256 signature. */
  sig: string
  /** The exact marker text (used as the token registration key). */
  raw: string
}

/** Rejection code returned by the project token gate and stored in the forward log. */
export type ProjectTokenRejectionCode = 'project_token_required' | 'project_token_invalid'

/** Cached project-token validation state for one (session id, agent bot id). */
export interface SessionBinding {
  /** Whether a valid token has already been accepted for this session. */
  validated: boolean
  /** Project the accepted token was issued for. */
  projectId?: string
  /** Agent session id bound by the accepted token (empty when the token omitted `--session-id`). */
  sessionId?: string
  /** Grace requests consumed while the project bot has not presented a token yet. */
  pendingRequests: number
}

/** One fingerprint-derived session persisted across relay restarts. */
export interface DerivedSession {
  /** Derived session id (`rock-relay-<uuid>`). */
  sessionId: string
  /** sha256 of the first assistant tool_use block; set once a session has a tool call. */
  toolUseHash?: string
  /** Highest message count observed for the session; the next-generation watermark. */
  maxMessageCount: number
  /** Epoch-millisecond timestamp of first derivation. */
  createdAt: number
}

/** How a registered `botSessionAuth` token was discovered by the relay. */
export type TokenSource = 'mcp' | 'messages'

/** One registered `botSessionAuth` token → session mapping (the token is the map key). */
export interface SessionAuthEntry {
  /** The agent session id bound into the token (empty when the token omitted `--session-id`). */
  sessionId: string
  /** Rock/relay session id bound by the register tool; absent on entries written by older relays. */
  rockSessionId?: string
  /** Bot number (工号) the token was issued for. */
  botNo: string
  /** Project the token was issued for; empty for a global bot. */
  projectId: string
  /** Epoch-millisecond registration timestamp. */
  createTs: number
  /** Where the token was discovered: the MCP register tool (`mcp`) or the LLM message scan (`messages`). */
  tokenFrom: TokenSource
}

/** One session-info entry keyed by the relay's `rock-session-id` (LLM path lookup). */
export interface SessionInfoEntry {
  /** The agent session id bound into the token (empty when the token omitted `--session-id`). */
  sessionId: string
  /** Bot number (工号) the token was issued for. */
  botNo: string
  /** Project the token was issued for; empty for a global bot. */
  projectId: string
  /** Epoch-millisecond registration timestamp. */
  createTs: number
  /** Whether the token was verified against a real project bot-auth key (false for the global default key). */
  isProjectAuthValidated: boolean
}

/** One recorded LLM-relay forwarding attempt. */
export interface RelayForwardLog {
  /** ISO-8601 timestamp of forward completion. */
  timestamp: string
  /** ISO-8601 timestamp of request arrival, before forwarding. */
  startedAt?: string
  /** Elapsed milliseconds from request arrival to forward completion. */
  durationMs?: number
  /** Resolved agent bot id from `/v1/bots/{agentBotId}`. */
  agentBotId: string
  /** Human-readable bot name resolved from the identity claim, when available. */
  botName?: string
  /** Execution backend the bot binds to (codex/pi/dsh/acp/…), when bound. */
  toolType?: string
  /** Path suffix, e.g. `/chat/completions` or `/responses`. */
  pathSuffix: string
  /** Wire protocol inferred from the path suffix (`anthropic-messages` / `openai-responses` / `chat-completions`). */
  wireProtocol?: string
  /** Rock/DSH session id: `x-rock-session-id` header, else a request fingerprint derived by the relay. */
  rockSessionId?: string
  /** The external tool's own session identifier, when it presents one. */
  toolSessionId?: string
  /** The original `model` field from the inbound request body (before mapping). */
  requestModel?: string
  /** Number of messages/input items the inbound request carried; distinguishes a new same-input session. */
  messageCount?: number
  /** sha256 of the first assistant tool_use block; the secondary session key once a tool call exists. */
  toolUseHash?: string
  /** The model id the relay stamps onto the forwarded body (`seagull-relay`). */
  mappedModel: string
  /** The bot's bound model resolved from the seat claim, when available. */
  boundModel?: string
  /** Upstream HTTP status when forwarding completed. */
  status?: number
  /** Safe failure diagnostic when the forward failed. */
  error?: string
}
