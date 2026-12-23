import type { MachineResourcePoint } from '@mmsmanager/shared'
import type { TelemetrySample } from '@mmsmanager/shared/telemetry'
import type { TelemetryHistory } from '../api/remote-telemetry'

const HOUR = 60 * 60_000
export function chooseDashboardNode(nodes: readonly {id:string;online:boolean}[], preferred:string) {
  if (nodes.some(n => n.id === preferred)) return preferred
  return [...nodes].sort((a,b) => Number(b.online)-Number(a.online) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]?.id ?? ''
}

/** Only days intersecting the trailing hour. Request UTC days; chart labels use the viewer's zone. */
export function dashboardHistoryDays(now:number) {
  return [...new Set([now-HOUR,now].map(at => new Date(at).toISOString().slice(0,10)))]
}

function point(at:number, cpu:number|null, ram:number|null, sampleCount:number): MachineResourcePoint {
  return {observedAt:new Date(at).toISOString(), sampleCount, cpuPercent:cpu, memoryUsedBytes:ram, memoryTotalBytes:null,
    memoryPercent:null, storageUsedBytes:null, storageTotalBytes:null, storagePercent:null, rxBytesPerSecond:null, txBytesPerSecond:null}
}

export function nodeChartPoints(history:readonly TelemetryHistory[], live:readonly MachineResourcePoint[], now:number) {
  const values = new Map<number,MachineResourcePoint>()
  const put = (at:number,value:MachineResourcePoint) => {
    if (at >= now-HOUR && at <= now) values.set(at,value)
  }
  for(const day of history) for(const row of day.points) {
    if (row.samples > 0) put(row.at,point(row.at,row.cpuAvg,row.ramAvg,row.samples))
  }
  for (const p of live) put(Date.parse(p.observedAt),p)
  // An outage marker breaks a line; it is not a zero-valued observation. Keep
  // a valid measured endpoint even if it shares a timestamp with the disconnect.
  for(const day of history) for(const outage of day.outages) {
    const at = values.has(outage.from) ? outage.from+1 : outage.from
    if(!values.has(at)) put(at,point(at,null,null,0))
  }
  return [...values].sort(([a],[b]) => a-b).map(([,p])=>p)
}

/** Live tail: keep actual observations and explicit gaps, at most 121 records. */
export function appendNodeLive(previous:MachineResourcePoint[], sample:TelemetrySample|null, now:number) {
  const at=sample?.at ?? now
  if (!Number.isFinite(at) || at < now-HOUR || at>now+5_000) return previous
  const last=previous.at(-1)
  if (last && (Date.parse(last.observedAt)>=at || (!sample && last.sampleCount===0))) return previous
  const next=previous.filter(p=>Date.parse(p.observedAt)>=now-HOUR)
  if(sample && last && last.sampleCount && at-Date.parse(last.observedAt)>Math.max(5000,2.5*sample.intervalMs)) {
    next.push(point(Date.parse(last.observedAt)+1,null,null,0))
  }
  next.push(point(at,sample?.host.cpuPercent ?? null,sample?.host.memoryUsedBytes ?? null,sample?1:0))
  return next.slice(-121)
}
