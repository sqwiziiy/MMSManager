import { delegatedLaunchPatch, delegatedRamLimit } from '../auth/delegated-launch.js'
import type {NodeLifecycle} from './lifecycle.js'
import {createHash} from 'node:crypto'
import type Database from 'better-sqlite3'
import {nodeJavaId,nodeRuntimeSettings,nodeSoftwareInfo,nodeTaskDefinition,serverRuntimeSettingsUpdateSchema,serverSoftwareChangeRequestSchema,serverRestartScheduleUpdateSchema} from '@mmsmanager/shared'
import type {ServerSoftwareDetection} from '@mmsmanager/shared'
import {z} from '@mmsmanager/shared/file-link'
import type {JavaRuntimeRegistry} from '../servers/java.js'
import type {createLocalProvider} from '../providers/local.js'
import type {ServerProviderRegistry} from '../providers/provider.js'
import {NodeScheduledTasks} from './scheduled-tasks.js'
import {refused} from './file-spool.js'
import {asNodeData,type DataLedger} from './data-ledger.js'

type Local=Awaited<ReturnType<typeof createLocalProvider>>
const javaId=(s:string)=>'j1-'+createHash('sha256').update('node-java-v1\0'+s).digest('hex')
const actor='runtime-service'
const empty=z.object({}).strict()
export function permittedUpgrade(current:string|null,next:string){
  if(current===next)return current!==null
  if(!current||!/^\d+(?:\.\d+){1,2}$/.test(current)||!/^\d+(?:\.\d+){1,2}$/.test(next))return false
  const a=current.split('.').map(Number),b=next.split('.').map(Number)
  for(let i=0;i<3;i++){const diff=(b[i]??0)-(a[i]??0);if(diff)return diff>0}
  return false
}
export class NodeConfiguration {
  lifecycle?:NodeLifecycle
  readonly tasks:NodeScheduledTasks
  private detection=new Map<string,{time:number;value:ServerSoftwareDetection}>()
  private active=new Map<string,{key:string;controller:AbortController;operation:string|null;publishing:boolean}>()
  constructor(private sql:Database.Database,private provider:ServerProviderRegistry,private local:Local,private java:JavaRuntimeRegistry,private ledger:DataLedger,scope:<T>(fn:()=>Promise<T>)=>Promise<T>){
    this.tasks=new NodeScheduledTasks(sql,async(s,a)=>{
      if(this.lifecycle?.blocked(s)||ledger.blocked(s))throw refused('DATA_OPERATION_BUSY_OR_UNCERTAIN')
      if(a==='backup'){await scope(()=>provider.call(s,'backups','create',actor));return}
      if(a==='start'&&!ledger.stopped(s))throw refused('SERVER_NOT_STOPPED')
      if(a!=='start'&&!local.processSession(s))throw refused('PROCESS_NOT_OWNED')
      await local.nodeData.scheduledLifecycle(s,a,actor)
    })
  }
  async recover(){
    const rows=this.sql.prepare("SELECT id,server FROM node_data_receipts WHERE kind='softwareReplace' AND state IN ('running','uncertain') AND object_id='server-software-recovery-required'").all() as {id:string;server:string}[]
    for(const r of rows){
      const row=this.sql.prepare('SELECT name FROM local_servers WHERE id=? AND removed_at IS NULL').get(r.server) as {name:string}|undefined
      if(row&&this.ledger.stopped(r.server))try{
        await asNodeData(r.server,r.id,()=>this.provider.call(r.server,'software','rollback',row.name,actor))
      }catch{ /* Ambiguous: retain the lock and BOTH copies. */ }
    }
  }
  private profile(s:string){return this.sql.prepare('SELECT java_path AS path,java_major AS major,required_java_major AS required,version,coalesce(loader,software) AS software FROM local_servers WHERE id=? AND removed_at IS NULL').get(s) as {path:string|null;major:number|null;required:number|null;version:string|null;software:string}|undefined}
  async runtime(s:string){
    const checked=await this.java.scan()
    const cfg=await this.provider.call(s,'runtimeSettings','get',checked)
    return nodeRuntimeSettings.parse({settings:{...cfg,javaPath:cfg.javaPath?javaId(cfg.javaPath):null},runtimes:checked.slice(0,128).map(r=>({...r,path:javaId(r.path)})),active:this.local.activeProfile(s)})
  }
  async software(s:string){
    const v=this.active.get(s),op=v?.operation?this.local.installs.get(v.operation):null
    let cached=this.detection.get(s)
    if(!cached||Date.now()-cached.time>5_000){
      cached={time:Date.now(),value:await this.provider.call(s,'software','inspect')}
      if(this.detection.size>=128)this.detection.delete(this.detection.keys().next().value!)
      this.detection.set(s,cached)
    }
    return nodeSoftwareInfo.parse({detection:{...cached.value,rollbackAvailable:false},javaMajor:this.profile(s)?.major??null,
      progress:v?{id:v.key,phase:v.publishing?'publishing':!op?'backup':op.status==='downloading'?'downloading':op.status==='validating'||op.status==='completed'?'validating':'catalog',
        percent:op&&op.status!=='completed'?op.progress:null,cancellable:!v.publishing&&!v.controller.signal.aborted}:null})
  }
  cancel(s:string,key:string){
    const v=this.active.get(s)
    if(!v||v.key!==key||v.publishing)throw refused('CANCEL_UNAVAILABLE')
    v.controller.abort()
    return {cancelled:true}
  }
  async submit(s:string,kind:string,key:string,id:string|undefined,body:unknown){
    switch(kind){
      case 'runtimeUpdate':{
        if(body&&typeof body==='object'&&'delegated' in body){
          const {delegated:d}=z.object({delegated:delegatedLaunchPatch}).strict().parse(body)
          if(d.memory&&d.memory.max>delegatedRamLimit())throw refused('RAM_EXCEEDS_HOST_LIMIT')
          const runtimes=await this.java.scan(),selector=d.java?.mode==='manual'?d.java.id:null
          const selected=selector?runtimes.find(x=>javaId(x.path)===selector):null
          if(selector&&!selected)throw refused('NO_COMPATIBLE_JAVA')
          const cfg=await this.provider.call(s,'runtimeSettings','update',actor,current=>serverRuntimeSettingsUpdateSchema.parse({...current,
            ...(d.java?{javaSelectionMode:d.java.mode,javaPath:selected?.path??null}:{}),
            ...(d.memory?{minMemoryMb:d.memory.min,maxMemoryMb:d.memory.max}:{}),...(d.jvm?{jvmOptions:d.jvm}:{})}),runtimes)
          return {settings:{...cfg,javaPath:cfg.javaPath?javaId(cfg.javaPath):null}}
        }
        const input=serverRuntimeSettingsUpdateSchema.parse(body)
        if(input.confirmCompatibilityOverride)throw refused('JAVA_COMPATIBILITY_UNKNOWN')
        const runtimes=await this.java.scan()
        const selector=input.javaSelectionMode==='manual'?nodeJavaId.parse(input.javaPath):null
        const selected=selector?runtimes.find(x=>javaId(x.path)===selector):null
        if(selector&&!selected||input.javaSelectionMode==='auto'&&input.javaPath!==null)throw refused('NO_COMPATIBLE_JAVA')
        const cfg=await this.provider.call(s,'runtimeSettings','update',actor,{...input,javaPath:selected?.path??null},runtimes)
        return {settings:{...cfg,javaPath:cfg.javaPath?javaId(cfg.javaPath):null}}
      }
      case 'softwareReplace':{
        const v=serverSoftwareChangeRequestSchema.parse(body),row=this.profile(s)
        if(!row||!permittedUpgrade(row.version,v.version)||row.software!==v.software)throw refused('SOFTWARE_FORWARD_ONLY')
        if(!row.path||!(await this.java.scan()).some(j=>j.path===row.path))throw refused('JAVA_NOT_VERIFIED')
        const op={key,controller:new AbortController(),operation:null as string|null,publishing:false}
        this.active.set(s,op)
        try{return await this.provider.call(s,'software','replace',v,actor,{signal:op.controller.signal,started:id=>{op.operation=id},publishing:()=>{op.publishing=true}})}
        finally{this.active.delete(s);this.detection.delete(s)}
      }
      case 'restartUpdate':return {automation:await this.provider.call(s,'automation','updateRestart',actor,serverRestartScheduleUpdateSchema.parse(body))}
      case 'jobAck':empty.parse(body);return {automation:await this.provider.call(s,'automation','acknowledge',z.uuid().parse(id),actor)}
      case 'taskCreate':case 'taskEdit':return this.tasks.change(s,kind==='taskEdit'?z.uuid().parse(id):null,nodeTaskDefinition.parse(body))
      case 'taskDelete':empty.parse(body);return this.tasks.change(s,z.uuid().parse(id),null)
    }
    throw refused('UNSUPPORTED_OPERATION')
  }
}
