import type { OperationId } from '@mmsmanager/shared'
import { allowsLocalActor } from '../auth/delegation.js'
import {nodeDataActor} from '../nodes/data-ledger.js'
import { randomUUID } from 'node:crypto'
import { fsop } from './world-fs.js'
import { dirname, basename, join, relative, resolve, isAbsolute, sep } from 'node:path'
import { and, desc, eq, or } from 'drizzle-orm'
import type { AppDatabase } from '../db/client.js'
import { localServerEvents, localServerRuntime, localServers, users, worldTrash } from '../db/schema.js'
import type { ServerRegistry } from './registry.js'
import type { ServerProcessManager } from './processes.js'
import type { ServerBackupService } from './backups.js'
import { ServerWorldService } from './worlds.js'
import { WorldOperationError } from './world-operations.js'

type Row = typeof worldTrash.$inferSelect
type Manifest = Awaited<ReturnType<ServerBackupService['verifyWorldSafetyLocked']>>
type Entry = Manifest['entries'][number]
type Loc = { private?: boolean; dir: string; rootIdentity: string; name: string; identity: string }
type PhaseHook = { availableBytes?: (target: 'trash' | 'restore') => Promise<number>; phase?: (phase: string) => Promise<void> | void }
const fail = (code: string, message: string): never => { throw new WorldOperationError(code, message) }
const unsafe = (): never => fail('WORLD_PATH_UNSAFE', 'The world location or filesystem identity could not be verified.')
const conflict = (): never => fail('WORLD_CONFLICT', 'A world already exists at the requested location. No files were overwritten.')
const uuid = (id: string) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
const worldName = (s: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(s)
  && !/^(?:mods|plugins|config|libraries|versions|datapacks|kubejs|scripts|crafttweaker|serverconfig|logs|backups|cache|crash-reports|resourcepacks|defaultconfigs)$/i.test(s)
const norm = (v: string) => v.normalize('NFKC').toLowerCase()
const inside = (parent: string, child: string) => { const p = relative(parent, child); return !p || (p !== '..' && !p.startsWith('..' + sep) && !isAbsolute(p)) }
export class ServerWorldTrash {
  constructor(private readonly db: AppDatabase, private readonly servers: ServerRegistry, private readonly processes: ServerProcessManager,
    private readonly backups: ServerBackupService, private readonly now: () => number = Date.now, private readonly hooks: PhaseHook = {}) {}

  private authorize(serverId: string, actor: string, stopped = true, permission?:OperationId) {
    const user = this.db.select().from(users).where(eq(users.id, actor)).get()
    if (!nodeDataActor(serverId,actor) && (user?.role !== 'administrator' || !user.enabled) && (!permission || !allowsLocalActor(this.db,serverId,actor,permission))) fail('WORLD_FORBIDDEN', 'World changes require an Administrator.')
    return this.server(serverId, stopped)
  }
  private server(serverId: string, stopped = true) {
    const srv = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    const rt = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    if (!srv?.managed || srv.source !== 'created' || srv.removedAt || (stopped && rt?.status !== 'stopped')) {
      return fail('WORLD_NOT_STOPPED', 'A confirmed stopped managed server is required.')
    }
    if (!uuid(srv.id) || dirname(resolve(srv.directory)) !== this.servers.managedRoot || resolve(srv.directory) !== srv.directory) unsafe()
    return srv
  }
  private row(serverId: string, id: string) {
    const row = this.db.select().from(worldTrash).where(and(eq(worldTrash.id, id), eq(worldTrash.serverId, serverId))).get()
    if (!row) return fail('WORLD_NOT_FOUND', 'The selected trash item was not found.')
    if (!uuid(row.id) || !uuid(row.safetyBackupId) || !worldName(row.name) || !worldName(row.destination)) unsafe()
    return row
  }
  list(serverId: string, actor: string) {
    this.authorize(serverId, actor, false, (['worlds.trash','worlds.restore','worlds.purge'] as const).find(k=>allowsLocalActor(this.db,serverId,actor,k)))
    return this.db.select().from(worldTrash).where(and(eq(worldTrash.serverId, serverId),
      or(eq(worldTrash.phase, 'available'), eq(worldTrash.pending, true)))).orderBy(desc(worldTrash.createdAt)).all().map(row => ({
      id: row.id, name: row.name, originalPath: row.name, sizeBytes: row.sizeBytes, deletedAt: row.createdAt,
      safetyBackupId: row.safetyBackupId, phase: row.phase, pending: row.pending, canRename: row.canRename,
    }))
  }
  private async manifest(row: Pick<Row,'serverId'|'safetyBackupId'|'name'|'digest'>) {
    const m = await this.backups.verifyWorldSafetyLocked(row.serverId, row.safetyBackupId, row.name)
    if (row.digest && row.digest !== m.archiveSha256) unsafe()
    const entries = m.entries.filter(e => e.path === row.name || e.path.startsWith(row.name + '/')).map(e => ({ ...e, path: e.path.slice(row.name.length + 1) }))
    if (!entries.some(e => e.path === 'level.dat' && e.kind === 'file')) fail('WORLD_SAFETY_INCOMPLETE', 'The verified safety backup does not contain level.dat.')
    return { entries, digest: m.archiveSha256 }
  }
  private async space(args: { dir: string; rootIdentity: string; name: string }, bytes: number, target: 'trash'|'restore') {
    // Fault seam for isolated tests; production always consults the target mount.
    if (this.hooks.availableBytes && await this.hooks.availableBytes(target) < bytes+1024*1024) {
      fail('WORLD_NO_SPACE','There is not enough free space for a verified copy. No unverified data was discarded.')
    }
    await fsop('space',{...args,bytes})
  }
  private paths() {
    const root = join(this.servers.dataDirectory, 'world-trash')
    if (inside(this.servers.managedRoot, root) || inside(root, this.servers.managedRoot)) unsafe()
    return root
  }

  private async layout(serverId: string, name: string, mode: 'move'|'restore'|'alternate', original?: string) {
    if (!worldName(name)) unsafe()
    const server = this.server(serverId)
    let folders: unknown
    try { folders = JSON.parse(server.worldFolders) } catch { return unsafe() }
    if (!Array.isArray(folders) || folders.some((v) => typeof v !== 'string')) return unsafe()
    const worlds = await new ServerWorldService(this.db, this.servers).get(serverId)
    if (worlds.status !== 'available' || !worlds.levelName) return unsafe()
    const folded = norm(name), primary = norm(worlds.levelName), registry = folders as string[]
    const grouped = () => fail('WORLD_GROUP_UNSAFE', 'Linked dimensions, overlapping world folders, or an unknown world layout cannot be changed separately.')
    const core = server.loader ?? server.software
    if (mode === 'move' && primary === folded) fail('WORLD_PRIMARY_ACTIVE', 'Select a different active level-name before moving the primary world to trash.')
    if (!['vanilla','fabric','forge','neoforge','paper'].includes(core)) grouped()
    const suffix = /_(?:nether|the_end)$/i
    if (suffix.test(name) || primary.startsWith(folded + '/') || registry.some(v => norm(v).startsWith(folded + '/') || (norm(v) === folded && v !== name))) grouped()
    const companions = [folded+'_nether',folded+'_the_end']
    const aliases = await fsop<string[]>('aliases',{dir:server.directory,name,folded:[folded,...companions]})
    if (aliases.some(v => companions.includes(norm(v)))) grouped()
    if (aliases.some(v => v !== name) || (mode !== 'move' && aliases.length)) conflict()
    if (mode === 'move' && !worlds.entries.some(e => e.path === name && e.state === 'available')) fail('WORLD_NOT_FOUND','Choose a verified registered world folder.')
    if (mode === 'alternate' && (core !== 'vanilla' || primary === folded || primary === norm(original ?? '')
      || !/^world[-_][a-z0-9][a-z0-9_-]{0,47}$/i.test(name) || registry.some(v => norm(v) === folded))) grouped()
    return { canRename: core === 'vanilla' && primary !== folded, folders: registry, registryRaw: server.worldFolders }
  }

  /** Called under the same exclusive stopped-server lock as the properties publication.
   * Reuse the trash layout checks: no alias, system folder, active level, dimension,
   * nested registration or unrelated sibling dimension group may become the new primary. */
  async verifySwitchTargetLocked(serverId:string,name:string,safetyBackupId:string){
    await this.layout(serverId,name,'move')
    const server=this.server(serverId)
    const {entries}=await this.manifest({serverId,name,safetyBackupId,digest:''})
    const rootIdentity=await fsop('identity',{dir:this.servers.managedRoot,name:basename(server.directory)})
    const identity=await fsop('identity',{dir:server.directory,rootIdentity,name})
    if(!identity||!rootIdentity)unsafe()
    await fsop('check',{dir:server.directory,rootIdentity,name,identity,entries})
  }
  private async shift(row: Row, phase: string, updates: Partial<Row> = {}, performer: string|null = updates.actorId ?? row.actorId) {
    const pending = !['available','restored','purged'].includes(phase)
    this.db.transaction(tx => {
      const result = tx.update(worldTrash).set({ ...updates, phase, pending }).where(and(eq(worldTrash.id,row.id),eq(worldTrash.phase,row.phase))).run()
      if (result.changes !== 1) unsafe()
      tx.insert(localServerEvents).values({serverId:row.serverId,actorUserId:performer,action:'server-world-trash-'+phase,outcome:'success',
        occurredAt:new Date(this.now()).toISOString(),detail:JSON.stringify({itemId:row.id,safetyBackupId:row.safetyBackupId})}).run()
    })
    await this.hooks.phase?.(phase)
    return this.row(row.serverId,row.id)
  }
  async move(serverId: string, actor: string, source: string, confirmation: string) {
    this.authorize(serverId,actor,true,'worlds.trash')
    if (!worldName(source)) unsafe()
    if (confirmation !== 'TRASH '+source) fail('WORLD_CONFIRMATION_REQUIRED','The exact trash confirmation is required.')
    return this.processes.withStoppedServerOperation(serverId, async () => {
      const server = this.authorize(serverId,actor,true,'worlds.trash')
      const config = await this.layout(serverId,source,'move')
      this.paths()
      const serverIdentity = await fsop('identity',{dir:this.servers.managedRoot,name:basename(server.directory)})
      const sourceIdentity = await fsop('identity',{dir:server.directory,rootIdentity:serverIdentity,name:source})
      if (!sourceIdentity || !serverIdentity) unsafe()
      const safetyBackupId = await this.backups.createWorldSafetyLocked(serverId,actor)
      const {entries,digest} = await this.manifest({serverId,safetyBackupId,name:source,digest:''})
      await fsop('check',{dir:server.directory,rootIdentity:serverIdentity,name:source,identity:sourceIdentity,entries})
      const id = randomUUID(), root = this.paths(), sizeBytes = entries.reduce((sum,e)=>sum+e.sizeBytes,0)
      const storageIdentity = await fsop('setup',{dir:this.servers.dataDirectory,segments:['world-trash',serverId,id],exclusive:id})
      const store = join(root,serverId,id)
      await this.space({dir:store,rootIdentity:storageIdentity,name:'payload'},sizeBytes,'trash')
      const holdingIdentity = await fsop('setup',{dir:server.directory,rootIdentity:serverIdentity,segments:['.mmsmanager','world-trash',id],exclusive:id})
      await fsop('probe',{dir:store,rootIdentity:storageIdentity,name:'payload'})
      await fsop('probe',{dir:join(server.directory,'.mmsmanager','world-trash',id),rootIdentity:holdingIdentity,name:'original'})
      const stageIdentity = await fsop('mkdir',{dir:join(server.directory,'.mmsmanager','world-trash',id),rootIdentity:holdingIdentity,name:'restoring'})
      const copyIdentity = await fsop('mkdir',{dir:store,rootIdentity:storageIdentity,name:'payload'})
      this.authorize(serverId,actor,true,'worlds.trash')
      const row: Row = {id,serverId,actorId:actor,name:source,destination:source,sizeBytes,createdAt:new Date(this.now()).toISOString(),phase:'move-copy',
        pending:true,safetyBackupId,digest,serverIdentity,sourceIdentity,storageIdentity,holdingIdentity,copyIdentity,stageIdentity,canRename:config.canRename}
      this.db.transaction(tx => {
        tx.insert(worldTrash).values(row).run()
        tx.insert(localServerEvents).values({serverId,actorUserId:actor,action:'server-world-trash-move-copy',outcome:'success',occurredAt:row.createdAt,
          detail:JSON.stringify({itemId:id,safetyBackupId,source})}).run()
      })
      await this.hooks.phase?.(row.phase)
      await this.run(row,entries,actor)
      return {id,safetyBackupId}
    })
  }
  async restore(serverId: string, actor: string, id: string, newName: string | undefined, confirmation: string) {
    this.authorize(serverId,actor,true,'worlds.restore')
    return this.processes.withStoppedServerOperation(serverId,async () => {
      const row = this.row(serverId,id), dest = newName ?? row.name
      if (row.phase !== 'available') return unsafe()
      if (confirmation !== 'RESTORE '+dest) fail('WORLD_CONFIRMATION_REQUIRED','The exact restore confirmation is required.')
      if (dest !== row.name && !row.canRename) return unsafe()
      const config = await this.layout(serverId,dest,dest === row.name ? 'restore':'alternate',row.name)
      const {entries} = await this.manifest(row)
      const {payload,stage} = this.locations(row)
      await fsop('check',{...payload,entries})
      await this.space(stage,row.sizeBytes,'restore')
      if (await fsop('identity',{...stage}) !== row.stageIdentity) unsafe()
      this.authorize(serverId,actor,true,'worlds.restore')
      // Reserve new names in file ACLs before a single restored byte becomes public.
      const folders = [...new Set([...config.folders,dest])]
      if (folders.length > 100) return unsafe()
      this.db.transaction(tx => {
        if (tx.update(localServers).set({worldFolders:JSON.stringify(folders)}).where(and(eq(localServers.id,serverId),eq(localServers.worldFolders,config.registryRaw))).run().changes !== 1) unsafe()
        if (tx.update(worldTrash).set({actorId:actor,destination:dest,phase:'restore-copy',pending:true}).where(and(eq(worldTrash.id,id),eq(worldTrash.phase,'available'))).run().changes !== 1) unsafe()
        tx.insert(localServerEvents).values({serverId,actorUserId:actor,action:'server-world-trash-restore-copy',outcome:'success',occurredAt:new Date(this.now()).toISOString(),detail:JSON.stringify({itemId:id,destination:dest})}).run()
      })
      await this.hooks.phase?.('restore-copy')
      await this.run(this.row(serverId,id),entries,actor)
      return {id,safetyBackupId:row.safetyBackupId}
    })
  }
  async purge(serverId: string, actor: string, id: string, confirmation: string) {
    this.authorize(serverId,actor,true,'worlds.purge')
    if (confirmation !== 'DELETE '+id) fail('WORLD_CONFIRMATION_REQUIRED','The exact permanent deletion confirmation is required.')
    return this.processes.withStoppedServerOperation(serverId,async () => {
      let row = this.row(serverId,id)
      if (row.phase !== 'available') return unsafe()
      const {entries} = await this.manifest(row)
      await fsop('check',{...this.locations(row).payload,entries})
      this.authorize(serverId,actor,true,'worlds.purge')
      row = await this.shift(row,'purging',{actorId:actor})
      await this.run(row,entries,actor)
      return {id,safetyBackupId:row.safetyBackupId}
    })
  }
  private locations(row: Row) {
    const dir = this.server(row.serverId).directory
    const store = join(this.paths(),row.serverId,row.id), hold = join(dir,'.mmsmanager','world-trash',row.id)
    return {
      live:{dir,rootIdentity:row.serverIdentity,name:row.name,identity:row.sourceIdentity},
      payload:{private:true,dir:store,rootIdentity:row.storageIdentity,name:'payload',identity:row.copyIdentity},
      parked:{private:true,dir:hold,rootIdentity:row.holdingIdentity,name:'original',identity:row.sourceIdentity},
      stage:{private:true,dir:hold,rootIdentity:row.holdingIdentity,name:'restoring',identity:row.stageIdentity},
      dest:{dir,rootIdentity:row.serverIdentity,name:row.destination,identity:row.stageIdentity},
    }
  }
  private async run(row: Row, entries: Entry[], actor?: string) {
    const {live,payload,parked,stage,dest} = this.locations(row)
    const guard = () => actor ? this.authorize(row.serverId,actor,true,row.phase.startsWith('move-')?'worlds.trash':row.phase.startsWith('restore-')?'worlds.restore':row.phase==='purging'?'worlds.purge':undefined) : this.server(row.serverId)
    const check = (v: Loc) => fsop('check',{...v,entries})
    const id = (v: Loc) => fsop('identity',{...v})
    const copy = (a: Loc,b: Loc) => fsop('copy',{...a,entries,toDir:b.dir,toRootIdentity:b.rootIdentity,toName:b.name,toIdentity:b.identity})
    const move = (a: Loc,b: Loc) => fsop('move',{...a,toDir:b.dir,toRootIdentity:b.rootIdentity,toName:b.name})
    const clean = async (v: Loc) => { const current = await id(v); if (current) { guard(); await fsop('clean',{...v,entries}) } }
    guard()
    if (row.phase === 'move-copy') {
      await copy(live,payload); await check(payload)
      row = await this.shift(row,'move-park',{},actor ?? null)
    }
    if (row.phase === 'move-park') {
      await check(payload)
      const s = await id(live), p = await id(parked)
      if (s === live.identity && !p) {
        await this.layout(row.serverId,row.name,'move'); await check(live); guard()
        await move(live,parked)
      } else if (s || p !== parked.identity) unsafe()
      await check(parked)
      row = await this.shift(row,'move-clean',{},actor ?? null)
    }
    if (row.phase === 'move-clean') {
      if (await id(live)) unsafe()
      await this.manifest(row); await check(payload); await clean(parked); await this.shift(row,'available',{},actor ?? null); return
    }
    if (row.phase === 'restore-copy') {
      await copy(payload,stage); await check(stage)
      row = await this.shift(row,'restore-publish',{},actor ?? null)
    }
    if (row.phase === 'restore-publish') {
      await check(payload)
      const staged = await id(stage), installed = await id(dest)
      if (staged === stage.identity && !installed) {
        await this.layout(row.serverId,row.destination,'restore')
        if (row.destination !== row.name) {
          const srv=this.server(row.serverId), inv=await new ServerWorldService(this.db,this.servers).get(row.serverId)
          if ((srv.loader ?? srv.software) !== 'vanilla' || !row.canRename || !inv.levelName || [row.destination,row.name].map(norm).includes(norm(inv.levelName))) unsafe()
        }
        await check(stage); guard(); await move(stage,dest)
      } else if (staged || installed !== stage.identity) conflict()
      await check(dest)
      row = await this.shift(row,'restore-clean',{},actor ?? null)
    }
    if (row.phase === 'restore-clean') {
      // restore-clean is the committed publication record. A housekeeping
      // failure is not a failed restore: report separately and keep the lock.
      await check(dest)
      try {
        await this.manifest(row); await clean(payload); await this.shift(row,'restored',{},actor ?? null)
      } catch {
        fail('WORLD_RESTORE_CLEANUP_PENDING','The world was restored. Private copy cleanup is pending. Server start is blocked; retry recovery.')
      }
      return
    }
    if (row.phase === 'purging') {
      await this.manifest(row); await clean(payload); await this.shift(row,'purged',{},actor ?? null); return
    }
    return unsafe()
  }
  async recover(serverId: string, actor: string, id: string) {
    this.authorize(serverId,actor)
    const release = await this.processes.acquireStoppedServerOperation(serverId,false,true)
    try {
      const row=this.row(serverId,id)
      if (!row.pending) return unsafe()
      this.db.insert(localServerEvents).values({serverId,actorUserId:actor,action:'server-world-trash-recovery-requested',outcome:'success',
        occurredAt:new Date(this.now()).toISOString(),detail:JSON.stringify({itemId:id,phase:row.phase})}).run()
      const {entries}=await this.manifest(row)
      await this.run(row,entries,actor)
      return {id,safetyBackupId:row.safetyBackupId}
    } finally {release()}
  }
  async prepare() {
    for (const row of this.db.select().from(worldTrash).where(eq(worldTrash.pending,true)).all()) {
      let release
      try {
        release=await this.processes.acquireStoppedServerOperation(row.serverId,false,true)
        const valid=this.row(row.serverId,row.id)
        await this.run(valid,(await this.manifest(valid)).entries)
      } catch { /* Leave the durable phase and the persistent start interlock intact. */ }
      finally {release?.()}
    }
  }
}
