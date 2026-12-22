import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fromPanel, minecraftCommand, remoteAction, type Delivery } from '@mmsmanager/shared/remote'
import { PrivateRuntime } from './runtime.js'

describe('node-owned inbox', () => {
  let dir: string, host: PrivateRuntime
  const node = randomUUID(),
    serverId = randomUUID(),
    session = randomUUID()
  const envelope = (): Delivery => ({
    nodeId: node,
    id: randomUUID(),
    session,
    deadline: Date.now() + 10000,
    generation: 'stopped:-',
    action: { type: 'start', serverId },
  })
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'node-runtime-test-'))
    host = new PrivateRuntime(join(dir, 'node.sqlite'), node)
    host.db.exec(`CREATE TABLE runtime_status (id INTEGER PRIMARY KEY,node,boot,seen,inventory);
    CREATE TABLE runtime_link (id INTEGER PRIMARY KEY,session,seen);
    CREATE TABLE runtime_inbox(id TEXT PRIMARY KEY,digest,envelope,status,error,serverId,created,boot);
    CREATE TABLE local_server_console_entries(id INTEGER PRIMARY KEY,server_id,message);`)
    host.db.prepare("INSERT INTO runtime_status VALUES(1,?,'boot',?,'[]')").run(node, Date.now())
    host.lease(session)
  })
  afterEach(async () => {
    host.db.close()
    await rm(dir, { recursive: true, force: true })
  })
  it('emits only a negotiated, server-scoped reason without incidental host details and preserves old inventories',()=>{
    const s={id:serverId,name:'a',software:'vanilla',version:'1.21.4',port:25565,managed:true,state:'crashed',lastExitCode:null,generation:'g1'}
    host.db.prepare('UPDATE runtime_status SET inventory=?').run(JSON.stringify([s]))
    expect(host.inventory(true)).toEqual([s])
    host.db.exec('CREATE TABLE local_server_events(id INTEGER PRIMARY KEY, server_id, occurred_at,action,detail)')
    const push=host.db.prepare("INSERT INTO local_server_events(server_id,occurred_at,action,detail) VALUES(?,2,'server-crashed',?)")
    const exit={reason:'signal',signal:'SIGTERM',endedAt:new Date().toISOString()}
    push.run(serverId,JSON.stringify({exit,pid:91,secret:'never ship'}))
    push.run(randomUUID(),JSON.stringify({exit:{...exit,signal:'SIGKILL'}}))
    expect(host.inventory()).toEqual([s])
    expect(host.inventory(true)).toEqual([{...s,lastExit:exit}])
  })
  it('retains the first receipt and never re-queues a finished command on replay or transport restart', () => {
    const d = envelope()
    expect(host.accept(d)).toMatchObject({ status: 'received', id: d.id })
    host.db.prepare("UPDATE runtime_inbox SET status='succeeded' WHERE id=?").run(d.id)
    host.db.close()
    host = new PrivateRuntime(join(dir, 'node.sqlite'), node)
    expect(host.accept(d)).toMatchObject({ status: 'succeeded', serverId })
    expect(() => host.accept({ ...d, action: { type: 'restart', serverId } })).toThrow('IDENTITY_CONFLICT')
    expect(host.db.prepare('SELECT count(*) AS n FROM runtime_inbox').get()?.['n']).toBe(1)
  })
  it('rejects a foreign node, expired command, stale session and dead supervisor without a write', () => {
    const d = envelope()
    expect(() => host.accept({ ...d, nodeId: randomUUID() })).toThrow('NODE_SCOPE')
    expect(() => host.accept({ ...d, deadline: Date.now() - 1 })).toThrow('STALE')
    host.lease(randomUUID())
    host.abandon(session)
    expect(() => host.accept(d)).toThrow('STALE')
    host.db.exec('UPDATE runtime_status SET seen=0')
    expect(() => host.accept(d)).toThrow('SUPERVISOR')
    expect(host.get(d.id)).toBeUndefined()
  })
  it('replays only this server’s retained log rows and bounds each page', () => {
    const push = host.db.prepare('INSERT INTO local_server_console_entries(server_id,message) VALUES(?,?)')
    const foreign = randomUUID()
    for (let i = 0; i < 36; i++) {
      push.run(serverId, 'a'.repeat(540))
      push.run(foreign, 'unrelated')
    }
    const tail = host.logs(serverId, 0)
    expect(tail).toHaveLength(24)
    expect(tail[0]?.seq).toBe(25)
    expect(tail[0]?.text).toHaveLength(512)
    expect(host.logs(serverId, tail[22]!.seq)).toEqual([tail[23]])
    expect(host.logs(randomUUID(), 0)).toEqual([])
  })
})
describe('fixed wire contracts', () => {
  it('does not permit shell/system commands, namespace aliases, selectors, newlines or arbitrary verbs', () => {
    for (const text of ['list', 'save-all', 'save-all flush', 'say привет мир!'])
      expect(minecraftCommand.safeParse(text).success).toBe(true)
    for (const text of [
      'stop',
      'say yes\nlist',
      'minecraft:execute',
      'plugin:command',
      'say @a',
      '/list',
      'say a; b',
      'say ok\u0000',
      'x'.repeat(200),
    ])
      expect(minecraftCommand.safeParse(text).success).toBe(false)
    expect(remoteAction.safeParse({ type: 'shell', command: 'list' }).success).toBe(false)
  })
  it('accepts a trusted local child, not absolute paths, traversal, URLs or custom Java programs', () => {
    const imp = {
      type: 'import',
      name: 'A',
      folder: 'approved.zip',
      minMemoryMb: 512,
      maxMemoryMb: 1024,
      trustExecutable: true,
      acceptEula: true,
    }
    expect(remoteAction.safeParse(imp).success).toBe(true)
    for (const folder of ['/srv/minecraft', '../mine', 'subdir/file.zip', 'C:\\data.zip', 'file:///game.zip', '.'])
      expect(remoteAction.safeParse({ ...imp, folder }).success).toBe(false)
    expect(remoteAction.safeParse({ ...imp, javaPath: '/bin/true' }).success).toBe(false)
    expect(fromPanel.safeParse({ type: 'run', delivery: { type: 'shell' } }).success).toBe(false)
  })
})
