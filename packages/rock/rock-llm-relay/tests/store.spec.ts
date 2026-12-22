import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SESSION_AUTH_TTL_MS, RelayStore } from '../src/store.ts'
import type { SessionAuthEntry, SessionInfoEntry } from '../src/types.ts'

function entry(overrides: Partial<SessionAuthEntry> = {}): SessionAuthEntry {
  return {
    sessionId: 'session-agent-1',
    botNo: 'B0005',
    projectId: 'proj-a',
    createTs: Date.now(),
    tokenFrom: 'mcp',
    ...overrides,
  }
}

function infoEntry(overrides: Partial<SessionInfoEntry> = {}): SessionInfoEntry {
  return {
    sessionId: 'session-agent-1',
    botNo: 'B0005',
    projectId: 'proj-a',
    createTs: Date.now(),
    isProjectAuthValidated: true,
    ...overrides,
  }
}

describe('RelayStore', () => {
  const dirs: string[] = []

  async function makeStore(): Promise<{ store: RelayStore; dir: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'relay-store-'))
    dirs.push(dir)
    const paths = () => ({
      sessionsPath: join(dir, 'relay-sessions.json'),
      authPath: join(dir, 'relay-session-auth.json'),
      infoPath: join(dir, 'relay-session-info.json'),
    })
    return { store: new RelayStore(paths), dir }
  }

  afterEach(async () => {
    await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
    dirs.length = 0
  })

  it('persists and reloads derived sessions, registered tokens, and session info', async () => {
    const { store, dir } = await makeStore()
    store.derivedSessions.set('fp-1', [{ sessionId: 'rock-relay-1', maxMessageCount: 2, createdAt: Date.now() }])
    store.registerSessionAuth('token-1', entry({ rockSessionId: 'rock-1' }))
    store.registerSessionInfo('rock-1', infoEntry())
    await store.persist()

    const reloaded = new RelayStore(() => ({
      sessionsPath: join(dir, 'relay-sessions.json'),
      authPath: join(dir, 'relay-session-auth.json'),
      infoPath: join(dir, 'relay-session-info.json'),
    }))
    await reloaded.load()
    expect(reloaded.derivedSessions.get('fp-1')).toHaveLength(1)
    expect(reloaded.lookupSessionAuth('token-1')?.sessionId).toBe('session-agent-1')
    expect(reloaded.lookupSessionAuth('token-1')?.rockSessionId).toBe('rock-1')
    expect(reloaded.lookupSessionInfo('rock-1')).toMatchObject({
      sessionId: 'session-agent-1',
      projectId: 'proj-a',
      isProjectAuthValidated: true,
    })
  })

  it('persists and reloads the token discovery source', async () => {
    const { store, dir } = await makeStore()
    store.registerSessionAuth('token-mcp', entry({ tokenFrom: 'mcp' }))
    store.registerSessionAuth('token-msg', entry({ tokenFrom: 'messages' }))
    await store.persist()

    const reloaded = new RelayStore(() => ({
      sessionsPath: join(dir, 'relay-sessions.json'),
      authPath: join(dir, 'relay-session-auth.json'),
      infoPath: join(dir, 'relay-session-info.json'),
    }))
    await reloaded.load()
    expect(reloaded.lookupSessionAuth('token-mcp')?.tokenFrom).toBe('mcp')
    expect(reloaded.lookupSessionAuth('token-msg')?.tokenFrom).toBe('messages')
  })

  it('keeps the first registration source for a token', () => {
    const store = new RelayStore()
    store.registerSessionAuth('token-1', entry({ tokenFrom: 'mcp' }))
    store.registerSessionAuth('token-1', entry({ tokenFrom: 'messages' }))
    expect(store.lookupSessionAuth('token-1')?.tokenFrom).toBe('mcp')
  })

  it('attaches a rock session id to a token first discovered by the message scan', () => {
    const store = new RelayStore()
    store.registerSessionAuth('token-1', entry({ tokenFrom: 'messages' }))
    store.registerSessionAuth('token-1', entry({ tokenFrom: 'mcp', rockSessionId: 'rock-1' }))
    expect(store.lookupSessionAuth('token-1')).toMatchObject({
      tokenFrom: 'messages',
      rockSessionId: 'rock-1',
    })
  })

  it('defaults the discovery source to mcp for legacy entries without tokenFrom', async () => {
    const { dir } = await makeStore()
    await writeFile(join(dir, 'relay-session-auth.json'), JSON.stringify({
      'legacy-token': { sessionId: 's', botNo: 'B0005', projectId: 'proj-a', createTs: Date.now() },
    }))

    const reloaded = new RelayStore(() => ({
      sessionsPath: join(dir, 'relay-sessions.json'),
      authPath: join(dir, 'relay-session-auth.json'),
      infoPath: join(dir, 'relay-session-info.json'),
    }))
    await reloaded.load()
    expect(reloaded.lookupSessionAuth('legacy-token')?.tokenFrom).toBe('mcp')
  })

  it('drops expired tokens and info entries on load', async () => {
    const { store, dir } = await makeStore()
    store.registerSessionAuth('expired', entry({ createTs: Date.now() - DEFAULT_SESSION_AUTH_TTL_MS - 1000 }))
    store.registerSessionAuth('fresh', entry())
    store.registerSessionInfo('expired-info', infoEntry({ createTs: Date.now() - DEFAULT_SESSION_AUTH_TTL_MS - 1000 }))
    store.registerSessionInfo('fresh-info', infoEntry())
    await store.persist()

    const reloaded = new RelayStore(() => ({
      sessionsPath: join(dir, 'relay-sessions.json'),
      authPath: join(dir, 'relay-session-auth.json'),
      infoPath: join(dir, 'relay-session-info.json'),
    }))
    await reloaded.load()
    expect(reloaded.lookupSessionAuth('expired')).toBeUndefined()
    expect(reloaded.lookupSessionAuth('fresh')).toBeDefined()
    expect(reloaded.lookupSessionInfo('expired-info')).toBeUndefined()
    expect(reloaded.lookupSessionInfo('fresh-info')).toBeDefined()
  })

  it('drops a token once past its TTL on lookup', () => {
    const store = new RelayStore()
    store.registerSessionAuth('token-ttl', entry({ createTs: 1000 }))
    expect(store.lookupSessionAuth('token-ttl', 1000)).toBeDefined()
    expect(store.lookupSessionAuth('token-ttl', 1000 + DEFAULT_SESSION_AUTH_TTL_MS + 1)).toBeUndefined()
  })

  it('drops a session-info entry once past its TTL on lookup', () => {
    const store = new RelayStore()
    store.registerSessionInfo('rock-ttl', infoEntry({ createTs: 1000 }))
    expect(store.lookupSessionInfo('rock-ttl', 1000)).toBeDefined()
    expect(store.lookupSessionInfo('rock-ttl', 1000 + DEFAULT_SESSION_AUTH_TTL_MS + 1)).toBeUndefined()
  })

  it('evicts the oldest token past the entry cap', () => {
    const store = new RelayStore()
    for (let i = 0; i < 2001; i += 1) store.registerSessionAuth(`token-${i}`, entry())
    expect(store.lookupSessionAuth('token-0')).toBeUndefined()
    expect(store.lookupSessionAuth('token-2000')).toBeDefined()
  })

  it('evicts the oldest session-info entry past the entry cap', () => {
    const store = new RelayStore()
    for (let i = 0; i < 2001; i += 1) store.registerSessionInfo(`rock-${i}`, infoEntry())
    expect(store.lookupSessionInfo('rock-0')).toBeUndefined()
    expect(store.lookupSessionInfo('rock-2000')).toBeDefined()
  })
})
