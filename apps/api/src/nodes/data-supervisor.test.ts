import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import {inFileScope} from '../servers/scoped-filesystem.js'
import { chmod,mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerProviderRegistry } from '../providers/provider.js'
import { createLocalProvider } from '../providers/local.js'
import { ServerRegistry } from '../servers/registry.js'
import { JavaRuntimeRegistry } from '../servers/java.js'
import { openDatabase } from '../db/client.js'
import { users, localServerRuntime, localServers } from '../db/schema.js'
import { DataLedger } from './data-ledger.js'
import { NodeLifecycle } from './lifecycle.js'
import { NodeConfiguration } from './configuration.js'
import { NodeData } from './data-supervisor.js'

describe('node-first managed data', { timeout: 30000 }, () => {
  let root: string, game: string, opened: Awaited<ReturnType<typeof openDatabase>>, ledger: DataLedger
  let node: NodeData, local: Awaited<ReturnType<typeof createLocalProvider>>
  const uuid = randomUUID(),
    actor = 'runtime-service',
    scope = 'node:A:' + uuid
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'node-data-'))
    opened = await openDatabase({ path: join(root, 'isolated.sqlite') })
    const reg = new ServerRegistry(opened.db, root, { MMSMANAGER_SERVER_ROOT: join(root, 'servers') })
    await reg.prepare()
    const at = new Date().toISOString()
    opened.db
      .insert(users)
      .values({
        id: actor,
        username: actor,
        usernameKey: actor,
        displayName: actor,
        passwordHash: '!',
        role: 'member',
        enabled: false,
        createdAt: at,
        updatedAt: at,
        passwordChangedAt: at,
      })
      .run()
    game = join(reg.managedRoot, 'fixture')
    await mkdir(join(game, 'world', 'DIM-1'), { recursive: true })
    await writeFile(join(game, 'world', 'level.dat'), Buffer.from([1, 0, 254, 19]))
    await writeFile(join(game, 'world', 'DIM-1', 'data'), Buffer.from([9, 0, 253, 38]))
    await mkdir(join(game, 'world-two', 'dimensions', 'minecraft', 'the_end', 'region'), { recursive: true })
    await writeFile(join(game, 'world-two', 'level.dat'), 'alternate')
    await writeFile(join(game, 'server.properties'), 'level-name=world\nserver-port=25565\n')
    opened.db
      .insert(localServers)
      .values({
        id: uuid,
        name: 'Fixture',
        source: 'created',
        managed: true,
        eula: 'accepted',
        directory: game,
        software: 'vanilla',
        version: '1.21.4',
        minMemoryMb: 512,
        maxMemoryMb: 1024,
        worldFolders: '["world-two"]',
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      })
      .run()
    opened.db.insert(localServerRuntime).values({ serverId: uuid, status: 'stopped', updatedAt: at }).run()
    ledger = new DataLedger(opened.native)
    local = await createLocalProvider(
      { db: opened.db, servers: reg, javaRuntimes: new JavaRuntimeRegistry(), timeZone: 'UTC' },
      1000,
    )
    const provider = new ServerProviderRegistry(() => 'local', [local.provider])
    const cfg=new NodeConfiguration(opened.native,provider,local,new JavaRuntimeRegistry(),ledger,fn=>fn())
    cfg.lifecycle=new NodeLifecycle(opened.native,local,ledger,root)
    node = new NodeData(ledger, provider, local.nodeData, root, reg.managedRoot,cfg)
    local.nodeData.guard((s) => ledger.blocked(s)||!!cfg.lifecycle?.blocked(s))
  })
  afterEach(async () => {
    node?.sweep(true)
    await local?.stop()
    opened.native.close()
    await rm(root, { recursive: true, force: true })
  })
  async function submit(kind: string, body: unknown, object?: string) {
    const { id: key, ticket } = node.reserve(uuid, scope)
    const oid = node.submit(uuid, scope, { key, ticket, kind, object, body }).operation.id
    await vi.waitFor(() => expect(ledger.get(uuid, oid).state).not.toBe('running'), { timeout: 15000 })
    return ledger.get(uuid, oid)
  }
  it('delegates edits of existing non-executable shared notes only, using the Local checksum and recovery writer',async()=>{
    await mkdir(join(game,'member-shared'));await writeFile(join(game,'member-shared','notes.txt'),'before')
    const port=new ServerProviderRegistry(()=>'local',[local.provider])
    const edit=(path:string,text:string,expected:string)=>inFileScope([game,join(root,'server-file-recoveries'),join(root,'properties-backups')],()=>port.call(uuid,'files','writeText',actor,path,text,expected,'member-text'))
    await edit('member-shared/notes.txt','after',sha(Buffer.from('before')))
    expect(await readFile(join(game,'member-shared','notes.txt'),'utf8')).toBe('after')
    await expect(edit('member-shared/notes.txt','stale',sha(Buffer.from('before')))).rejects.toMatchObject({code:'FILE_CONFLICT'})
    await chmod(join(game,'member-shared','notes.txt'),0o700)
    await expect(edit('member-shared/notes.txt','changed',sha(Buffer.from('after')))).rejects.toMatchObject({code:'FILE_ACCESS_FORBIDDEN'})
    expect(await readFile(join(game,'member-shared','notes.txt'),'utf8')).toBe('after')
  })
  it('keeps bytes, ID and inode through rename, unregister and same-instance restore',async()=>{
    const bytes=await readFile(join(game,'world','level.dat'))
    expect(await submit('serverRename',{name:'Atlas'})).toMatchObject({state:'succeeded'})
    expect(await submit('serverUnregister',{confirmation:'Atlas'})).toMatchObject({state:'succeeded'})
    expect(await node.config!.lifecycle!.status(uuid)).toMatchObject({name:'Atlas',state:'retained'})
    expect(node.config!.lifecycle!.retained()[0]).toMatchObject({id:uuid})
    expect(await submit('serverRestore',{confirmation:'Atlas'})).toMatchObject({state:'succeeded'})
    expect(await readFile(join(game,'world','level.dat'))).toEqual(bytes)
    expect(await node.config!.lifecycle!.status(uuid)).toMatchObject({state:'active'})
  })
  it('registers terminal receipts in the same commit, never replays and leaves historical uncertainty locked', async () => {
    const sql = opened.native
    // Fail the redundant post-COMMIT update to exercise publication of both halves in the same transaction.
    sql.exec(`CREATE TEMP TRIGGER fail_late_finish BEFORE UPDATE ON node_data_receipts
      WHEN OLD.state='succeeded' AND OLD.kind IN ('serverUnregister','serverRestore')
      BEGIN SELECT RAISE(FAIL,'late receipt write failed'); END;`)
    const unplug = await submit('serverUnregister',{confirmation:'Fixture'})
    expect(unplug).toMatchObject({state:'succeeded',result:{retained:true}})
    const replay = node.submit(uuid,scope,{key:unplug.id,kind:'serverUnregister',body:{confirmation:'Fixture'}}).operation
    expect(replay).toMatchObject({id:unplug.id,state:'succeeded'})
    expect(sql.prepare("SELECT count(*) AS n FROM local_server_events WHERE server_id=? AND action='server-unregistered'").get(uuid)).toEqual({n:1})
    const restored = await submit('serverRestore',{confirmation:'Fixture'})
    expect(restored).toMatchObject({state:'succeeded',result:{restored:true}})
    const old = randomUUID()
    sql.prepare("INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at,admission_epoch) VALUES (?,?,?,'serverUnregister','old','running','time',(SELECT epoch FROM node_data_window WHERE singleton=1))").run(old,scope,uuid)
    ledger.reconcile()
    expect(ledger.get(uuid,old)).toMatchObject({state:'uncertain',error:'DATA_RECOVERY_REQUIRED'})
    expect(ledger.blocked(uuid)).toBe(true)
  })
  it('rolls back registry, audit and terminal receipt together on interrupted commit', async () => {
    const sql = opened.native
    sql.exec(`CREATE TEMP TRIGGER fail_registration BEFORE INSERT ON local_server_events
      WHEN NEW.action='server-unregistered' BEGIN SELECT RAISE(ABORT,'registration failed'); END;`)
    const failure = await submit('serverUnregister',{confirmation:'Fixture'})
    expect(failure.state).toBe('failed')
    expect(sql.prepare("SELECT removed_at FROM local_servers WHERE id=?").get(uuid)).toEqual({removed_at:null})
    expect(sql.prepare("SELECT 1 FROM node_registry_intents WHERE server=?").get(uuid)).toBeUndefined()
    expect(sql.prepare("SELECT 1 FROM local_server_removal_operations WHERE server_id=?").get(uuid)).toBeUndefined()
    expect(ledger.blocked(uuid)).toBe(false)
    expect(await readFile(join(game,'world','level.dat'))).toEqual(Buffer.from([1,0,254,19]))
  })
  it('requires an exact verified preview; subsequent writes invalidate it without deleting anything',async()=>{
    const preview=await submit('serverPrepare',{})
    expect(preview).toMatchObject({state:'succeeded'})
    const v=preview.result as {paths:string[];previewId:string};expect(v.paths).toContain('world/level.dat')
    await writeFile(join(game,'world','level.dat'),'changed')
    expect(await submit('serverDelete',{confirmation:'Fixture',previewId:v.previewId})).toMatchObject({state:'failed'})
    expect(await readFile(join(game,'world','level.dat'),'utf8')).toBe('changed')
  })
  it('permanently deletes only a confirmed stopped disposable fixture and preserves its archive and ledger',async()=>{
    const p=await submit('serverPrepare',{})
    expect(p).toMatchObject({state:'succeeded'})
    const v=p.result as {paths:string[];previewId:string;backupId:string}
    expect(await submit('serverDelete',{confirmation:'wrong',previewId:v.previewId})).toMatchObject({state:'failed'})
    expect(await submit('serverDelete',{confirmation:'Fixture',previewId:v.previewId})).toMatchObject({state:'succeeded'})
    await expect(readFile(join(game,'world','level.dat'))).rejects.toMatchObject({code:'ENOENT'})
    expect(opened.native.prepare('SELECT id FROM local_server_backups WHERE id=?').get(v.backupId)).toBeTruthy()
    expect(await node.config!.lifecycle!.status(uuid)).toMatchObject({state:'deleted'})
  })
  it('agent scheduled and recovery paths cannot treat a missing runtime row as stopped', async () => {
    opened.db.delete(localServerRuntime).where(eq(localServerRuntime.serverId, uuid)).run()
    const registry = new ServerRegistry(opened.db, root, { MMSMANAGER_SERVER_ROOT: join(root, 'servers') })
    const scoped = await createLocalProvider(
      {
        db: opened.db,
        servers: registry,
        javaRuntimes: new JavaRuntimeRegistry(),
        timeZone: 'UTC',
        nodeScope: (fn) => fn(),
      },
      1000,
    )
    const port = new ServerProviderRegistry(() => 'local', [scoped.provider])
    try {
      await expect(port.call(uuid, 'backups', 'create', null, { origin: 'scheduled' })).rejects.toMatchObject(
        { code: 'SERVER_NOT_STOPPED' },
      )
    } finally {
      await scoped.stop()
    }
  })
  it('lists linked dimensions, protects active world, switches under stopped lock after verified backup, preserves moved bytes', async () => {
    const w = (await node.read(uuid, { kind: 'worlds' })) as {
      worlds: { entries: { path: string; dimension: string }[] }
    }
    expect(w.worlds.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'world/DIM-1', dimension: 'nether' }),
        expect.objectContaining({ path: 'world-two/dimensions/minecraft/the_end', dimension: 'end' }),
      ]),
    )
    expect((await submit('worldTrash', { source: 'world', confirmation: 'TRASH world' })).error).toBe(
      'WORLD_PRIMARY_ACTIVE',
    )
    const expectedSha256 = sha(await readFile(join(game, 'server.properties')))
    expect(
      await submit('worldActive', {
        expectedSha256,
        destination: 'world-two',
        confirmation: 'SWITCH world-two',
      }),
    ).toMatchObject({ state: 'succeeded', result: { safetyBackupId: expect.any(String) } })
    const before = sha(await readFile(join(game, 'world', 'DIM-1', 'data')))
    const moved = await submit('worldTrash', { source: 'world', confirmation: 'TRASH world' })
    expect(moved.state).toBe('succeeded')
    const id = (moved.result as { id: string }).id
    expect((await submit('worldRestore', { confirmation: 'RESTORE world' }, id)).state).toBe('succeeded')
    expect(sha(await readFile(join(game, 'world', 'DIM-1', 'data')))).toBe(before)
    await expect(node.read(randomUUID(), { kind: 'trash' })).rejects.toBeTruthy()
  })
  it('checks a pinned archive and hash, prevents other scope reads and retains source on a partial download', async () => {
    const created = await submit('backupCreate', {})
    expect(created).toMatchObject({ state: 'succeeded', result: { backup: { id: expect.any(String) } } })
    const file = (
      created.result as { backup: { id: string; archiveSha256: string; archiveSizeBytes: number } }
    ).backup
    expect(created.processedBytes).toBe(file.archiveSizeBytes)
    const { ticket } = node.beginDownload(uuid, scope, file.id)
    expect(() => node.ready('node:B', ticket)).toThrow('TRANSFER_NOT_FOUND')
    await vi.waitFor(() =>
      expect(node.ready(scope, ticket)).toMatchObject({
        ready: true,
        snapshot: { id: ticket, sha256: file.archiveSha256, size: file.archiveSizeBytes },
      }),
    )
    await expect(node.pull('node:B', ticket, 0)).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
    const b = Buffer.from((await node.pull(scope, ticket, 0)).data, 'base64')
    expect(sha(b)).toBe(file.archiveSha256)
    node.release(scope, ticket)
    expect(node.has(ticket)).toBe(false)
    const fd = await open(join(root, 'server-backups', uuid, file.id, 'snapshot.mmsbackup'), 'r')
    try {
      expect(sha(await fd.readFile())).toBe(file.archiveSha256)
    } finally {
      await fd.close()
    }
  })
})
