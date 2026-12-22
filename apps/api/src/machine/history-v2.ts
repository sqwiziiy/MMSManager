import { randomBytes, timingSafeEqual, createHmac } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from '@mmsmanager/shared/file-link'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { Minute } from '@mmsmanager/shared/telemetry'
import type { AppDatabase } from '../db/client.js'
import { NodeError } from '../nodes/store.js'
import { nextCalendarDate, startOfLocalDate, validateCalendarDate } from '../time.js'

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, CHARGE = 1024
type Tier = 0|1|2
const tiers = ['minute','hour','day'] as const
const names = ['samples','covered','cpu_n','cpu_sum','cpu_peak','ram_n','ram_sum','ram_peak','players_n','players_sum','players_peak','running','starts','stops','crashes','disk_peak','rx','tx'] as const
type Key = typeof names[number]
const peaks: readonly Key[] = ['cpu_peak','ram_peak','players_peak','disk_peak']
const nullable = [...peaks,'rx','tx']
const stats = () => Object.fromEntries(names.map(k=>[k,nullable.includes(k)?null:0])) as Record<Key,number|null>
type Stats = ReturnType<typeof stats>
type Row = Stats & {node:string;scope:string;tier:Tier;at:number;end:number;rev:number}
type Config={zone:string|null;minute_days:number;hour_days:number;day_days:number|null;quota:number;bins:number;pressure:number;ready:number;cleared:number;frozen_min:number;frozen_hour:number;frozen_day:number}
const aggregateCols = names.map(k=>(peaks.includes(k)?'max':'sum')+'('+k+') AS '+k).join(',')
function combine(total:Stats,row:Stats) {
  for(const k of names) {const x=row[k];if(x!==null) total[k]=peaks.includes(k)?Math.max(total[k]??x,x):(total[k]??0)+x}
}
function setMetric(a:Stats,key:'cpu'|'ram'|'players',x:number|null|undefined) {
  if(x==null || !Number.isFinite(x) || x<0) return
  a[key+'_n' as Key]=(a[key+'_n' as Key]??0)+1;a[key+'_sum' as Key]=(a[key+'_sum' as Key]??0)+x
  a[key+'_peak' as Key]=Math.max(a[key+'_peak' as Key]??x,x)
}
const inMinute=(x:number)=>Math.floor(x/MIN)*MIN
function view(r:Stats) {
  const avg=(key:'cpu'|'ram'|'players')=>r[key+'_n' as Key] ? r[key+'_sum' as Key]!/r[key+'_n' as Key]! : null
  return {samples:r.samples??0,coveredMinutes:r.covered??0,cpuSamples:r.cpu_n??0,ramSamples:r.ram_n??0,playerSamples:r.players_n??0,
    cpuAvg:avg('cpu'),cpuPeak:r.cpu_peak,ramAvg:avg('ram'),ramPeak:r.ram_peak,playersAvg:avg('players'),playersPeak:r.players_peak,
    observedRunningMs:r.running||null,starts:r.starts??0,stops:r.stops??0,crashes:r.crashes??0,diskPeakBytes:r.disk_peak,rxBytes:r.rx,txBytes:r.tx}
}
const checkRange = z.object({node:z.union([z.literal('local'),z.string().uuid()]),scope:z.union([z.literal('host'),z.string().uuid()]),
  from:z.string().length(10),to:z.string().length(10),timeZone:z.string().min(1).max(80)}).strict()
const settingsSchema=z.object({minuteDays:z.number().int().min(3).max(365),hourDays:z.number().int().min(3).max(3650),
  dayDays:z.number().int().min(3).max(36500).nullable(),quotaMiB:z.number().int().min(16).max(65536)}).strict()
  .refine(d=>d.minuteDays<=d.hourDays && (d.dayDays===null||d.hourDays<=d.dayDays))
function parse<T>(s:z.ZodType<T>,v:unknown):T {const t=s.safeParse(v);if(!t.success)throw new NodeError(400,'INVALID_HISTORY_INPUT');return t.data}
type Gate=(r:FastifyRequest,p:FastifyReply)=>Promise<void>
const active=new WeakMap<AppDatabase,HistoryV2>()
export const activeHistory=(db:AppDatabase)=>active.get(db)
export class HistoryQuotaError extends Error {}
/** Crashes roll back the bucket and all its children together. Only one physical tier owns each instant. */
export class HistoryV2 {
  private n: Database.Database
  private sql = new Map<string,Database.Statement>()
  private secret=randomBytes(32)
  private fmt=new Map<string,Intl.DateTimeFormat>()
  private days=new Map<string,[number,number]>()
  constructor(private readonly db:AppDatabase,private zone:string,private readonly now=Date.now) {
    this.n=db.$client
    if(!this.config().ready)this.n.transaction(()=>{if(!this.config().ready)this.bootstrap()}).immediate()
    this.stmt('UPDATE history_v2_config SET zone=? WHERE id=1 AND zone IS NULL').run(zone)
    this.zone=this.config().zone??zone
    active.set(db,this)
  }
  private stmt(s:string) {let q=this.sql.get(s);if(!q){q=this.n.prepare(s);this.sql.set(s,q)}return q}
  private config(){return this.stmt('SELECT * FROM history_v2_config WHERE id=1').get() as Config}
  private date(t:number,z:string) {let f=this.fmt.get(z);if(!f){if(this.fmt.size>=32)this.fmt.clear();f=new Intl.DateTimeFormat('en-CA',{timeZone:z,year:'numeric',month:'2-digit',day:'2-digit'});this.fmt.set(z,f)}return f.format(t)}
  private window(date:string,z:string):[number,number] {
    const key=z+':'+date,old=this.days.get(key);if(old)return old
    if(this.days.size>=2048)this.days.clear()
    // Modern civil midnights are usually obtained in one zoned-offset correction; the
    // binary-search fallback handles skipped midnights and historical transitions.
    const start=(d:string)=>{validateCalendarDate(d);let t=Date.parse(d+'T00:00:00Z');if(z==='UTC')return t
      const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:z,hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit'})
      const actual=Date.parse(this.date(t,z)+'T'+fmt.format(t)+'Z');t+=t-actual
      return this.date(t,z)===d&&this.date(t-1,z)!==d?t:startOfLocalDate(d,z)}
    const w:[number,number]=[start(date),start(nextCalendarDate(date))];this.days.set(key,w);return w
  }
  private bucket(t:number,tier:Tier,z:string):[number,number] {
    if(tier===0)return [inMinute(t),inMinute(t)+MIN]
    const w=this.window(this.date(t,z),z);if(tier===2)return w
    const a=w[0]+Math.floor((t-w[0])/HOUR)*HOUR;return [a,Math.min(w[1],a+HOUR)]
  }
  private bootstrap() {
    // All legacy authority is retained. The migration backup precedes this optional materialization.
    this.n.exec(`INSERT INTO history_v2_bins(node,scope,tier,at,end,rev,samples,covered,cpu_n,cpu_sum,cpu_peak,ram_n,ram_sum,ram_peak,players_n,players_sum,players_peak,running,disk_peak,rx,tx)
      SELECT node,scope,0,at,at+60000,rev,max(json_extract(body,'$.samples'),json_extract(body,'$.players[0]')),
      CASE WHEN max(json_extract(body,'$.samples'),json_extract(body,'$.players[0]'))>0 THEN 1 ELSE 0 END,
      json_extract(body,'$.cpu[0]'),json_extract(body,'$.cpu[1]'),json_extract(body,'$.cpu[2]'),json_extract(body,'$.ram[0]'),json_extract(body,'$.ram[1]'),json_extract(body,'$.ram[2]'),
      json_extract(body,'$.players[0]'),json_extract(body,'$.players[1]'),json_extract(body,'$.players[2]'),json_extract(body,'$.observedRunningMs'),json_extract(body,'$.diskPeakBytes'),json_extract(body,'$.rxBytes'),json_extract(body,'$.txBytes')
      FROM remote_telemetry_minutes WHERE json_valid(body) AND json_type(body,'$.samples')='integer';
      INSERT INTO history_v2_bins(node,scope,tier,at,end,samples,covered,cpu_n,cpu_sum,cpu_peak,ram_n,ram_sum,ram_peak,disk_peak,rx,tx)
      SELECT 'local','host',0,unixepoch(m.minute_start)*1000,unixepoch(m.minute_start)*1000+60000,SUM(m.sample_count),1,SUM(m.cpu_count),TOTAL(m.cpu_sum),MAX(m.cpu_maximum),
      coalesce(r.n,0),coalesce(r.s,0),MAX(m.memory_peak_used_bytes),MAX(m.storage_peak_used_bytes),SUM(CASE WHEN m.network_rate_count>0 THEN m.network_received_bytes END),
      SUM(CASE WHEN m.network_rate_count>0 THEN m.network_transmitted_bytes END) FROM machine_minute_rollups m LEFT JOIN
      (SELECT minute_start,count(memory_used_bytes) n,sum(memory_used_bytes) s FROM machine_samples WHERE machine_id='local' GROUP BY minute_start) r USING(minute_start)
      WHERE m.machine_id='local' GROUP BY m.minute_start;
      INSERT INTO history_v2_bins(node,scope,tier,at,end,samples,covered,cpu_n,cpu_sum,cpu_peak,ram_n,ram_sum,ram_peak,players_n,players_sum,players_peak)
      SELECT 'local',server_id,0,unixepoch(minute_start)*1000,unixepoch(minute_start)*1000+60000,1,1,cpu_percent IS NOT NULL,coalesce(cpu_percent,0),cpu_percent,
      memory_rss_bytes IS NOT NULL,coalesce(memory_rss_bytes,0),memory_rss_bytes,players_online IS NOT NULL,coalesce(players_online,0),players_online FROM local_server_resource_samples;
      INSERT INTO history_v2_bins(node,scope,tier,at,end,samples,covered,players_n,players_sum,players_peak)
      SELECT 'local',server_id,0,unixepoch(checked_at)/60*60000,unixepoch(checked_at)/60*60000+60000,count(*),1,count(*),sum(players_online),max(players_online)
      FROM local_server_status_samples WHERE state='reachable' AND players_online IS NOT NULL GROUP BY server_id,unixepoch(checked_at)/60
      ON CONFLICT(node,scope,tier,at) DO UPDATE SET samples=max(samples,excluded.samples),players_n=excluded.players_n,players_sum=excluded.players_sum,players_peak=excluded.players_peak;`)
    // A legacy daily total may predate the retained minutes. Keep the known minutes
    // and add only the unattached residual, never a second copy of their observations.
    const days=this.n.prepare('SELECT * FROM machine_day_rollups WHERE machine_id=? ORDER BY local_date,time_zone').all('local') as Record<string,number|string|null>[]
    for(const d of days){const [a,b]=this.window(String(d['local_date']),String(d['time_zone']))
      const q=this.stmt("SELECT "+aggregateCols+" FROM history_v2_bins WHERE node='local' AND scope='host' AND tier=0 AND at>=? AND at<?").get(a,b) as Stats
      if((q.samples??0)>=Number(d['sample_count']))continue
      const delta=(key:string,known:number|null)=>d[key]==null?null:Math.max(0,Number(d[key])-(known??0))
      const s=stats();Object.assign(s,{samples:delta('sample_count',q.samples)??0,cpu_n:delta('cpu_count',q.cpu_n)??0,cpu_sum:delta('cpu_sum',q.cpu_sum)??0,
        cpu_peak:d['cpu_maximum'],ram_peak:d['memory_peak_used_bytes'],disk_peak:d['storage_peak_used_bytes'],rx:Number(d['network_received_bytes'])>0?delta('network_received_bytes',q.rx):null,tx:Number(d['network_transmitted_bytes'])>0?delta('network_transmitted_bytes',q.tx):null})
      this.write('local','host',2,a,b,s,0,'add')
    }
    // Backfill lifecycle counts from immutable sources only once; never infer a stop from agent disconnect.
    this.n.exec(`CREATE TEMP TABLE mms_history_events(node TEXT,scope TEXT,at INTEGER,kind TEXT);
      INSERT INTO mms_history_events SELECT node,server,at,kind FROM remote_telemetry_events;
      INSERT INTO mms_history_events SELECT 'local',server_id,unixepoch(started_at)*1000,'server_started' FROM local_server_sessions;
      INSERT INTO mms_history_events SELECT 'local',server_id,unixepoch(ended_at)*1000,CASE outcome WHEN 'crashed' THEN 'server_crashed' WHEN 'stopped' THEN 'server_stopped' ELSE 'interrupted' END FROM local_server_sessions WHERE ended_at IS NOT NULL;
      INSERT INTO history_v2_bins(node,scope,tier,at,end,starts,stops,crashes)
      SELECT node,scope,0,at/60000*60000,at/60000*60000+60000,sum(kind='server_started'),sum(kind='server_stopped'),sum(kind='server_crashed')
      FROM mms_history_events WHERE at IS NOT NULL AND kind IN ('server_started','server_stopped','server_crashed') GROUP BY node,scope,at/60000
      ON CONFLICT(node,scope,tier,at) DO UPDATE SET starts=starts+excluded.starts,stops=stops+excluded.stops,crashes=crashes+excluded.crashes;
      DROP TABLE mms_history_events;
      INSERT OR IGNORE INTO history_v2_outages SELECT node,started,ended,reason FROM remote_telemetry_outages;
      UPDATE history_v2_config SET ready=1 WHERE id=1`)
  }
  private write(node:string,scope:string,tier:Tier,at:number,end:number,s:Stats,rev:number,op:'add'|'remote') {
    const updates=names.map(k=>{
      if(op==='remote')return ['starts','stops','crashes'].includes(k)?k+'='+k:k+'=excluded.'+k
      if(k==='covered')return 'covered=max(covered,excluded.covered)'
      if(peaks.includes(k))return k+'=coalesce(max('+k+',excluded.'+k+'),'+k+',excluded.'+k+')'
      if(nullable.includes(k))return k+'=CASE WHEN '+k+' IS NULL AND excluded.'+k+' IS NULL THEN NULL ELSE coalesce('+k+',0)+coalesce(excluded.'+k+',0) END'
      return k+'='+k+'+excluded.'+k
    }).join(',')
    this.stmt('INSERT INTO history_v2_bins(node,scope,tier,at,end,rev,'+names.join(',')+') VALUES('+Array(names.length+6).fill('?').join(',')+') ON CONFLICT(node,scope,tier,at) DO UPDATE SET '+updates+
      (op==='remote'?',rev=excluded.rev WHERE excluded.rev>rev':'')).run(node,scope,tier,at,end,rev,...names.map(k=>s[k]))
  }
  private admissible(node:string,scope:string,at:number,remote:boolean) {
    const c=this.config()
    if(at<c.cleared || at<c.frozen_min)return false // Sealed detail lies outside the 48 h delivery contract.
    if(c.bins*CHARGE>=c.quota*1048576 && !this.stmt('SELECT 1 FROM history_v2_bins WHERE node=? AND scope=? AND tier=0 AND at=?').get(node,scope,at)){
      if(remote)throw new HistoryQuotaError()
      this.markPressure();return false
    }
    return true
  }
  markPressure(){this.stmt('UPDATE history_v2_config SET pressure=1 WHERE id=1 AND pressure=0').run()}
  cutoff(){const c=this.config();return Math.max(c.frozen_min,c.cleared)}
  remote(node:string,m:Minute) {
    if(!this.admissible(node,m.scope,m.at,true))return
    const s=stats();s.samples=Math.max(m.samples,m.players[0]);s.covered=s.samples>0?1:0
    for(const k of ['cpu','ram','players'] as const){s[k+'_n' as Key]=m[k][0];s[k+'_sum' as Key]=m[k][1];s[k+'_peak' as Key]=m[k][2]}
    s.running=m.observedRunningMs;s.disk_peak=m.diskPeakBytes??null;s.rx=m.rxBytes??null;s.tx=m.txBytes??null
    this.write(node,m.scope,0,m.at,m.at+MIN,s,m.rev,'remote')
  }
  /** One captured sample, not the last-known fields of a partially updated status row. */
  local(scope:string,t:number,reading:{cpu?:number|null;ram?:number|null;players?:number|null;disk?:number|null;rx?:number|null;tx?:number|null;running?:number}) {
    const a=inMinute(t);if(!this.admissible('local',scope,a,false))return
    const s=stats();s.samples=1;s.covered=1;setMetric(s,'cpu',reading.cpu);setMetric(s,'ram',reading.ram);setMetric(s,'players',reading.players)
    s.disk_peak=reading.disk??null;s.rx=reading.rx??null;s.tx=reading.tx??null;s.running=reading.running??0
    this.write('local',scope,0,a,a+MIN,s,0,'add')
  }
  private localClocks=new Map<string,{t:number;uptime:number}>()
  localServer(scope:string,t:number,v:{cpuPercent?:number|null;memoryRssBytes?:number|null;playersOnline?:number|null;uptimeSeconds?:number|null}){
    this.local(scope,t,{cpu:v.cpuPercent??null,ram:v.memoryRssBytes??null,players:v.playersOnline??null})
    if(v.uptimeSeconds==null)return
    const prev=this.localClocks.get(scope)
    if(this.localClocks.size>=1024&&!prev)this.localClocks.delete(this.localClocks.keys().next().value!)
    this.localClocks.set(scope,{t,uptime:v.uptimeSeconds})
    if(!prev||t<=prev.t||t-prev.t>60000||v.uptimeSeconds<prev.uptime||Math.abs((v.uptimeSeconds-prev.uptime)*1000-(t-prev.t))>1500)return
    for(let i=prev.t;i<t;){const a=inMinute(i),end=Math.min(t,a+MIN),s=stats();s.running=end-i
      if(this.admissible('local',scope,a,false))this.write('local',scope,0,a,a+MIN,s,0,'add');i=end}
  }
  event(node:string,scope:string,t:number,kind:string){
    if(node==='local')this.localClocks.delete(scope)
    const k=kind==='server_started'?'starts':kind==='server_stopped'?'stops':kind==='server_crashed'?'crashes':null
    if(!k)return;const a=inMinute(t);if(!this.admissible(node,scope,a,node!=='local'))return
    const s=stats();s[k]=1;this.write(node,scope,0,a,a+MIN,s,0,'add')
  }
  /** Each step consumes at most one clock interval, using SQL aggregation; no loading all samples in JS. */
  maintain(limit=24,timeBudget=Infinity) {
    const started=performance.now()
    let n=0
    const config=this.config()
    if(config.day_days!==null)this.stmt('DELETE FROM history_v2_outages WHERE (node,started) IN (SELECT node,started FROM history_v2_outages WHERE ended IS NOT NULL AND ended<=? ORDER BY ended LIMIT 1024)').run(this.now()-config.day_days*DAY)
    for(let i=0;i<Math.max(1,Math.min(4096,limit));i++){
      const changed=this.n.transaction(()=>{
        const c=this.config(),now=this.now(),quota=c.bins*CHARGE>=c.quota*1048576*0.9
        for(const tier of [0,1,2] as const){
          const age=tier===0?(quota?3:c.minute_days):tier===1?(quota?Math.max(3,c.minute_days):c.hour_days):c.day_days
          if(age===null)continue
          const row=this.stmt('SELECT at,end FROM history_v2_bins WHERE tier=? AND at<? ORDER BY at LIMIT 1').get(tier,now-age*DAY) as {at:number;end:number}|undefined
          if(!row)continue
          const [a,b]=tier===2?[row.at,row.end]:this.bucket(row.at,tier===0?1:2,this.zone)
          if(b>now-age*DAY)continue // Never freeze a partial open bucket.
          if(tier<2){
            const nt=(tier+1) as Tier
            this.stmt('INSERT INTO history_v2_bins(node,scope,tier,at,end,'+names.join(',')+') SELECT node,scope,?,?,?,'+aggregateCols+
              ' FROM history_v2_bins WHERE tier=? AND at>=? AND at<? AND end<=? GROUP BY node,scope ON CONFLICT(node,scope,tier,at) DO UPDATE SET '+names.map(k=>
                peaks.includes(k)?k+'=coalesce(max('+k+',excluded.'+k+'),'+k+',excluded.'+k+')':nullable.includes(k)?k+'=CASE WHEN '+k+' IS NULL AND excluded.'+k+' IS NULL THEN NULL ELSE coalesce('+k+',0)+coalesce(excluded.'+k+',0) END':k+'='+k+'+excluded.'+k).join(',')).run(nt,a,b,tier,a,b,b)
          }
          const removed=this.stmt('DELETE FROM history_v2_bins WHERE tier=? AND at>=? AND at<? AND end<=?').run(tier,a,b,b).changes
          if(!removed)continue
          if(tier===2)this.stmt('DELETE FROM history_v2_outages WHERE ended IS NOT NULL AND ended<=?').run(b)
          const flag=tier===0?'frozen_min':tier===1?'frozen_hour':'frozen_day'
          this.stmt('UPDATE history_v2_config SET '+flag+'=max('+flag+',?)'+(quota?',pressure=1':'')+' WHERE id=1').run(b)
          return removed
        }
        return 0
      }).immediate()
      if(!changed)break;n+=changed;if(performance.now()-started>=timeBudget)break
    }
    return n
  }
  range(raw:unknown) {
    const q=parse(checkRange,raw);let from:number,to:number
    try{from=this.window(q.from,q.timeZone)[0];to=this.window(q.to,q.timeZone)[1]}catch{throw new NodeError(400,'INVALID_HISTORY_DATE_OR_ZONE')}
    if(to<=from||to-from>3660*DAY)throw new NodeError(400,'INVALID_HISTORY_RANGE')
    const requested:Tier=to-from<=26*HOUR?0:to-from<=35*DAY?1:2
    let effective=requested,partial=false
    const total=stats(),pts=new Map<number,{at:number;end:number;s:Stats}>()
    for(const tier of [0,1,2] as const){
      const dur=tier===0?MIN:tier===1?HOUR:2*DAY
      const rows=this.stmt('SELECT * FROM history_v2_bins WHERE node=? AND scope=? AND tier=? AND at>=? AND at<? AND end>? ORDER BY at').iterate(q.node,q.scope,tier,from-dur,to,from) as IterableIterator<Row>
      for(const row of rows){
        if(row.at<from||row.end>to){partial=true;continue}
        effective=Math.max(effective,tier) as Tier
        const t=Math.max(requested,tier) as Tier
        const [a,b]=this.bucket(row.at,t,q.timeZone)
        // Different TZ from a sealed civil-day summary: keep its *actual* interval, never
        // assign an unverifiable portion to a requested civil day.
        const at=row.end>b?row.at:a,end=row.end>b?row.end:b
        if(row.end>b)partial=true
        const p=pts.get(at)??{at,end,s:stats()};p.end=Math.max(p.end,end);combine(p.s,row);pts.set(at,p);combine(total,row)
      }
    }
    const outages=q.node==='local'?[]:this.stmt('SELECT max(started,?) AS "from",min(coalesce(ended,?),?) AS "to",reason FROM history_v2_outages WHERE node=? AND started<? AND coalesce(ended,?)>? ORDER BY started LIMIT 2049')
      .all(from,Math.min(to,this.now()),to,q.node,to,this.now(),from)
    if(pts.size>4000)throw new NodeError(422,'HISTORY_RANGE_TOO_DENSE')
    return {from,to,timeZone:q.timeZone,detail:tiers[effective],points:[...pts.values()].sort((a,b)=>a.at-b.at).map(p=>({at:p.at,end:p.end,...view(p.s)})),
      summary:view(total),partialBoundaries:partial,outages}
  }
  private counts(before?:number) {
    const rows=this.stmt('SELECT tier,count(*) n FROM history_v2_bins '+(before===undefined?'':'WHERE end<=? ')+'GROUP BY tier').all(...(before===undefined?[]:[before])) as {tier:Tier;n:number}[]
    const out={minute:0,hour:0,day:0};for(const r of rows)out[tiers[r.tier]]=r.n;return out
  }
  storage(){
    const c=this.config(),count=this.n.pragma('page_count',{simple:true}) as number,size=this.n.pragma('page_size',{simple:true}) as number
    const bytes=(this.stmt("SELECT sum(pgsize) n FROM dbstat WHERE name IN ('history_v2_bins','history_v2_retention','history_v2_config','history_v2_outages','history_v2_outage_end') AND aggregate=TRUE").get() as {n:number}).n
    return {settings:{minuteDays:c.minute_days,hourDays:c.hour_days,dayDays:c.day_days,quotaMiB:c.quota},rows:this.counts(),historyBytes:bytes,databaseBytes:size*count,quotaReached:!!c.pressure,chargedBytes:c.bins*CHARGE}
  }
  configure(raw:unknown,actor?:string){
    const s=parse(settingsSchema,raw)
    this.stmt('UPDATE history_v2_config SET minute_days=?,hour_days=?,day_days=?,quota=?,pressure=(bins*1024>=?*1048576) WHERE id=1').run(s.minuteDays,s.hourDays,s.dayDays,s.quotaMiB,s.quotaMiB)
    if(actor)this.audit(actor,'history.retention-updated')
    return this.storage()
  }
  private audit(actor:string,action:string){this.stmt("INSERT INTO security_audit_events(actor_user_id,action,outcome,occurred_at) VALUES(?,?,'success',?)").run(actor,action,new Date(this.now()).toISOString())}
  // Explicit allow-list only. Never include machine/server event logs, active sessions, audit,
  // recovery or operation ledgers, file/backup manifests, worlds, or any filesystem path.
  private legacy(cutoff:number,remove=false) {
    const iso=new Date(cutoff).toISOString(), minute=new Date(cutoff-MIN).toISOString()
    const targets:[string,string,string|number][]=[
      ['machine_samples','collected_at<?',iso],['machine_storage_samples','collected_at<?',iso],
      ['machine_minute_rollups','minute_start<=?',minute],['machine_day_rollups','last_sample_at<?',iso],
      ['local_server_status_samples','checked_at<?',iso],['local_server_resource_samples','minute_start<=?',minute],
      ['remote_telemetry_minutes','at<=?',cutoff-MIN],['remote_telemetry_events','at<?',cutoff],
      ['remote_telemetry_outages','ended IS NOT NULL AND ended<=?',cutoff],
    ]
    let total=0
    for(const [table,where,bound] of targets){const q=this.stmt((remove?'DELETE':'SELECT count(*) n')+' FROM '+table+' WHERE '+where)
      total+=remove?q.run(bound).changes:(q.get(bound) as {n:number}).n}
    return total
  }
  private preview(raw:unknown){
    const {before}=parse(z.object({before:z.string().length(10)}).strict(),raw);let cutoff:number
    try{validateCalendarDate(before);cutoff=Date.parse(before+'T00:00:00Z')}catch{throw new NodeError(400,'INVALID_HISTORY_DATE')}
    if(cutoff>this.now())throw new NodeError(400,'INVALID_HISTORY_RANGE')
    const rows=this.counts(cutoff),cfg=this.config(),legacyRows=this.legacy(cutoff),
      outageRows=(this.stmt('SELECT count(*) n FROM history_v2_outages WHERE ended IS NOT NULL AND ended<=?').get(cutoff) as {n:number}).n
    const token=createHmac('sha256',this.secret).update(JSON.stringify([before,rows,legacyRows,outageRows,cfg.cleared,cfg.minute_days,cfg.hour_days,cfg.day_days,Math.floor(this.now()/300000)])).digest('hex')
    return {before,rows,legacyRows,outageRows,token}
  }
  cleanupPreview(raw:unknown){return this.preview(raw)}
  cleanup(raw:unknown,actor?:string){
    const {before,token}=parse(z.object({before:z.string(),token:z.string().regex(/^[0-9a-f]{64}$/),confirm:z.literal(true)}).strict(),raw)
    return this.n.transaction(()=>{const p=this.preview({before});if(!timingSafeEqual(Buffer.from(token),Buffer.from(p.token)))throw new NodeError(409,'HISTORY_PREVIEW_EXPIRED')
      const at=Date.parse(before+'T00:00:00Z')
      this.legacy(at,true)
      this.stmt('DELETE FROM history_v2_bins WHERE end<=?').run(at)
      this.stmt('DELETE FROM history_v2_outages WHERE ended IS NOT NULL AND ended<=?').run(at)
      this.stmt('UPDATE history_v2_config SET cleared=max(cleared,?),pressure=(bins*1024>=quota*1048576) WHERE id=1').run(at)
      if(actor)this.audit(actor,'history.cleaned')
      return {before,rows:p.rows,legacyRows:p.legacyRows,outageRows:p.outageRows}
    }).immediate()
  }
  private retireLegacy(){
    // Clear bounded batches from compatibility projections only AFTER the matching
    // disjoint tier is durably sealed. No active game/session/operation table is touched.
    const c=this.config()
    const sources = [
      ['machine_samples','collected_at'],['machine_minute_rollups','minute_start'],['machine_storage_samples','collected_at'],
      ['local_server_status_samples','checked_at'],['local_server_resource_samples','minute_start'],['machine_day_rollups','last_sample_at']
    ]
    this.n.transaction(()=>{
      for(const [table,col] of sources){
        const floor=table==='machine_day_rollups'?c.frozen_day:c.frozen_min
        if(!floor)continue
        this.stmt('DELETE FROM '+table+' WHERE rowid IN (SELECT rowid FROM '+table+' WHERE '+col+'<? ORDER BY '+col+' LIMIT 512)').run(new Date(floor).toISOString())
      }
      if(c.frozen_min)this.stmt('DELETE FROM remote_telemetry_minutes WHERE (node,scope,at) IN (SELECT node,scope,at FROM remote_telemetry_minutes WHERE at<? ORDER BY at LIMIT 512)').run(c.frozen_min)
    }).immediate()
  }
  register(app:FastifyInstance,admin:Gate,mutate:Gate,access?:{gate:Gate;permits:(req:FastifyRequest,node:string,server:string)=>boolean}){
    const p='/api/v1/admin/history/v2'
    app.get(p+'/range',{preHandler:access?.gate??admin},async(r,reply)=>{
      reply.header('Cache-Control','private, no-store')
      const q=parse(checkRange,r.query)
      if(access&&r.principal?.role!=='administrator'&&(q.scope==='host'||!access.permits(r,q.node,q.scope)))throw new NodeError(404,'SERVER_NOT_FOUND')
      return this.range(q)
    })
    app.get(p+'/storage',{preHandler:admin},async()=>this.storage())
    app.put(p+'/storage',{preHandler:mutate},async r=>this.n.transaction(()=>this.configure(r.body,r.principal?.userId))())
    app.post(p+'/cleanup/preview',{preHandler:mutate},async r=>this.cleanupPreview(r.body))
    app.post(p+'/cleanup',{preHandler:mutate},async r=>this.cleanup(r.body,r.principal?.userId))
    const timer=setInterval(()=>{try{this.maintain(24,50);this.retireLegacy()}catch(e){app.log.error({err:e},'History compaction deferred; source data retained')}},10000)
    timer.unref();app.addHook('onClose',async()=>{clearInterval(timer);active.delete(this.db)})
  }
}
