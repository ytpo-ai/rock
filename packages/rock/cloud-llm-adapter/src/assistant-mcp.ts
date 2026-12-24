/**
 * Dedicated-assistant MCP wiring (PLAN-0308): mount the assistant's Seagull
 * MCP tools into an assistant session by connecting DIRECTLY to the cloud's
 * bot-scoped MCP endpoint (`/v1/bots/:agentBotId/mcp`) with the connector key.
 *
 * The dedicated assistant is a native Rock session whose LLM routes through
 * cloud-llm-adapter, so its MCP belongs beside that adapter: connect straight
 * to the cloud with connector-key auth — no rock-llm-relay, no per-session
 * `botSessionAuth`, no task-orchestration coupling.
 *
 * @module @ytpo-ai/rock-cloud-llm-adapter/assistant-mcp
 */
import type { Context } from '@deepseek-ai/cordis'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'

/** Streamable-http config the `@deepseek-ai/dsh-mcp-client` instance consumes. */
export interface AssistantMcpConfig {
  transport: 'streamable-http'
  serverName: string
  url: string
  headers: Record<string, string>
}

/** Build the assistant's direct cloud MCP config from resolved connection facts. */
export function buildAssistantMcpConfig(baseUrl: string, key: string, assistantId: string): AssistantMcpConfig {
  return {
    transport: 'streamable-http',
    serverName: 'seagull-assistant',
    url: `${baseUrl.replace(/\/$/, '')}/v1/bots/${assistantId}/mcp`,
    headers: { authorization: `Bearer ${key}` },
  }
}

/**
 * Mount the assistant's MCP tools into an assistant session's scoped context.
 * The `dsh-mcp-client` registers its tools on the agent's `ctx.tools` (scoped
 * by `scopeOf`), so the tools land only in this session, not the whole host.
 * @param agentCtx - the assistant session's scoped context (`setup` callback arg).
 * @param config - resolved MCP config from {@link buildAssistantMcpConfig}.
 */
export async function mountAssistantMcp(agentCtx: Context, config: AssistantMcpConfig): Promise<void> {
  const fiber = agentCtx.plugin(McpClient, config)
  await fiber.await()
}
