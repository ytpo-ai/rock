/**
 * Rock local bot vocabulary: one locally-defined agent bot on the employee
 * workbench. A custom bot names its own upstream LLM (official
 * OpenAI-compatible provider + apiKey reference) and its execution backend,
 * independent of the Seagull seat-claim model.
 *
 * @module @ytpo-ai/rock-bot-manager/types
 */

/** Local execution backend a bot delegates to through `tool-subagent` (e.g. codex / pi / dsh / acp / claude-code). */
export type ToolType = string

/** API protocol a custom bot declares for its upstream LLM route. */
export type ApiProtocol = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini'

/** Wire protocol an external tool uses to reach the loopback relay (`/chat/completions` / `/responses` / `/messages`). */
export type WireProtocol = 'chat-completions' | 'openai-responses' | 'anthropic-messages'

/** Model input modality a custom bot accepts. */
export type BotInputType = 'text' | 'image'

/** One reasoning-effort mapping row: the level name shown in the UI and the API parameter value sent upstream. */
export interface BotReasoningLevel {
  /** Level name shown in the UI (e.g. `off`, `low`, `high`). */
  level: string
  /** Value sent to the API (e.g. `'low'`, `0`, or `1024`). */
  value: string | number
}

/** Reasoning-effort configuration for a custom bot's model. */
export interface BotReasoning {
  /** Whether the model exposes reasoning-effort levels. */
  enabled: boolean
  /** Ordered level → value mapping; empty when {@link enabled} is false. */
  levels: BotReasoningLevel[]
}

/** Upstream LLM route for one custom bot. */
export interface BotLlm {
  /** Provider id: the DSH provider route id and the checklist's Provider ID. */
  provider: string
  /** Provider display name; falls back to {@link provider} when absent. */
  name?: string
  /** API endpoint origin, without the protocol-specific path suffix. */
  baseUrl?: string
  /** API protocol; defaults to OpenAI Chat Completions when absent. */
  protocol?: ApiProtocol
  /** Credential reference; retained for compatibility with the earlier seam. */
  apiKeyRef?: string
  /** Raw provider API key the user entered; persisted in plaintext by explicit product choice, never logged. */
  apiKey?: string
  /** Model id passed to the provider. */
  model: string
  /** Model display name; falls back to {@link model} when absent. */
  modelName?: string
  /** Total context-window token limit, used to time auto-compaction. */
  contextWindow?: number
  /** Single-reply max output token limit. */
  maxOutputTokens?: number
  /** Input modalities the model accepts. */
  inputTypes?: BotInputType[]
  /** Reasoning-effort mapping; absent when the model exposes none. */
  reasoning?: BotReasoning
}

/** Execution backend binding for one custom bot. */
export interface BotTool {
  /** Subagent provider the delegator forwards to. */
  toolType: ToolType
}

/**
 * One locally-defined agent bot (the `BotDefinition` domain record). A bot is
 * stored unbound: no execution backend is implied until the user binds one.
 */
export interface BotDefinition {
  /** Stable local bot id, also used as the agent-loop entry id. */
  id: string
  /** Human-readable display name. */
  name: string
  /** Optional role/persona label; free text for local bots. */
  role?: string
  /** Upstream LLM route. */
  llm: BotLlm
  /** Execution backend binding; absent means unbound. */
  tool?: BotTool
}

/** A full-bot create payload; the id is optional (falls back to the name). */
export type BotInput = Omit<BotDefinition, 'id'> & { id?: string }

/** Where a managed bot comes from in the unified panel (D-036). */
export type BotSource = 'claimed' | 'local' | 'assistant'

/** Dedicated-assistant control state (MCP tools + auto-assign toggles, PLAN-0308). */
export interface AssistantControlState {
  /** Whether the assistant's Seagull MCP tools are mounted into its sessions. */
  mcpEnabled: boolean
  /** Whether the orchestration poller auto-dispatches pending/bot-completed tasks. */
  autoAssignEnabled: boolean
}

/** One unified bot row the management panel renders, regardless of source. */
export interface BotRow {
  /** Stable bot id (agent bot id for claimed/assistant, local id for local). */
  id: string
  /** Human-readable display name. */
  name: string
  /** bot 工号（如 B0004）：稳定身份键，仅 cloud bot 有。 */
  no?: string
  /** Role/persona label: Seagull role for cloud bots, free text for local bots. */
  role?: string
  /** Bot source driving the edit/delete permissions (D-036). */
  source: BotSource
  /** Upstream LLM route; cloud bots carry it once the claim/assistant projects the model. */
  llm?: BotLlm
  /** Raw model id bound on Seagull (cloud bots only); drives model-change detection against the deployed model. */
  modelId?: string
  /** Current execution-backend binding; absent means the bot is unbound. */
  tool?: BotTool
  /** Whether the binding may be edited. */
  canRebind: boolean
  /** Whether the bot may be removed. */
  canDelete: boolean
  /** Whether the bot has an active (non-terminal) cloud task. */
  active: boolean
  /** Owning project id; absent means a global (project-less) bot. */
  projectId?: string
  /** Resolved project display name; absent for global bots or when the list is unsynced. */
  projectName?: string
  /** Wire protocols the bound channel supports (cloud bots only). */
  supportedProtocols?: string[]
}

/** Display summary of a cloud-sourced bot's upstream LLM route. */
export interface BotModelInfo {
  /** Provider route id. */
  provider?: string
  /** Model id passed to the provider. */
  model?: string
  /** Human-readable model name. */
  name?: string
  /** Wire protocols the bound channel supports (anthropic-messages / openai-responses / chat-completions). */
  supportedProtocols?: string[]
  /** bot 默认推理等级（云端 `agent.model.reasoning`，effort 档位，如 none/minimal/low/medium/high/xhigh）。 */
  reasoning?: { enabled: boolean; effort?: string; verbosity?: string }
}

/** Structured outcome of a card's "test" action against a bot's bound tool. */
export interface BotTestResult {
  /** Whether the bound tool answered the smoke-test prompt. */
  ok: boolean
  /** The tool type that was invoked. */
  toolType: string
  /** The tool's answer, on success. */
  answer?: string
  /** A safe failure diagnostic, on failure. */
  error?: string
}

/** Live progress of one bot debug run. */
export interface BotDebugProgress {
  /** Total delegation steps expected (fixed 1). */
  total: number
  /** Number of delegation steps completed. */
  detected: number
  /** The bound execution backend currently being delegated to. */
  current?: string
  /** Number of tool calls observed. */
  steps: number
}

/** Current per-bot debug run state exposed to the panel. */
export interface BotDebugState {
  /** Whether a debug run is in flight. */
  running: boolean
  /** The bot id being debugged (or last debugged). */
  botId?: string
  /** The bot display name for the progress line. */
  botName?: string
  /** The execution-backend tool type that was debugged. */
  toolType?: string
  /** The DSH session id for the current (or last) run. */
  sessionId?: string
  /** The completed result of the last debug run, when any. */
  result?: BotTestResult
  /** Live progress; the full process renders in the DSH session. */
  progress: BotDebugProgress
  /** Safe failure diagnostic when the run could not start or failed. */
  error?: string
}

/** A ready-to-paste checklist for wiring one cloud bot into DSH's custom model API (D-034). */
export interface LlmProxyChecklist {
  /** Cloud agent bot id the relay routes by. */
  botId: string
  /** bot 工号（如 B0004）：稳定身份键，用作 provider id / 中继 URL / 模型名。 */
  no: string
  /** DSH provider id, derived as `rock-{no}`. */
  providerId: string
  /** DSH provider display name (`Rock/{no}`). */
  displayName: string
  /** DSH provider API address (base URL through the relay, keyed by `{no}`). */
  baseUrl: string
  /** DSH provider API protocol display name, derived from {@link wireProtocol}. */
  protocol: string
  /** Wire protocol the deploy wrote into the external tool config. */
  wireProtocol: WireProtocol
  /** Local relay bearer key the DSH provider authenticates with. */
  apiKey: string
  /** Real model id sent upstream (the bot's bound model, e.g. `gpt-5`). */
  modelId: string
  /** Model display name: `{modelId}/{no}`. */
  modelName: string
  /** Wire protocols the bound channel supports, for the protocol selector/display. */
  supportedProtocols?: string[]
  /** bot 默认推理等级（`enabled` 时的 `effort` 档位，如 none/minimal/low/medium/high/xhigh）；缺省表示模型不支持推理或未配置默认。 */
  reasoning?: { enabled: boolean; effort?: string }
}

/** One skill the cloud marks for installation on the deployment's execution backend. */
export interface DeploySkill {
  /** Stable skill slug. */
  slug: string
  /** Human-readable skill name. */
  name: string
  /** Skill description when the cloud records one. */
  description?: string
  /** Content hash of the skill document, when the cloud records one. */
  contentHash?: string
  /** Complete skill document including frontmatter; Rock stages it and the executor copies it verbatim. */
  markdown: string
}

/** Deployment status of one bot to its bound execution backend. */
export type DeploymentStatus = 'deploying' | 'deployed' | 'failed'

/** Persisted deployment record for one bot (Rock-recorded state, not probed). */
export interface DeploymentRecord {
  /** The bot this record belongs to. */
  agentBotId: string
  /** Execution backend the bot was (or is being) deployed to. */
  toolType: string
  /** Current deployment status. */
  status: DeploymentStatus
  /** ISO-8601 time of the last status change. */
  updatedAt: string
  /** Safe failure diagnostic when {@link status} is `failed`. */
  error?: string
  /** Model id written to the external tool during the last successful deploy. */
  deployedModel?: string
  /** Wire protocol written to the external tool during the last successful deploy. */
  deployedProtocol?: WireProtocol
  /** Slugs of the executor skills installed during the last successful deploy. */
  deployedSkills?: string[]
}

/** One bot's deployment row for the management panel. */
export interface BotDeploymentRow {
  /** Stable bot id. */
  id: string
  /** Human-readable display name. */
  name: string
  /** Execution backend the bot binds to; absent when the bot is unbound. */
  toolType?: string
  /** Deployment status; `undeployed` when Rock has no record yet. */
  status: DeploymentStatus | 'undeployed'
  /** Whether this bot can be deployed (cloud bot with a known relay checklist + skill). */
  deployable: boolean
  /** ISO-8601 time of the last status change, when recorded. */
  updatedAt?: string
  /** Safe failure diagnostic when the last deployment failed. */
  error?: string
  /** Model id written to the external tool during the last successful deploy; absent when never deployed. */
  deployedModel?: string
  /** Wire protocol written to the external tool during the last successful deploy; absent when never deployed. */
  deployedProtocol?: WireProtocol
  /** Slugs of the executor skills installed during the last successful deploy; absent when never deployed. */
  deployedSkills?: string[]
}

/** Live progress of a batch deployment run. */
export interface BotDeployState {
  /** Whether a batch (or single) deployment is in flight. */
  running: boolean
  /** Total bots in the current batch. */
  total: number
  /** Bots settled so far. */
  done: number
  /** The bot currently being deployed. */
  current?: string | undefined
  /** Last settled bot id + status, for a short progress line. */
  last?: { id: string; status: DeploymentStatus } | undefined
  /** The DSH session id of the in-flight deploy assistant, once its session has started. */
  sessionId?: string | undefined
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A bot with the same id already exists. */
    'rockBots/duplicate': Record<string, never>
    /** No bot with the requested id exists. */
    'rockBots/unknown': Record<string, never>
    /** The bot has no execution-backend binding, so it cannot be tested or deployed. */
    'rockBots/unbound': Record<string, never>
    /** The supplied bot fields failed validation. */
    'rockBots/invalid': Record<string, never>
    /** The rock-tasks service is not mounted, so the assistant control is unavailable. */
    'rockBots/rockTasksUnavailable': Record<string, never>
    /** The cloud-llm-adapter service is not mounted, so the assistant MCP control is unavailable. */
    'rockBots/rockLlmAdapterUnavailable': Record<string, never>
  }
}
