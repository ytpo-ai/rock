// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { RockBotManagerSection } from '../src/client/RockBotManagerSection.tsx'
import type { BotDeploymentRow, BotRow } from '../src/types.ts'

afterEach(cleanup)

/** Return the key verbatim so assertions target structural copy, not localized text. */
const t: TranslateNS<'rock-bot-manager'> = key => key

type SectionProps = ComponentProps<typeof RockBotManagerSection>

/** Framework standard seats the section never reads, stubbed to satisfy the slot contract. */
const standardProps: Omit<SectionProps, 't' | 'remote' | 'openSession'> = {
  useRemoteAccess: () => true,
  useSessions: selector => selector({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
  useSessionRetainInfo: () => undefined,
  useSessionAccess: () => true,
  usePanelInfo: selector => selector({ activePanelId: null }),
  useResource: () => ({ status: 'none' as const, value: undefined, failure: undefined }),
  useWorkspaces: selector => selector({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
  useWorkspaceAccess: () => true,
  useSessionStatus: selector => selector(new Map()),
  useContextMenu: () => ({ getTriggerProps: () => ({}) }),
}

/** An empty detection stream: the panel keeps waiting without re-syncing. */
const emptyDetections = (): AsyncIterable<number> => ({
  [Symbol.asyncIterator]: async function* () {},
})

/** Build a remote whose bot list/deployment rows flip once a bind completes. */
function makeRemote(options: {
  deployable: boolean
  bound?: boolean
  bot?: Partial<BotRow>
  deployment?: Partial<BotDeploymentRow>
  deployState?: { running: boolean; total: number; done: number; current?: string; sessionId?: string }
  assistantControl?: { mcpEnabled: boolean; autoAssignEnabled: boolean }
}) {
  let bound = options.bound === true
  const unbound: BotRow = {
    id: 'bot-C',
    name: 'Bot C',
    no: 'B0004',
    source: 'claimed',
    canRebind: true,
    canDelete: false,
    active: false,
    supportedProtocols: ['chat-completions'],
    ...options.bot,
  }
  const boundBot: BotRow = { ...unbound, tool: { toolType: 'codex' } }
  const row = (): BotDeploymentRow => ({
    id: unbound.id,
    name: unbound.name,
    ...(bound ? { toolType: 'codex' } : {}),
    status: 'undeployed',
    deployable: bound && options.deployable,
    ...options.deployment,
  })
  return {
    listBotsUnified: vi.fn(() => Promise.resolve({ ok: true as const, value: [bound ? boundBot : unbound] })),
    createBot: vi.fn(),
    updateBot: vi.fn(),
    removeBot: vi.fn(),
    rebindBot: vi.fn(() => {
      bound = true
      return Promise.resolve({ ok: true as const, value: undefined })
    }),
    toolTypes: vi.fn(() => Promise.resolve({ ok: true as const, value: ['codex', 'dsh'] })),
    installedTools: vi.fn(() => Promise.resolve({ ok: true as const, value: ['codex'] })),
    watchDetected: emptyDetections,
    testBot: vi.fn(),
    testState: vi.fn(() => Promise.resolve({
      ok: true as const,
      value: { running: false, progress: { total: 1, detected: 0, steps: 0 } },
    })),
    getLlmProxy: vi.fn(() => Promise.resolve({ ok: true as const, value: null })),
    listDeployableBots: vi.fn(() => Promise.resolve({ ok: true as const, value: [row()] })),
    deploymentState: vi.fn(() => Promise.resolve({
      ok: true as const,
      value: options.deployState ?? { running: false, total: 0, done: 0 },
    })),
    deployBot: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
    deployAll: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
    getAssistantControl: vi.fn(() => Promise.resolve({
      ok: true as const,
      value: options.assistantControl ?? { mcpEnabled: false, autoAssignEnabled: false },
    })),
    setAssistantMcpEnabled: vi.fn((enabled: boolean) => Promise.resolve({
      ok: true as const,
      value: { mcpEnabled: enabled, autoAssignEnabled: false },
    })),
    setAutoAssignEnabled: vi.fn((enabled: boolean) => Promise.resolve({
      ok: true as const,
      value: { mcpEnabled: true, autoAssignEnabled: enabled },
    })),
  }
}

/** Render the section over the given remote and drive the unbound-bot bind flow. */
async function bindFirstBot(remote: ReturnType<typeof makeRemote>): Promise<void> {
  render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

  const bindButton = await screen.findByRole('button', { name: 'bind.pending' })
  fireEvent.click(bindButton)
  fireEvent.click(screen.getByRole('radio', { name: /codex/ }))
  fireEvent.click(screen.getByText('bind.confirm'))
}

describe('RockBotManagerSection card header', () => {
  it('shows the bot 工号 on the left and its run state on the right', async () => {
    render(<RockBotManagerSection t={t} remote={makeRemote({ deployable: true })} openSession={() => {}} {...standardProps} />)

    await screen.findByText('Bot C')
    expect(screen.getByText('card.noB0004')).toBeTruthy()
    expect(screen.getByText('status.idle')).toBeTruthy()
  })
})

describe('RockBotManagerSection bind → deploy flow', () => {
  it('opens the deploy confirmation right after binding a deployable bot', async () => {
    const remote = makeRemote({ deployable: true })
    await bindFirstBot(remote)

    expect(remote.rebindBot).toHaveBeenCalledWith('bot-C', 'codex')
    expect(await screen.findByText('deploy.confirm.title')).toBeTruthy()
  })

  it('does not open the deploy confirmation when the bound bot is not deployable', async () => {
    const remote = makeRemote({ deployable: false })
    await bindFirstBot(remote)

    expect(remote.rebindBot).toHaveBeenCalledWith('bot-C', 'codex')
    // The bind re-reads the deployment rows, but no deploy dialog appears.
    await waitFor(() => {
      expect(remote.listDeployableBots).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByText('deploy.confirm.title')).toBeNull()
  })
})

describe('RockBotManagerSection deploy defaults', () => {
  it('preselects the last deployed protocol and checks MCP by default on redeploy', async () => {
    const remote = makeRemote({
      deployable: true,
      bound: true,
      bot: {
        supportedProtocols: ['chat-completions', 'anthropic-messages'],
        modelId: 'gpt-5',
      },
      deployment: {
        status: 'deployed',
        deployedModel: 'gpt-4',
        deployedProtocol: 'anthropic-messages',
      },
    })
    render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

    fireEvent.click(await screen.findByRole('button', { name: 'deploy.redeploy' }))
    expect(await screen.findByText('deploy.confirm.title')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'wireProtocol.anthropic-messages' })).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'deploy.confirm.mcp' }) as HTMLInputElement).checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'deploy.confirm.confirm' }))
    await waitFor(() => {
      expect(remote.deployBot).toHaveBeenCalledWith('bot-C', 'anthropic-messages', true)
    })
  })

  it('checks MCP by default on a first deploy', async () => {
    const remote = makeRemote({
      deployable: true,
      bound: true,
      bot: { supportedProtocols: ['chat-completions', 'anthropic-messages'] },
    })
    render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

    fireEvent.click(await screen.findByRole('button', { name: 'deploy.action' }))
    expect((screen.getByRole('checkbox', { name: 'deploy.confirm.mcp' }) as HTMLInputElement).checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'deploy.confirm.confirm' }))
    await waitFor(() => {
      expect(remote.deployBot).toHaveBeenCalledWith('bot-C', 'chat-completions', true)
    })
  })
})

describe('RockBotManagerSection deploy progress', () => {
  it('shows a view-session link while a deployment is running', async () => {
    const openSession = vi.fn()
    const remote = makeRemote({
      deployable: true,
      bound: true,
      deployState: { running: true, total: 1, done: 0, current: 'bot-C', sessionId: 'bot-deploy-s1' },
    })
    render(<RockBotManagerSection t={t} remote={remote} openSession={openSession} {...standardProps} />)

    const viewSession = await screen.findByRole('button', { name: 'progress.viewSession' })
    fireEvent.click(viewSession)
    expect(openSession).toHaveBeenCalledWith('bot-deploy-s1')
  })

  it('omits the view-session link before the deploy session starts', async () => {
    const remote = makeRemote({
      deployable: true,
      bound: true,
      deployState: { running: true, total: 1, done: 0, current: 'bot-C' },
    })
    render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

    await screen.findByRole('progressbar')
    expect(screen.queryByRole('button', { name: 'progress.viewSession' })).toBeNull()
  })
})

const ASSISTANT_BOT: BotRow = {
  id: 'assistant-1',
  name: 'Assistant',
  source: 'assistant',
  canRebind: false,
  canDelete: false,
  active: false,
}

describe('RockBotManagerSection assistant MCP confirmation', () => {
  it('asks for confirmation before enabling MCP tools and applies on confirm', async () => {
    const remote = makeRemote({ deployable: true, bot: ASSISTANT_BOT })
    render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assistant' }))
    fireEvent.click(await screen.findByRole('switch', { name: 'assistant.mcp' }))

    expect(await screen.findByText('assistant.mcpConfirm.enableTitle')).toBeTruthy()
    expect(remote.setAssistantMcpEnabled).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'assistant.mcpConfirm.enable' }))
    await waitFor(() => {
      expect(remote.setAssistantMcpEnabled).toHaveBeenCalledWith(true)
    })
  })

  it('warns before stopping MCP tools because it also disables auto-assign', async () => {
    const remote = makeRemote({ deployable: true, bot: ASSISTANT_BOT, assistantControl: { mcpEnabled: true, autoAssignEnabled: false } })
    render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assistant' }))
    fireEvent.click(await screen.findByRole('switch', { name: 'assistant.mcp' }))

    expect(await screen.findByText('assistant.mcpConfirm.disableTitle')).toBeTruthy()
    expect(remote.setAssistantMcpEnabled).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'assistant.mcpConfirm.disable' }))
    await waitFor(() => {
      expect(remote.setAssistantMcpEnabled).toHaveBeenCalledWith(false)
    })
  })

  it('cancels the MCP confirmation without calling the remote', async () => {
    const remote = makeRemote({ deployable: true, bot: ASSISTANT_BOT })
    render(<RockBotManagerSection t={t} remote={remote} openSession={() => {}} {...standardProps} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Assistant' }))
    fireEvent.click(await screen.findByRole('switch', { name: 'assistant.mcp' }))

    await screen.findByText('assistant.mcpConfirm.enableTitle')
    fireEvent.click(screen.getByText('assistant.mcpConfirm.cancel'))

    expect(remote.setAssistantMcpEnabled).not.toHaveBeenCalled()
    expect(screen.queryByText('assistant.mcpConfirm.enableTitle')).toBeNull()
  })
})
