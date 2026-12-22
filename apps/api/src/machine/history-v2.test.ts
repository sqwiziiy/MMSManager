import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Sqlite from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Minute } from '@mmsmanager/shared/telemetry'
import { openDatabase } from '../db/client.js'
import { TelemetryStore } from '../nodes/telemetry-store.js'
import { HistoryV2 } from './history-v2.js'

const DAY=86400000, id=randomUUID(), server=randomUUID()
const sample=(at:number,n:number,x:number):Minute=>({at,scope:server,samples:n,rev:at+10,cpu:[n,n*x,x],ram:[0,0,null],players:[1,0,0],observedRunningMs:0})
describe('historical statistics storage',()=>{
  let sql:Awaited<ReturnType<typeof openDatabase>>,hist:HistoryV2,now:number,link:TelemetryStore
  const get=(date:string,zone='UTC')=>hist.range({node:id,scope:server,timeZone:zone,from:date,to:date})
  beforeEach(async()=>{
    sql=await openDatabase({path:':memory:'});now=Date.parse('2026-03-29T23:00:00Z')
    sql.native.prepare('INSERT INTO agent_nodes(id,name) VALUES (?,?)').run(id,'test')
    hist=new HistoryV2(sql.db,'Europe/Paris',()=>now);link=new TelemetryStore(sql.db,()=>now)
  })
  afterEach(()=>sql.native.close())
  it('deduplicates cumulative corrections, preserves per-metric denominators, actual gaps, exact zero, and daily peaks after both compactions',()=>{
    const a=Date.parse('2026-03-28T23:01Z')
    const first=sample(a,2,60),b=sample(a+3*3600000,8,10)
    const batch={id:randomUUID(),minutes:[first,b],events:[]}
    expect(link.ingest(id,batch)).toBe(true)
    const revised={...first,rev:first.rev+1,cpu:[2,60,30] as Minute['cpu'],rxBytes:12,diskPeakBytes:256}
    link.ingest(id,{...batch,minutes:[revised]});link.ingest(id,batch)
    const original=get('2026-03-29','Europe/Paris')
    expect(original.to-original.from).toBe(23*3600000)
    expect(original.summary).toMatchObject({samples:10,coveredMinutes:2,cpuAvg:14,cpuPeak:30,ramAvg:null,playersAvg:0,observedRunningMs:null,rxBytes:12,diskPeakBytes:256})
    now+=370*DAY
    expect(hist.maintain(10)).toBeGreaterThan(0)
    const archive=get('2026-03-29','Europe/Paris')
    expect(archive.summary).toEqual(original.summary);expect(archive.detail).toBe('day')
    expect(archive.points).toHaveLength(1)
    expect(get('2026-03-29','Asia/Kathmandu').partialBoundaries).toBe(true)
    expect(get('2026-03-29','Asia/Kathmandu').summary.cpuAvg).toBeNull()
  })
  it('does not re-count a redelivered lifecycle event and contact loss survives legacy pruning without manufacturing a stop',()=>{
    const at=now-60000,event={id:randomUUID()+':s',at,serverId:server,type:'server_started' as const}
    link.ingest(id,{id:randomUUID(),minutes:[],events:[event]})
    sql.native.prepare("INSERT INTO remote_telemetry_outages(node,started,ended,reason) VALUES(?,?,?,'transport')").run(id,at,now)
    link.ingest(id,{id:randomUUID(),minutes:[],events:[event]})
    now+=31*DAY;link.prune(id);hist.maintain(100)
    const day=get('2026-03-29')
    expect(day.summary).toMatchObject({starts:1,stops:0,crashes:0,coveredMinutes:0});expect(day.outages).toEqual([{from:at,to:at+60000,reason:'transport'}])
  })
  it('compaction rollback retains the exact source observation if disk writes fail',()=>{
    const a=now-60000;hist.remote(id,sample(a,5,20));now+=31*DAY
    sql.native.exec("CREATE TRIGGER stop_compaction BEFORE DELETE ON history_v2_bins WHEN OLD.tier=0 BEGIN SELECT raise(ABORT,'disk fault');END")
    expect(()=>hist.maintain()).toThrow('disk fault')
    expect(hist.storage().rows).toEqual({minute:1,hour:0,day:0})
    sql.native.exec('DROP TRIGGER stop_compaction');hist.maintain()
    expect(get('2026-03-29').summary.cpuAvg).toBe(20)
  })
  it('enforces quota before ACK, and retries the original batch without double counting once there is room',()=>{
    // Fill an isolated database to the minimum practical configuration; no global SQLite page limit.
    hist.configure({minuteDays:3,hourDays:365,dayDays:null,quotaMiB:16})
    sql.native.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<16383)
      INSERT INTO history_v2_bins(node,scope,tier,at,end) SELECT 'local','host',0,(i+1)*60000,(i+2)*60000 FROM n`)
    const m=sample(now-60000,2,5),batch={id:randomUUID(),minutes:[m],events:[]}
    expect(link.ingest(id,batch)).toBe(false)
    expect(hist.storage().quotaReached).toBe(true)
    expect(sql.native.prepare('SELECT count(*) n FROM remote_telemetry_minutes').get()).toEqual({n:0})
    hist.configure({minuteDays:3,hourDays:365,dayDays:null,quotaMiB:32})
    expect(link.ingest(id,batch)).toBe(true);expect(link.ingest(id,batch)).toBe(true);expect(get('2026-03-29').summary.samples).toBe(2)
  })
  it('requires a current preview, affects only statistics, and does not resurrect cleared rows on replay',()=>{
    now+=2*DAY;const eventAt=now-2*DAY,batch={id:randomUUID(),minutes:[sample(eventAt,2,5)],events:[]}
    link.ingest(id,batch)
    const before='2026-03-30',p=hist.cleanupPreview({before})
    expect(p.legacyRows).toBe(1);expect(()=>hist.cleanup({before,token:p.token,confirm:false})).toThrow()
    sql.native.prepare("INSERT INTO security_audit_events(action,outcome,occurred_at) VALUES('keep','success',?)").run(new Date(now).toISOString())
    const late={...batch,minutes:[sample(eventAt-60000,1,1)]};link.ingest(id,late)
    expect(()=>hist.cleanup({before,token:p.token,confirm:true})).toThrow()
    const accepted=hist.cleanupPreview({before});hist.cleanup({before,token:accepted.token,confirm:true})
    link.ingest(id,batch)
    expect(get('2026-03-29').points).toEqual([])
    expect(sql.native.prepare('SELECT count(*) n FROM remote_telemetry_minutes').get()).toEqual({n:0})
    expect(sql.native.prepare("SELECT action FROM security_audit_events WHERE action='keep'").get()).toEqual({action:'keep'})
  })
})
it('migrates only the panel; verifies an actual populated backup and keeps the signed agent schema unchanged',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mms-history-upgrade-')),path=join(dir,'copy.sqlite')
  try{
    let old=await openDatabase({path,role:'agent'})
    const n=randomUUID(),s=sample(Date.parse('2026-06-02T10:00Z'),2,75)
    old.native.prepare('INSERT INTO agent_nodes(id,name) VALUES(?,?)').run(n,'fixture')
    old.native.prepare('INSERT INTO remote_telemetry_minutes VALUES(?,?,?,?,?)').run(n,s.scope,s.at,s.rev,JSON.stringify(s))
    expect(old.native.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({n:40})
    expect(old.native.prepare("SELECT count(*) n FROM sqlite_master WHERE name='history_v2_bins'").get()).toEqual({n:0})
    old.native.close()
    old=await openDatabase({path})
    try{
      const history=new HistoryV2(old.db,'UTC')
      expect(history.range({node:n,scope:s.scope,from:'2026-06-02',to:'2026-06-02',timeZone:'UTC'}).summary.cpuPeak).toBe(75)
      const names=(await readdir(dir)).filter(x=>x.endsWith('.backup'));expect(names).toHaveLength(1)
      const b=new Sqlite(join(dir,names[0]!),{readonly:true})
      try{expect(b.pragma('integrity_check',{simple:true})).toBe('ok');expect(b.prepare('SELECT body FROM remote_telemetry_minutes').get()).toEqual({body:JSON.stringify(s)})
        expect(b.prepare("SELECT count(*) n FROM sqlite_master WHERE name='history_v2_bins'").get()).toEqual({n:0})}finally{b.close()}
    }finally{old.native.close()}
  }finally{await rm(dir,{recursive:true,force:true})}
})
