import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_PROTOCOL, OFFLINE_MS, heartbeatMessage, type AgentTicket } from '@mmsmanager/shared/agent'
import { openDatabase } from '../db/client.js'
import { agentBinding, createAgentProvider } from '../providers/agent.js'
import { ServerProviderRegistry } from '../providers/provider.js'
import { NodeStore } from './store.js'

describe('agent node protocol and isolation', () => {
  let sqlite: Awaited<ReturnType<typeof openDatabase>>, store: NodeStore, now: number, actor: string
  beforeEach(async () => {
    sqlite = await openDatabase({ path: ':memory:' })
    now = Date.now()
    actor = randomUUID()
    sqlite.native
      .prepare(
        'INSERT INTO users (id,username,username_key,display_name,role,password_hash,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(
        actor,
        'admin',
        'admin',
        'Administrator',
        'administrator',
        'test',
        '2026-01-01',
        '2026-01-01',
        '2026-01-01',
      )
    store = new NodeStore(sqlite.db, () => now)
  })
  afterEach(() => sqlite.native.close())
  function agent(ticket: AgentTicket) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const enroll = {
      nodeId: ticket.nodeId,
      token: ticket.token,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    }
    const message = (
      nonce: string,
      protocol = AGENT_PROTOCOL,
      servers: unknown[] = [],
      inventoryState = 'ready',
      id = ticket.nodeId,
    ) => {
      const snapshot = {
        host: { hostname: 'own-node', os: 'Linux', arch: 'x64', agentVersion: '0.1.0' },
        servers,
        inventoryState,
      }
      const content = {
        nodeId: id,
        nonce,
        protocol,
        at: now,
        payload: Buffer.from(JSON.stringify(snapshot)).toString('base64url'),
      }
      return {
        ...content,
        signature: sign(null, Buffer.from(heartbeatMessage(content)), privateKey).toString('base64url'),
      }
    }
    return { enroll, message }
  }
  it('stores no ticket plaintext; enrollment is one use, time limited, and never resets an active key', () => {
    const ticket = store.issue(actor, { name: 'One' }),
      a = agent(ticket)
    expect(JSON.stringify(sqlite.native.prepare('select * from agent_nodes').all())).not.toContain(ticket.token)
    expect(store.describe(ticket.nodeId).status).toBe('connecting')
    store.enroll(a.enroll)
    expect(() => store.enroll(a.enroll)).toThrow('AGENT_AUTH_REJECTED')
    now += OFFLINE_MS + 1
    expect(store.describe(ticket.nodeId).status).toBe('offline')
    const old = store.issue(actor, { name: 'Expired' })
    now += 600_001
    expect(() => store.enroll(agent(old).enroll)).toThrow('AGENT_AUTH_REJECTED')
    expect(store.describe(old.nodeId).status).toBe('offline')
  })
  it('allows the runtime key only following a fresh compatible authenticated heartbeat', () => {
    const t = store.issue(actor, { name: 'Runtime' }),
      a = agent(t)
    store.enroll(a.enroll)
    expect(store.runtimeKey(t.nodeId)).toBeNull()
    store.heartbeat(a.message(store.challenge(t.nodeId).nonce))
    expect(store.runtimeKey(t.nodeId)).toBe(a.enroll.publicKey)
    now += OFFLINE_MS + 1
    expect(store.runtimeKey(t.nodeId)).toBeNull()
    expect(() => store.heartbeat(a.message(store.challenge(t.nodeId).nonce, 2))).toThrow('AGENT_INCOMPATIBLE')
    expect(store.runtimeKey(t.nodeId)).toBeNull()
    store.revoke(t.nodeId, actor)
    expect(store.runtimeKey(t.nodeId)).toBeNull()
  })
  it('atomically accepts a signed snapshot; refuses stale, duplicate and cross-node requests across a store restart', () => {
    const t1 = store.issue(actor, { name: 'One' }),
      t2 = store.issue(actor, { name: 'Two' }),
      a = agent(t1),
      b = agent(t2)
    store.enroll(a.enroll)
    store.enroll(b.enroll)
    const nonce = store.challenge(t1.nodeId).nonce,
      other = store.challenge(t2.nodeId).nonce
    const server = { id: randomUUID(), name: 'local', software: 'vanilla', version: '1.21' }
    const msg = a.message(nonce, AGENT_PROTOCOL, [server])
    store.heartbeat(msg)
    const rebooted = new NodeStore(sqlite.db, () => now)
    expect(() => rebooted.heartbeat(msg)).toThrow('AGENT_AUTH_REJECTED')
    expect(() => rebooted.heartbeat(a.message(other, 1, [], 'ready', t2.nodeId))).toThrow('AGENT_AUTH_REJECTED')
    expect(rebooted.describe(t1.nodeId)).toMatchObject({ status: 'online', servers: [server] })
    expect(rebooted.describe(t2.nodeId)).toMatchObject({ status: 'connecting', servers: [] })
    const stale = a.message(store.challenge(t1.nodeId).nonce)
    now += 91_000
    expect(() => store.heartbeat(stale)).toThrow('AGENT_AUTH_REJECTED')
    expect(rebooted.describe(t1.nodeId).status).toBe('offline')
    store.heartbeat(a.message(store.challenge(t1.nodeId).nonce, 1, [], 'unavailable'))
    expect(store.describe(t1.nodeId)).toMatchObject({
      status: 'online',
      inventoryState: 'unavailable',
      servers: [server],
    })
  })
  it('marks incompatibility only after authenticating the sender, revoke/rotate invalidate outstanding messages', () => {
    const first = store.issue(actor, { name: 'Node' }),
      a = agent(first)
    store.enroll(a.enroll)
    expect(() => store.heartbeat(a.message(store.challenge(first.nodeId).nonce, 2))).toThrow('AGENT_INCOMPATIBLE')
    expect(store.describe(first.nodeId).status).toBe('incompatible')
    const pending = a.message(store.challenge(first.nodeId).nonce),
      second = store.issue(actor, { id: first.nodeId }),
      b = agent(second)
    expect(() => store.heartbeat(pending)).toThrow('AGENT_AUTH_REJECTED')
    store.enroll(b.enroll)
    expect(() => store.heartbeat(a.message(store.challenge(first.nodeId).nonce))).toThrow('AGENT_AUTH_REJECTED')
    store.heartbeat(b.message(store.challenge(first.nodeId).nonce))
    expect(() => store.removeRevoked(first.nodeId, actor)).toThrow('REVOKE_NODE_FIRST')
    store.revoke(first.nodeId, actor)
    expect(store.describe(first.nodeId)).toMatchObject({ status: 'offline', revoked: true })
    expect(() => store.challenge(first.nodeId)).toThrow('AGENT_AUTH_REJECTED')
    store.removeRevoked(first.nodeId, actor)
    expect(store.ids()).toEqual([])
  })
  it('registers only the read-only Agent Provider port; node UUIDs are distinct from local server IDs', async () => {
    const t = store.issue(actor, { name: 'Node' }),
      registry = new ServerProviderRegistry((id) => agentBinding(id, store), [createAgentProvider(store)])
    expect(registry.describe('agent:' + t.nodeId)).toEqual({ id: 'agent', capabilities: ['nodeOverview'] })
    expect(await registry.call('agent:' + t.nodeId, 'nodeOverview', 'get')).toMatchObject({
      id: t.nodeId,
      name: 'Node',
    })
    await expect(registry.call('agent:' + t.nodeId, 'lifecycle', 'start', actor)).rejects.toMatchObject({
      code: 'PROVIDER_CAPABILITY_UNSUPPORTED',
    })
    expect(() => registry.describe(t.nodeId)).toThrow('not found')
  })
})
