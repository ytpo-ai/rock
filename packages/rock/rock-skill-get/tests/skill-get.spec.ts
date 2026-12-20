import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/index.ts'

/** Register the `skill_get` tool against a minimal context double and capture its definition. */
function captureSkillGetTool(): { ctx: Context; tool: () => ToolDefinition } {
  let registered: ToolDefinition | undefined
  const ctx = {
    tools: { register: (tool: ToolDefinition) => { registered = tool } },
    get: () => undefined,
  } as unknown as Context
  return { ctx, tool: () => registered! }
}

describe('rock-skill-get', () => {
  it('renders the fetched skill content into the model-facing result', async () => {
    const { ctx, tool } = captureSkillGetTool()
    await apply(ctx, {})

    const blocks = tool().output.render({}, {
      slug: 'rock-deploy-bot-dsh',
      name: 'rock-deploy-bot-dsh',
      content: '# dsh 执行器：部署 bot\n\n写 provider 并重启。',
    })

    expect(blocks).toEqual([
      { type: 'text', text: 'Loaded skill "rock-deploy-bot-dsh"\n\n# dsh 执行器：部署 bot\n\n写 provider 并重启。' },
    ])
  })
})
