import { withProcessOperation } from '../servers/process-exit.js'
import {randomUUID} from 'node:crypto'
import type Database from 'better-sqlite3'
import {nodeTaskDefinition,nodeTaskList,type NodeTaskDefinition} from '@mmsmanager/shared'
import {nextAutomationInstant} from '../servers/automation.js'
import {refused} from './file-spool.js'
type Action=NodeTaskDefinition['action']
type Row={id:string;server:string;spec:string;next:number|null;watermark:number|null}
const grace=60_000
/** The node is the sole clock and executor. Claim and advance BEFORE effects; no command is queued on the panel. */
export class NodeScheduledTasks {
  private timer?:NodeJS.Timeout
  private active?:Promise<void>
  constructor(private sql:Database.Database,private run:(server:string,action:Action)=>Promise<void>,private now:()=>number=Date.now){
    sql.exec(`CREATE TABLE IF NOT EXISTS node_lifecycle_tasks(id TEXT PRIMARY KEY,server TEXT NOT NULL REFERENCES local_servers(id),spec TEXT NOT NULL,next INTEGER,watermark INTEGER);
      CREATE INDEX IF NOT EXISTS node_tasks_due ON node_lifecycle_tasks(next);
      CREATE TABLE IF NOT EXISTS node_lifecycle_runs(id TEXT PRIMARY KEY,task TEXT NOT NULL,server TEXT NOT NULL,action TEXT NOT NULL,scheduled INTEGER NOT NULL,finished TEXT,result TEXT NOT NULL,code TEXT,UNIQUE(task,scheduled));
      CREATE INDEX IF NOT EXISTS node_runs_server ON node_lifecycle_runs(server,scheduled DESC);`)
    if(!(sql.pragma('table_info(node_lifecycle_tasks)') as {name:string}[]).some(c=>c.name==='watermark')){
      sql.transaction(()=>{
        sql.exec('ALTER TABLE node_lifecycle_tasks ADD COLUMN watermark INTEGER; UPDATE node_lifecycle_tasks SET watermark=(SELECT max(scheduled) FROM node_lifecycle_runs WHERE task=node_lifecycle_tasks.id)')
      }).immediate()
    }
    sql.prepare("UPDATE node_lifecycle_runs SET result='interrupted',code='SUPERVISOR_INTERRUPTED',finished=? WHERE result='running'").run(new Date(now()).toISOString())
  }
  start(){this.timer=setInterval(()=>{void this.tick().catch(()=>{})},1000);this.timer.unref()}
  async stop(){clearInterval(this.timer);await this.active}
  list(server:string){
    const tasks=(this.sql.prepare('SELECT * FROM node_lifecycle_tasks WHERE server=? ORDER BY rowid LIMIT 32').all(server) as Row[]).map(r=>({...nodeTaskDefinition.parse(JSON.parse(r.spec)),id:r.id,next:r.next===null?null:new Date(r.next).toISOString()}))
    const history=(this.sql.prepare('SELECT id,task,action,scheduled,finished,result,code FROM node_lifecycle_runs WHERE server=? ORDER BY scheduled DESC,id LIMIT 50').all(server) as {scheduled:number}[]).map(r=>({...r,scheduled:new Date(r.scheduled).toISOString()}))
    return nodeTaskList.parse({tasks,history})
  }
  private next(spec:NodeTaskDefinition,after:number){
    try {new Intl.DateTimeFormat('en',{timeZone:spec.timeZone}).format(after)} catch {throw refused('SCHEDULE_TIME_ZONE_INVALID')}
    if(!spec.enabled)return null
    if(spec.frequency==='once'){
      const at=spec.at&&Date.parse(spec.at)
      if(!at||!Number.isSafeInteger(at)||at<=after)throw refused('SCHEDULE_FUTURE_REQUIRED')
      return at
    }
    if(spec.at!==null||spec.frequency==='weekly'&&spec.weekday===null)throw refused('SCHEDULE_INVALID')
    return nextAutomationInstant({...spec,frequency:spec.frequency},after)
  }
  change(server:string,id:string|null,value:NodeTaskDefinition|null){
    const now=this.now()
    return this.sql.transaction(()=>{
      if(id&&!this.sql.prepare('SELECT 1 FROM node_lifecycle_tasks WHERE id=? AND server=?').get(id,server))throw refused('TASK_NOT_FOUND')
      if(id&&this.sql.prepare("SELECT 1 FROM node_lifecycle_runs WHERE task=? AND result='running'").get(id))throw refused('SCHEDULE_BUSY')
      const prev=id?this.sql.prepare('SELECT watermark FROM node_lifecycle_tasks WHERE id=? AND server=?').get(id,server) as {watermark:number|null}|undefined:undefined
      const next=value?this.next(value,Math.max(now,prev?.watermark??0)):null
      if(!value){this.sql.prepare('DELETE FROM node_lifecycle_tasks WHERE server=? AND id=?').run(server,id)}
      else if(id)this.sql.prepare('UPDATE node_lifecycle_tasks SET spec=?,next=? WHERE server=? AND id=?').run(JSON.stringify(value),next,server,id)
      else{
        if(this.sql.prepare('SELECT 1 FROM node_lifecycle_tasks WHERE server=? LIMIT 1 OFFSET 31').get(server))throw refused('SCHEDULE_LIMIT')
        this.sql.prepare('INSERT INTO node_lifecycle_tasks (id,server,spec,next) VALUES(?,?,?,?)').run(randomUUID(),server,JSON.stringify(value),next)
      }
      this.sql.prepare("INSERT INTO local_server_events(server_id,actor_user_id,action,outcome,occurred_at,detail) VALUES(?,'runtime-service','node-task-updated','success',?,'{}')").run(server,new Date(now).toISOString())
      return this.list(server)
    }).immediate()
  }
  tick(){return this.active??=this.due().finally(()=>{this.active=undefined})}
  private async due(){
    const at=this.now()
    const rows=this.sql.prepare('SELECT * FROM node_lifecycle_tasks WHERE next<=? ORDER BY next,id LIMIT 32').all(at) as Row[]
    for(const row of rows){
      const now=this.now(),slot=row.next!,stale=now-slot>grace
      const spec=nodeTaskDefinition.parse(JSON.parse(row.spec))
      const id=randomUUID()
      const claimed=this.sql.transaction(()=>{
        const next=spec.frequency==='once'?null:this.next(spec,Math.max(now,slot))
        // Editing or disabling a task invalidates a batch selected earlier.
        const n=this.sql.prepare('UPDATE node_lifecycle_tasks SET spec=?,next=?,watermark=max(coalesce(watermark,0),?) WHERE id=? AND spec=? AND next=?').run(JSON.stringify({...spec,enabled:next!==null}),next,slot,row.id,row.spec,slot)
        if(!n.changes)return false
        if(row.watermark!==null&&slot<=row.watermark)return false
        this.sql.prepare('INSERT INTO node_lifecycle_runs VALUES(?,?,?,?,?,?,?,?)').run(id,row.id,row.server,spec.action,slot,stale?new Date(now).toISOString():null,stale?'missed':'running',stale?'MISSED_WINDOW':null)
        this.sql.prepare("DELETE FROM node_lifecycle_runs WHERE id IN (SELECT id FROM node_lifecycle_runs WHERE server=? AND result<>'running' ORDER BY scheduled DESC,id LIMIT -1 OFFSET 500)").run(row.server)
        return true
      }).immediate()
      if(!claimed||stale)continue
      let code:string|null=null
      try{
        const action=spec.action
        if(action==='backup')await this.run(row.server,action)
        else await withProcessOperation({kind:'schedule',action,id},()=>this.run(row.server,action))
      }catch(e){const c=(e as {code?:unknown})?.code;code=typeof c==='string'&&/^[A-Z_0-9]{1,80}$/.test(c)?c:'SCHEDULE_ACTION_FAILED'}
      this.sql.prepare('UPDATE node_lifecycle_runs SET finished=?,result=?,code=? WHERE id=?').run(new Date(this.now()).toISOString(),code&&/TIMEOUT|UNCONFIRMED|UNCERTAIN/.test(code)?'interrupted':code?'failed':'succeeded',code,id)
    }
  }
}
