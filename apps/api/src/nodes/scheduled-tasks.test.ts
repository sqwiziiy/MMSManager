import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import Database from 'better-sqlite3'
import {randomUUID} from 'node:crypto'
import type {NodeTaskDefinition} from '@mmsmanager/shared'
import {nodeJavaId,serverRuntimeSettingsUpdateSchema} from '@mmsmanager/shared'
import {NodeScheduledTasks} from './scheduled-tasks.js'
import {permittedUpgrade} from './configuration.js'
const day=86_400_000
const instant=(utc:string)=>Date.parse(utc)
describe('node-owned schedules and version contracts',()=>{
 let db:Database.Database, now:number, tasks:NodeScheduledTasks
 const s=randomUUID(),other=randomUUID(),run=vi.fn<(server:string,action:NodeTaskDefinition['action'])=>Promise<void>>()
 const daily:NodeTaskDefinition={enabled:true,action:'restart',frequency:'daily',localTime:'02:30',timeZone:'Europe/Paris',at:null,weekday:null}
 const once=(at:number):NodeTaskDefinition=>({...daily,frequency:'once',at:new Date(at).toISOString()})
 beforeEach(()=>{
   db=new Database(':memory:')
   db.exec('CREATE TABLE local_servers(id TEXT PRIMARY KEY);CREATE TABLE local_server_events(server_id TEXT,actor_user_id TEXT,action TEXT,outcome TEXT,occurred_at TEXT,detail TEXT)')
   for(const id of [s,other])db.prepare('INSERT INTO local_servers VALUES (?)').run(id)
   now=instant('2026-03-28T15:00:00Z')
   run.mockReset();run.mockImplementation(async()=>{})
   tasks=new NodeScheduledTasks(db,run,()=>now)
 })
 afterEach(()=>db.close())
 it('claims once before execution, and persists completion across a restart',async()=>{
   const slot=now+1000
   tasks.change(s,null,once(slot));now=slot
   await Promise.all([tasks.tick(),tasks.tick()])
   const restarted=new NodeScheduledTasks(db,run,()=>now)
   await restarted.tick()
   expect(run).toHaveBeenCalledTimes(1)
   expect(restarted.list(s)).toMatchObject({tasks:[{enabled:false,next:null}],history:[{result:'succeeded'}]})
 })
 it('keeps task IDs and task history isolated by server, including updates and deletion',async()=>{
   const [task]=tasks.change(s,null,once(now+100)).tasks
   expect(()=>tasks.change(other,task!.id,null)).toThrow()
   tasks.change(s,task!.id,{...once(now+100),enabled:false})
   now+=200;await tasks.tick();expect(run).not.toHaveBeenCalled()
   tasks.change(s,task!.id,once(now+100))
   now+=100;await tasks.tick()
   tasks.change(s,task!.id,null)
   expect(tasks.list(s)).toMatchObject({tasks:[],history:[{action:'restart',result:'succeeded'}]})
   expect(tasks.list(other)).toEqual({tasks:[],history:[]})
 })
 it('records missed and interrupted work without catch-up or disposal of uncertainty',async()=>{
   const slot=now+100
   const [t]=tasks.change(s,null,once(slot)).tasks
   now+=62_000;await tasks.tick();expect(run).not.toHaveBeenCalled()
   db.prepare("UPDATE node_lifecycle_runs SET result='running',finished=NULL WHERE task=?").run(t!.id)
   tasks=new NodeScheduledTasks(db,run,()=>now)
   await tasks.tick()
   expect(tasks.list(s).history[0]).toMatchObject({result:'interrupted',code:'SUPERVISOR_INTERRUPTED'})
   expect(run).not.toHaveBeenCalled()
 })
 it('executes a skipped spring wall time at first valid minute and ambiguous fall time only once',async()=>{
   const [task]=tasks.change(s,null,daily).tasks
   expect(task!.next).toBe('2026-03-29T01:00:00.000Z')
   now=instant(task!.next!);await tasks.tick()
   now=instant('2026-10-24T13:00:00Z')
   const [fall]=tasks.change(s,task!.id,daily).tasks
   expect(fall!.next).toBe('2026-10-25T00:30:00.000Z')
   now=instant(fall!.next!);await tasks.tick();now+=3600000;await tasks.tick()
   expect(run).toHaveBeenCalledTimes(2)
 })
 it('does not reissue a claimed slot after full history pruning, backward clock, task edit and supervisor restart',async()=>{
   const [task]=tasks.change(s,null,daily).tasks, slot=instant(task!.next!)
   now=slot;await tasks.tick();db.exec('DELETE FROM node_lifecycle_runs')
   tasks=new NodeScheduledTasks(db,run,()=>now)
   now-=day
   expect(instant(tasks.change(s,task!.id,daily).tasks[0]!.next!)).toBeGreaterThan(slot)
   now=slot;await tasks.tick();expect(run).toHaveBeenCalledTimes(1)
 })
 it('preserves conflicts as failures and ambiguous process readiness as interrupted, never invents success',async()=>{
   for (const [code,result] of [['SCHEDULED_CONFLICT','failed'],['RESTART_READINESS_TIMEOUT','interrupted']]){
     run.mockRejectedValueOnce(Object.assign(Error('example'),{code}))
     tasks.change(s,null,once(now+500));now+=500;await tasks.tick()
     expect(tasks.list(s).history[0]).toMatchObject({result,code})
   }
 })
 it('bounds schedule cardinality and rejects unknown timezones and already expired one-shot submissions',()=>{
   expect(()=>tasks.change(s,null,{...daily,timeZone:'Not-A-Timezone'})).toThrow()
   expect(()=>tasks.change(s,null,once(now))).toThrow()
   for(let i=0;i<32;i++)tasks.change(s,null,once(now+1000))
   expect(()=>tasks.change(s,null,once(now+1000))).toThrow()
 })
 it('rejects downgrades and unknown cross-version ordering; opaque Java IDs never contain a path',()=>{
   expect(permittedUpgrade('1.21.4','1.21.5')).toBe(true)
   expect(permittedUpgrade('1.21.5','1.21.4')).toBe(false)
   expect(permittedUpgrade('snapshot','1.21.5')).toBe(false)
   expect(permittedUpgrade('snapshot','snapshot')).toBe(true)
   expect(nodeJavaId.safeParse('/usr/bin/java').success).toBe(false)
   expect(serverRuntimeSettingsUpdateSchema.safeParse({jvmOptions:{collector:'default',additionalArgs:['unmanaged flag']}}).success).toBe(false)
 })
})
