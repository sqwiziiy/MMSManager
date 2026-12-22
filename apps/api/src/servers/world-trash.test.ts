import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, link, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { openDatabase } from '../db/client.js'
import { localServerBackups, localServerRuntime, worldTrash, localServers, users } from '../db/schema.js'
import { ServerRegistry } from './registry.js'
import { ServerProcessManager } from './processes.js'
import { ServerBackupService } from './backups.js'
import { ServerWorldTrash } from './world-trash.js'
import { ServerPropertiesManager } from './properties.js'

describe('durable world trash', {timeout:30_000}, () => {
  let temp: string
  let opened: Awaited<ReturnType<typeof openDatabase>>
  let registry: ServerRegistry
  let processes: ServerProcessManager
  let backups: ServerBackupService
  let server: string, admin: string, root: string
  const at = '2026-12-16T12:00:00.000Z'
  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'mmsmanager-world-trash-'))
    opened = await openDatabase({ path: join(temp, 'state.sqlite') })
    registry = new ServerRegistry(opened.db, temp, { MMSMANAGER_SERVER_ROOT: join(temp, 'servers') })
    await registry.prepare()
    processes = new ServerProcessManager(opened.db, registry)
    await processes.prepare()
    backups = new ServerBackupService(opened.db, registry, processes)
    await backups.prepare()
    server = randomUUID(); admin = randomUUID()
    root = join(registry.managedRoot, 'fixture')
    await mkdir(join(root, 'world', 'region'), { recursive: true })
    await writeFile(join(root, 'world', 'level.dat'), 'fixture-level')
    await writeFile(join(root, 'world', 'region', 'r.0.0.mca'), 'fixture-region')
    await mkdir(join(root, 'world-extra','DIM-1'),{recursive:true})
    await writeFile(join(root,'world-extra','level.dat'), 'extra-level')
    await writeFile(join(root,'world-extra','DIM-1','data'), Buffer.from([0,3,7,128,255]))
    await writeFile(join(root, 'server.properties'), 'level-name=world\n')
    await opened.db.insert(users).values({ id: admin, username: 'admin', usernameKey: 'admin', displayName: 'Admin', role: 'administrator', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(localServers).values({ id: server, name: 'Fixture', directory: root, source: 'created', software: 'vanilla', version: '1.21.4', jarName: 'server.jar', minMemoryMb: 512, maxMemoryMb: 1024, eula: 'accepted', managed: true, worldFolders: '["world-extra"]', createdBy: admin, createdAt: at, updatedAt: at }).run()
    await opened.db.insert(localServerRuntime).values({ serverId: server, status: 'stopped', updatedAt: at }).run()
  })
  afterEach(async () => { opened.native.close(); await rm(temp, { recursive: true, force: true }) })
  const service = (phase?: (name:string)=>void|Promise<void>) => new ServerWorldTrash(opened.db,registry,processes,backups,Date.now,{phase})
  const move = (svc=service()) => svc.move(server,admin,'world-extra','TRASH world-extra')
  const stored = (id:string,...parts:string[])=>join(temp,'world-trash',server,id,'payload',...parts)
  const missing = (path:string)=>expect(lstat(path)).rejects.toMatchObject({code:'ENOENT'})

  it('round-trips verified bytes and relative public metadata; public source and safety archive never overlap', async () => {
    const {id,safetyBackupId}=await move()
    expect(await readFile(stored(id,'DIM-1','data'))).toEqual(Buffer.from([0,3,7,128,255]))
    expect(service().list(server,admin)).toEqual([expect.objectContaining({id,name:'world-extra',originalPath:'world-extra',phase:'available',pending:false,sizeBytes:16})])
    await missing(join(root,'world-extra'))
    await expect(processes.withServerRemoval(server,'unregister',async()=>true)).rejects.toMatchObject({code:'SERVER_WORLD_TRASH_NOT_EMPTY'})
    await expect(backups.restore(server,admin,safetyBackupId,'RESTORE '+safetyBackupId)).rejects.toMatchObject({code:'SERVER_WORLD_TRASH_NOT_EMPTY'})
    await service().restore(server,admin,id,undefined,'RESTORE world-extra')
    expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('extra-level')
    expect(await readFile(join(root,'world-extra','DIM-1','data'))).toEqual(Buffer.from([0,3,7,128,255]))
    expect(service().list(server,admin)).toEqual([])
    await missing(stored(id))
    await expect(backups.verifyWorldSafetyLocked(server,safetyBackupId,'world-extra')).resolves.toMatchObject({kind:'pre-restore'})
  })
  it('never overwrites a conflicting world; binds confirmation to alternate destination and registers it before publication', async () => {
    const {id}=await move()
    await mkdir(join(root,'WORLD-EXTRA'))
    await writeFile(join(root,'WORLD-EXTRA','level.dat'),'keep')
    await expect(service().restore(server,admin,id,undefined,'RESTORE world-extra')).rejects.toMatchObject({code:'WORLD_CONFLICT'})
    await expect(service().restore(server,admin,id,'world-new','RESTORE world-extra')).rejects.toMatchObject({code:'WORLD_CONFIRMATION_REQUIRED'})
    await service().restore(server,admin,id,'world-new','RESTORE world-new')
    expect(await readFile(join(root,'WORLD-EXTRA','level.dat'),'utf8')).toBe('keep')
    expect(await readFile(join(root,'world-new','level.dat'),'utf8')).toBe('extra-level')
    expect(opened.db.select().from(localServers).get()?.worldFolders).toContain('world-new')
  })
  it('requires explicit confirmations, purges only the selected object, and retains the safety backup', async () => {
    await expect(service().move(server,admin,'world-extra','')).rejects.toMatchObject({code:'WORLD_CONFIRMATION_REQUIRED'})
    const {id,safetyBackupId}=await move()
    await expect(service().purge(server,admin,id,'DELETE world-extra')).rejects.toMatchObject({code:'WORLD_CONFIRMATION_REQUIRED'})
    expect(await readFile(stored(id,'level.dat'),'utf8')).toBe('extra-level')
    await service().purge(server,admin,id,'DELETE '+id)
    await missing(stored(id))
    expect(await readFile(join(root,'world','level.dat'),'utf8')).toBe('fixture-level')
    expect(opened.db.select().from(localServerBackups).where(eq(localServerBackups.id,safetyBackupId)).get()).toBeDefined()
    await expect(backups.deleteBackup(server,safetyBackupId,admin,'DELETE '+safetyBackupId)).rejects.toMatchObject({code:'BACKUP_DELETE_CONFLICT'})
  })
  it.each(['move-copy','move-park','move-clean','restore-copy','restore-publish','restore-clean','purging'])('recovers durable phase %s after reopening SQLite',async phase=>{
    const crash = service(at=>{if(at===phase)throw new Error('test interruption')})
    let id: string
    if(phase.startsWith('move')) {
      await expect(move(crash)).rejects.toThrow('test interruption')
      id=opened.db.select().from(worldTrash).get()!.id
    } else {
      id=(await move()).id
      const op=phase==='purging'?crash.purge(server,admin,id,'DELETE '+id):crash.restore(server,admin,id,undefined,'RESTORE world-extra')
      await expect(op).rejects.toThrow('test interruption')
    }
    await expect(processes.start(server,admin)).rejects.toMatchObject({code:'SERVER_WORLD_RECOVERY_REQUIRED'})
    opened.native.close()
    opened=await openDatabase({path:join(temp,'state.sqlite')})
    registry=new ServerRegistry(opened.db,temp,{MMSMANAGER_SERVER_ROOT:join(temp,'servers')})
    processes=new ServerProcessManager(opened.db,registry)
    backups=new ServerBackupService(opened.db,registry,processes)
    await service().prepare()
    expect(opened.db.select().from(worldTrash).get()?.pending).toBe(false)
    if(phase.startsWith('move')) expect(await readFile(stored(id,'level.dat'),'utf8')).toBe('extra-level')
    if(phase.startsWith('restore')) expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('extra-level')
    expect(await readFile(join(root,'world','level.dat'),'utf8')).toBe('fixture-level')
  })
  it('keeps both trees and blocks start for ambiguous changes; retry works after operator preserves the unexpected tree elsewhere',async ()=>{
    const crash=service(async phase=>{if(phase==='move-clean') {
      await mkdir(join(root,'world-extra'))
      await writeFile(join(root,'world-extra','level.dat'),'unexpected')
    }})
    await expect(move(crash)).rejects.toMatchObject({code:'WORLD_PATH_UNSAFE'})
    const entry=service().list(server,admin)[0]!
    await service().prepare()
    await expect(processes.start(server,admin)).rejects.toMatchObject({code:'SERVER_WORLD_RECOVERY_REQUIRED'})
    expect(await readFile(stored(entry.id,'level.dat'),'utf8')).toBe('extra-level')
    expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('unexpected')
    const {rename}=await import('node:fs/promises')
    await rename(join(root,'world-extra'),join(temp,'preserved-unexpected'))
    await service().recover(server,admin,entry.id)
    expect(await readFile(join(temp,'preserved-unexpected','level.dat'),'utf8')).toBe('unexpected')
    expect(service().list(server,admin)[0]?.phase).toBe('available')
  })
  it('rejects concurrent starts, denies Members and running servers; records no write on a failed safety backup',async()=>{
    await expect(service().move(server,randomUUID(),'world-extra','TRASH world-extra')).rejects.toMatchObject({code:'WORLD_FORBIDDEN'})
    await opened.db.update(localServerRuntime).set({status:'running'}).run()
    await expect(move()).rejects.toMatchObject({code:'WORLD_NOT_STOPPED'})
    await opened.db.update(localServerRuntime).set({status:'stopped'}).run()
    const poor=new ServerBackupService(opened.db,registry,processes,Date.now,{availableBytes:async()=>0})
    await expect(move(new ServerWorldTrash(opened.db,registry,processes,poor))).rejects.toThrow()
    expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('extra-level')
    expect(service().list(server,admin)).toEqual([])
    await move(service(async p=>{if(p==='move-copy') await expect(processes.start(server,admin)).rejects.toMatchObject({code:'SERVER_FILE_BUSY'})}))
  })
  it.each(['link','symlink','overlap','companion','traversal'])('rejects unsafe topology %s without discarding bytes',async bad=>{
    if(bad==='link') await link(join(root,'world','level.dat'),join(root,'world-extra','linked'))
    if(bad==='symlink') await symlink(join(root,'world'),join(root,'world-extra','linked'))
    if(bad==='overlap') await opened.db.update(localServers).set({worldFolders:'["world-extra","world-extra/DIM-1"]'}).run()
    if(bad==='companion') await mkdir(join(root,'world-extra_nether'))
    if(bad==='traversal') await expect(service().move(server,admin,'../world','TRASH ../world')).rejects.toMatchObject({code:'WORLD_PATH_UNSAFE'})
    else await expect(move()).rejects.toThrow()
    expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('extra-level')
    expect(await readFile(join(root,'world','level.dat'),'utf8')).toBe('fixture-level')
  })
  it('fails before detaching source or creating restore intent if either destination volume lacks space',async()=>{
    const full=new ServerWorldTrash(opened.db,registry,processes,backups,Date.now,{availableBytes:async()=>0})
    await expect(move(full)).rejects.toMatchObject({code:'WORLD_NO_SPACE'})
    expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('extra-level')
    expect(service().list(server,admin)).toEqual([])
    const {id}=await move()
    await expect(full.restore(server,admin,id,undefined,'RESTORE world-extra')).rejects.toMatchObject({code:'WORLD_NO_SPACE'})
    expect(await readFile(stored(id,'level.dat'),'utf8')).toBe('extra-level')
    expect(service().list(server,admin)[0]?.phase).toBe('available')
  })
  it('a failed SQLite restore-intent transaction leaves the verified bytes and future retry intact',async()=>{
    const {id}=await move()
    opened.native.exec("CREATE TRIGGER reject_restore BEFORE UPDATE ON world_trash WHEN NEW.phase='restore-copy' BEGIN SELECT RAISE(ABORT,'test DB failure'); END;")
    await expect(service().restore(server,admin,id,'world-new','RESTORE world-new')).rejects.toThrow('test DB failure')
    expect(service().list(server,admin)[0]).toMatchObject({pending:false,phase:'available'})
    expect(await readFile(stored(id,'level.dat'),'utf8')).toBe('extra-level')
    expect(opened.db.select().from(localServers).get()?.worldFolders).not.toContain('world-new')
    opened.native.exec('DROP TRIGGER reject_restore')
    await service().restore(server,admin,id,'world-new','RESTORE world-new')
    expect(await readFile(join(root,'world-new','level.dat'),'utf8')).toBe('extra-level')
  })
  it('blocks start and preserves the trash payload if the post-publication SQLite commit fails',async()=>{
    const {id}=await move()
    opened.native.exec("CREATE TRIGGER reject_commit BEFORE UPDATE ON world_trash WHEN NEW.phase='restore-clean' BEGIN SELECT RAISE(ABORT,'test commit failure'); END;")
    await expect(service().restore(server,admin,id,undefined,'RESTORE world-extra')).rejects.toThrow('test commit failure')
    expect(await readFile(stored(id,'level.dat'),'utf8')).toBe('extra-level')
    expect(await readFile(join(root,'world-extra','level.dat'),'utf8')).toBe('extra-level')
    await expect(processes.start(server,admin)).rejects.toMatchObject({code:'SERVER_WORLD_RECOVERY_REQUIRED'})
    opened.native.exec('DROP TRIGGER reject_commit')
    await service().prepare()
    expect(service().list(server,admin)).toEqual([])
  })
  it('keeps all trash bytes when the verified restore copy cannot be published',async()=>{
    const {id}=await move()
    const failPublish=service(async p=>{if(p==='restore-publish') {
      const file=join(root,'.mmsmanager','world-trash',id,'restoring','level.dat')
      await writeFile(file,'tampered')
    }})
    await expect(failPublish.restore(server,admin,id,undefined,'RESTORE world-extra')).rejects.toThrow()
    expect(await readFile(stored(id,'level.dat'),'utf8')).toBe('extra-level')
    expect(await readFile(stored(id,'DIM-1','data'))).toEqual(Buffer.from([0,3,7,128,255]))
    await missing(join(root,'world-extra'))
  })
  it('protects the true Java-format active level-name and retains a former primary after switching it in Settings',async()=>{
    await writeFile(join(root,'server.properties'),'level-name:world\n')
    await opened.db.update(localServers).set({worldFolders:'[]'}).run()
    await expect(service().move(server,admin,'world','TRASH world')).rejects.toMatchObject({code:'WORLD_PRIMARY_ACTIVE'})
    const manager=new ServerPropertiesManager(opened.db,registry,processes)
    const current=await manager.get(server)
    await manager.update(server,admin,{}, {expectedSha256:current.sha256,advancedProperties:{'level-name':'world-next'},confirmLevelNameChange:true})
    const {id}=await service().move(server,admin,'world','TRASH world')
    await service().restore(server,admin,id,undefined,'RESTORE world')
    expect(await readFile(join(root,'world','level.dat'),'utf8')).toBe('fixture-level')
  })
  it.each(['forge','neoforge'] as const)('supports isolated additional worlds on native %s without permitting alternate mappings',async loader=>{
    await opened.db.update(localServers).set({software:'unknown',loader}).run()
    const {id}=await move()
    expect(service().list(server,admin)[0]?.canRename).toBe(false)
    await expect(service().restore(server,admin,id,'world-clone','RESTORE world-clone')).rejects.toThrow()
    await service().restore(server,admin,id,undefined,'RESTORE world-extra')
  })
})
