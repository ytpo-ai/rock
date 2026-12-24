/**
 * Dedicated-assistant MCP wiring (PLAN-0308): mount the assistant's Seagull
 * MCP tools into an assistant session by connecting DIRECTLY to the cloud's
 * bot-scoped MCP endpoint (`/v1/bots/:agentBotId/mcp`) with the connector key.
 *
 * Unlike execution bots, which reach MCP through rock-llm-relay and its
 * `botSessionAuth` gate, the dedicated assistant is a native Rock session whose
 * LLM already routes through cloud-llm-adapter — so its MCP connects straight
 * to the cloud with connector-key auth and no relay, no per-session bot token.
 *
 * @module @ytpo-ai/rock-tasks/assistant-mcp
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

/** Resolve the assistant's MCP config from Rock services; `undefined` when not ready. */
export function resolveAssistantMcpConfig(ctx: Context): AssistantMcpConfig | undefined {
  const record = (ctx.get('rockOnboarding') as {
    getRecord(): { baseUrl: string; key: string } | null
  } | undefined)?.getRecord()
  if (record === undefined || record === null || record.baseUrl === '' || record.key === '') {
    return undefined
  }
  const assistant = (ctx.get('seagullIdentity') as {
    getAssistants(): readonly { agentBotId: string }[]
  } | undefined)?.getAssistants()[0]
  if (assistant === undefined) return undefined
  return {
    transport: 'streamable-http',
    serverName: 'seagull-assistant',
    url: `${record.baseUrl.replace(/\/$/, '')}/v1/bots/${assistant.agentBotId}/mcp`,
    headers: { authorization: `Bearer ${record.key}` },
  }
}

/**
 * Mount the assistant's MCP tools into an assistant session's scoped context.
 * The `dsh-mcp-client` registers its tools on the agent's `ctx.tools` (scoped
 * by `scopeOf`), so the tools land only in this session, not the whole host.
 * @param agentCtx - the assistant session's scoped context (`setup` callback arg).
 * @param config - resolved MCP config from {@link resolveAssistantMcpConfig}.
 */
export async function mountAssistantMcp(agentCtx: Context, config: AssistantMcpConfig): Promise<void> {
  const fiber = agentCtx.plugin(McpClient, config)
  await fiber.await()
}
