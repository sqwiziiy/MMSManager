import type Database from 'better-sqlite3'
import {basename,dirname,join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {z} from '@mmsmanager/shared/file-link'
import type {createLocalProvider} from '../providers/local.js'
import {fsop} from '../servers/world-fs.js'
import type {DataLedger} from './data-ledger.js'
import {refused} from './file-spool.js'
type Local=Awaited<ReturnType<typeof createLocalProvider>>
type Row={id:string;name:string;directory:string;managed:number;source:string;removed_at:string|null;version:string|null;software:string;port:number|null}
type Intent={server:string;state:string;identity:string;park:string|null;backup:string|null}
type Entry={path:string;kind:string;sha256:string|null;sizeBytes:number}
const actor='runtime-service',idOf=async(path:string)=>fsop('identity',{dir:dirname(path),name:basename(path)})
const nameBody=z.object({name:z.string().trim().min(1).max(60).refine(v=>!/[\p{C}]/u.test(v))}).strict()
const confirmBody=z.object({confirmation:z.string().max(60)}).strict()
export class NodeLifecycle {
  constructor(private sql:Database.Database,private local:Local,private ledger:DataLedger,private dir:string){
    sql.exec(`CREATE TABLE IF NOT EXISTS node_registry_intents(server TEXT PRIMARY KEY REFERENCES local_servers(id), state TEXT NOT NULL,identity TEXT NOT NULL,park TEXT,backup TEXT);
     CREATE TABLE IF NOT EXISTS node_delete_previews(server TEXT PRIMARY KEY REFERENCES local_servers(id),id TEXT NOT NULL,backup TEXT NOT NULL,identity TEXT NOT NULL,expires INTEGER NOT NULL);
     CREATE TABLE IF NOT EXISTS node_private_cleanups(server TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(server,id));`)
  }
  private row(s:string){
    const row=this.sql.prepare('SELECT id,name,directory,source,managed,removed_at,version,software,port FROM local_servers WHERE id=?').get(s) as Row|undefined
    if(!row)throw refused('REMOTE_SERVER_NOT_FOUND');return row
  }
  private intent(s:string){return this.sql.prepare('SELECT * FROM node_registry_intents WHERE server=?').get(s) as Intent|undefined}
  blocked(s:string){return !!this.sql.prepare("SELECT 1 FROM node_registry_intents WHERE server=? AND state<>'active'").get(s)}
  retained(){
    return (this.sql.prepare("SELECT l.id,l.name,l.software,l.version,l.port,l.managed,i.state FROM local_servers l JOIN node_registry_intents i ON i.server=l.id WHERE l.removed_at IS NOT NULL AND i.state<>'deleted' LIMIT 128").all() as (Row&{state:string})[]).map(r=>({id:r.id,name:r.name,software:r.software,version:r.version,port:r.port,managed:!!r.managed,state:'unavailable' as const,lastExitCode:null,generation:r.state==='retained'?'lifecycle:retained':'lifecycle:ambiguous'}))
  }
  private set(s:string,state:string,identity:string,park:string|null=null,backup:string|null=null){
    this.sql.prepare('INSERT INTO node_registry_intents VALUES(?,?,?,?,?) ON CONFLICT(server) DO UPDATE SET state=excluded.state,identity=excluded.identity,park=excluded.park,backup=excluded.backup').run(s,state,identity,park,backup)
  }
  private mark(s:string,action:string,detail:unknown){
    this.sql.prepare("INSERT INTO local_server_events(server_id,actor_user_id,action,outcome,occurred_at,detail) VALUES(?,?,?,'success',?,?)").run(s,actor,action,new Date().toISOString(),JSON.stringify(detail))
  }
  private readonly cutoff=32768
  private recoveryRows(s:string){
    const rows=this.sql.prepare("SELECT action,detail FROM local_server_events WHERE server_id=? AND action IN ('server-software-replaced','server-software-recovery-required','server-software-rolled-back') ORDER BY id DESC LIMIT 512").all(s) as {action:string;detail:string}[]
    const known=new Map<string,{terminal:boolean;backup:string|null}>()
    for(const row of rows){
      const d=JSON.parse(row.detail) as {rollbackId?:string;backupId?:string};if(!z.uuid().safeParse(d.rollbackId).success)continue
      const id=d.rollbackId!,r=known.get(id)??{terminal:row.action!=='server-software-recovery-required',backup:null}
      if(z.uuid().safeParse(d.backupId).success)r.backup=d.backupId!
      known.set(id,r)
    }
    return known
  }
  private async recoveries(s:string){
    const known=this.recoveryRows(s),records=[] as {id:string;bytes:number;eligible:boolean}[]
    const root=join(this.dir,'node-software-recovery',s)
    const rootId=await idOf(root).catch(()=>null)
    if(!rootId)return records
    const current=known.keys().next().value
    const names=await fsop<string[]>('recovery-list',{dir:dirname(root),anchorDir:this.dir,name:s,private:true})
    for(const id of names){
      const identity=await idOf(join(root,id));if(!identity)continue
      const bytes=await fsop<number>('recovery-size',{dir:root,anchorDir:this.dir,name:id,identity,rootIdentity:rootId,private:true}).catch(()=>null)
      const pending=this.sql.prepare("SELECT 1 FROM node_private_cleanups WHERE server=? AND id=?").get(s,id)
      const r=known.get(id)
      records.push({id,bytes:bytes??0,eligible:bytes!==null&&id!==current&&r?.terminal===true&&!!r.backup&&!pending&&!this.ledger.blocked(s)&&!this.blocked(s)})
    }return records
  }
  async status(s:string){const row=this.row(s),i=this.intent(s)
    const state=i?.state==='retained'&&row.removed_at?'retained':i?.state==='deleted'?'deleted':row.removed_at||i&&i.state!=='active'?'ambiguous':'active'
    return {name:row.name,managed:!!row.managed,state,canDelete:state==='active'&&row.source==='created'&&!!row.managed&&this.ledger.stopped(s)&&!this.ledger.blocked(s),records:await this.recoveries(s)}
  }
  private async verified(s:string,id:string,directory:string){
    const m=await this.local.nodeData.manifest(s,id)
    if(dirname(resolve(directory))!==this.local.inventory.managedRoot)throw refused('UNSAFE_SERVER_DIRECTORY')
    const root=dirname(directory),loc={dir:root,anchorDir:this.dir,rootIdentity:await idOf(root),name:basename(directory),identity:await idOf(directory)}
    const entries=[{path:'',kind:'directory',sizeBytes:0,sha256:null},...m.entries.filter(e=>e.path!=='.mmsmanager'&&!e.path.startsWith('.mmsmanager/'))]
    const paths=entries.filter(e=>e.path).map(e=>e.path),bytes=entries.reduce((a,e)=>a+e.sizeBytes,0)
    if(Buffer.byteLength(JSON.stringify(paths))>this.cutoff-512)throw refused('DELETION_PREVIEW_TOO_LARGE')
    await fsop('lifecycle-check',{...loc,entries})
    return {entries,paths,bytes,loc}
  }
  async submit(s:string,kind:string,key:string,body:unknown){
    const row=this.row(s),i=this.intent(s)
    if(kind==='serverRestore'){
      if(confirmBody.parse(body).confirmation!==row.name||!row.removed_at||i?.state!=='retained'||!i.identity||await idOf(row.directory)!==i.identity)throw refused('INSTANCE_CHANGED')
      this.ledger.prepareRegistration(s, 'serverRestore')
      await this.local.provider.operations.registrations!.restoreUnregistered(s,actor,()=>{
        this.set(s,'active',i.identity)
        this.ledger.commitRegistration(s,'serverRestore')
      })
      return {restored:true}
    }
    if(this.blocked(s)||row.removed_at)throw refused('INSTANCE_NOT_ACTIVE')
    if(kind==='serverRename'){
      const {name}=nameBody.parse(body)
      const duplicate=(this.sql.prepare('SELECT name FROM local_servers WHERE id<>? AND removed_at IS NULL').all(s) as {name:string}[]).some(v=>name.normalize('NFKC').toLowerCase()===v.name.normalize('NFKC').toLowerCase())
      if(duplicate)throw refused('SERVER_NAME_CONFLICT')
      // No await between the unique-name check and registry update.
      this.sql.transaction(()=>{this.sql.prepare('UPDATE local_servers SET name=?,updated_at=? WHERE id=? AND removed_at IS NULL').run(name,new Date().toISOString(),s);this.mark(s,'server-metadata-updated',{})}).immediate()
      return {id:s,name}
    }
    if(kind==='serverUnregister'){
      if(confirmBody.parse(body).confirmation!==row.name)throw refused('SERVER_NAME_CONFIRMATION_MISMATCH')
      const identity=await idOf(row.directory);if(!identity)throw refused('INSTANCE_CHANGED')
      this.ledger.prepareRegistration(s, 'serverUnregister')
      await this.local.provider.operations.registrations!.remove(s,'unregister',row.name,actor,()=>{
        this.set(s,'retained',identity)
        this.ledger.commitRegistration(s,'serverUnregister')
      })
      return {retained:true}
    }
    return this.local.nodeData.withRemoval(s,'permanent',async()=>{
      this.local.nodeData.requireClearForRemoval(s)
      if(!row.managed||row.source!=='created'||!this.ledger.stopped(s))throw refused('MANAGED_STOPPED_REQUIRED')
      if(kind==='recoveryClean'){
        const v=z.object({id:z.uuid(),confirmation:z.string()}).strict().parse(body)
        if(v.confirmation!=='CLEAN '+v.id||!(await this.recoveries(s)).some(r=>r.id===v.id&&r.eligible))throw refused('RECOVERY_RECORD_PROTECTED')
        const backup=this.recoveryRows(s).get(v.id)?.backup;if(!backup)throw refused('SAFETY_BACKUP_REQUIRED')
        await this.local.nodeData.verifyRecovery(s,backup)
        const dir=join(this.dir,'node-software-recovery',s),where={dir,anchorDir:this.dir,rootIdentity:await idOf(dir),name:v.id,identity:await idOf(join(dir,v.id)),private:true}
        const entries=await fsop<Entry[]>('recovery-scan',where),bytes=entries.reduce((n,e)=>n+e.sizeBytes,0)
        this.sql.prepare("INSERT INTO node_private_cleanups VALUES(?,?,'cleaning',?)").run(s,v.id,bytes)
        // Give each cleanup its own private discard namespace.
        await fsop('backup-clean',{...where,operation:key,entries})
        this.sql.prepare("UPDATE node_private_cleanups SET state='completed' WHERE server=? AND id=?").run(s,v.id)
        return {id:v.id,bytes}
      }
      if(kind==='serverPrepare'){
        z.object({}).strict().parse(body)
        const backupId=await this.local.nodeData.safety(s,actor),v=await this.verified(s,backupId,row.directory)
        this.sql.prepare('INSERT OR REPLACE INTO node_delete_previews VALUES(?,?,?,?,?)').run(s,key,backupId,v.loc.identity,Date.now()+600000)
        return {previewId:key,backupId,paths:v.paths,bytes:v.bytes}
      }
      if(kind!=='serverDelete')throw refused('UNSUPPORTED_OPERATION')
      const request=z.object({previewId:z.uuid(),confirmation:z.string()}).strict().parse(body)
      const preview=this.sql.prepare('SELECT backup,identity FROM node_delete_previews WHERE server=? AND id=? AND expires>?').get(s,request.previewId,Date.now()) as {backup:string;identity:string}|undefined
      if(request.confirmation!==row.name||!preview)throw refused('DELETE_CONFIRMATION_REQUIRED')
      const v=await this.verified(s,preview.backup,row.directory)
      if(preview.identity!==v.loc.identity)throw refused('INSTANCE_CHANGED')
      const park=join(this.dir,'node-lifecycle-recovery',key),parkId=await fsop('setup',{dir:this.dir,segments:['node-lifecycle-recovery',key],exclusive:key})
      this.sql.transaction(()=>{
        this.set(s,'quarantining',preview.identity,key,preview.backup)
        this.sql.prepare('UPDATE local_servers SET removed_at=? WHERE id=? AND removed_at IS NULL').run(new Date().toISOString(),s)
        this.sql.prepare('DELETE FROM node_delete_previews WHERE server=?').run(s)
        this.mark(s,'node-server-delete-intent',{key,backup:preview.backup})
      }).immediate()
      await fsop('move',{...v.loc,toDir:park,toRootIdentity:parkId,toName:'game'})
      const target={dir:park,anchorDir:this.dir,rootIdentity:parkId,name:'game',identity:preview.identity,private:true,entries:v.entries}
      await fsop('lifecycle-check',target)
      this.set(s,'purging',preview.identity,key,preview.backup)
      await fsop('lifecycle-clean',target)
      this.sql.transaction(()=>{this.set(s,'deleted',preview.identity,key,preview.backup);this.mark(s,'node-server-deleted',{key,backup:preview.backup,manifest:createHash('sha256').update(JSON.stringify(v.entries)).digest('hex')})}).immediate()
      return {deleted:true,backupId:preview.backup}
    })
  }
}
