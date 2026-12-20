/**
 * Thin-relay preset routing: map a bot's bound execution backend (`toolType`)
 * to the rock-app thin-relay preset id. The preset's only tool is `subagent`
 * scoped to the matching `subagent-*` provider, so a bot delegates through the
 * service channel instead of a one-shot CLI. Unknown bindings fail loudly
 * instead of falling back to a different backend.
 *
 * @module @ytpo-ai/rock-bot-manager/tool-preset
 */

/**
 * Thin-relay preset ids keyed by bot toolType. Each preset's `subagent` tool
 * is scoped to the matching service backend: codex → daemon socket, dsh →
 * `dsh web` Remote API, opencode → local REST server.
 */
const TOOL_PRESETS: Readonly<Record<string, string>> = {
  codex: 'rock-codex',
  dsh: 'rock-dsh-remote',
  opencode: 'rock-opencode',
}

/**
 * The thin-relay preset id for a bot's bound execution backend. An unknown or
 * empty binding throws instead of silently delegating to codex.
 * @param toolType - the bot's bound execution backend.
 * @returns the matching thin-relay preset id.
 */
export function presetForToolType(toolType: string): string {
  const preset = TOOL_PRESETS[toolType]
  if (preset === undefined) {
    throw new Error(`tool-preset: no thin-relay preset for execution backend "${toolType}"`)
  }
  return preset
}
