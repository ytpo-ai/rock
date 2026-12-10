/**
 * Rock identity vocabulary: the Seagull seat claim (D-033) and the local tool
 * binding that maps a claimed agent bot to an execution backend.
 */
import type { BotModelInfo } from '@ytpo-ai/rock-bot-manager'

/** One Seagull seat claim: an agent bot claimed by one employee (D-033). */
export interface SeatClaim {
  /** Seagull-registered agent bot id. */
  agentBotId: string
  /** Claiming employee id. */
  employeeId: string
  /** Claim time (ISO-8601). */
  claimedAt: string
  /** Human-readable bot name resolved on Seagull; absent when the agent is unavailable. */
  name?: string
  /** bot 工号（如 B0004）：稳定身份键。 */
  no?: string
  /** Role/persona label set on Seagull for this bot. */
  role?: string
  /** Upstream LLM route for display; absent when the agent has no model. */
  model?: BotModelInfo
  /** Owning project id; absent/empty means a global (project-less) bot. */
  projectId?: string
}

/** One employee's dedicated assistant bot (D-035), resolved from the Seagull employee binding. */
export interface AssistantRef {
  /** Seagull assistant agent bot id. */
  agentBotId: string
  /** Human-readable assistant name resolved on Seagull; absent when the agent is unavailable. */
  name?: string
  /** bot 工号（如 B0004）：稳定身份键。 */
  no?: string
  /** Role/persona label set on Seagull for the assistant. */
  role?: string
  /** Upstream LLM route for display; absent when the agent has no model. */
  model?: BotModelInfo
  /** Owning project id; absent/empty means a global (project-less) bot. */
  projectId?: string
}

/** Local tool type an agent bot binds to on the employee workbench (e.g. codex / pi / dsh / acp / claude-code). */
export type ToolType = string

/** One local tool binding: agent bot → execution backend. */
export interface ToolBinding {
  /** Claimed agent bot id (or a local standalone bot id). */
  agentBotId: string
  /** Execution backend the bot delegates to. */
  toolType: ToolType
}

/** One rendered agent-loop agent entry (the `dsh-agent-loop` `Config.agents` row). */
export interface RenderedAgent {
  /** Stable config id; also the agent bot id. */
  id: string
  /** LLM route: cloud Proxy provider from `cloud-llm-adapter`. */
  provider: string
  /** Placeholder model id; the cloud Proxy resolves the real route. */
  model: string
  /** Exact session identity pinned to the bot id, so observability can attribute a session to its bot. */
  sessionId: string
}

/** A cordis patch row a launcher writes to inject the agent-loop agent entries. */
export interface AgentLoopPatch {
  id: string
  name: string
  config: { agents: RenderedAgent[] }
}
