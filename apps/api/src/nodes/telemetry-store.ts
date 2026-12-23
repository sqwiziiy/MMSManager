import { activeHistory, HistoryQuotaError } from '../machine/history-v2.js'
import { sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AppDatabase } from '../db/client.js'
import { NodeError } from './store.js'
import { localDayWindow, startOfLocalDate } from '../time.js'
import {
  type Minute,
  type TelemetrySample,
  type TelemetryBatch,
  type TelemetryHistory,
} from '@mmsmanager/shared/telemetry'
import { nodeIdSchema } from '@mmsmanager/shared/agent'

type Gate = (r: FastifyRequest, p: FastifyReply) => Promise<void>
export type ScopedTelemetryAccess = {
  gate: Gate
  permits: (req: FastifyRequest, node: string, server: string) => boolean
}
const hiddenHost: TelemetrySample['host'] = {
  cpuPercent: null, cpuModel: null, coreCount: null, memoryUsedBytes: null, memoryTotalBytes: null,
  swapUsedBytes: null, swapTotalBytes: null, rxBytesPerSecond: null, txBytesPerSecond: null,
  uptimeSeconds: null, loadAverage: null, temperatures: [], disks: [],
}
const DAY = 86400_000
const validId = (s: unknown) => {
  const r = nodeIdSchema.safeParse(s)
  if (!r.success) throw new NodeError(400, 'INVALID_ID')
  return r.data
}
export class TelemetryStore {
  constructor(
    private db: AppDatabase,
    private now = Date.now,
  ) {}
  restart() {
    // There is no trustworthy disconnect timestamp after SIGKILL; use the last panel observation.
    this.db.run(sql`INSERT OR IGNORE INTO remote_telemetry_outages(node,started,reason)
      SELECT node,received,'panel_restart' FROM remote_telemetry_latest l
      WHERE NOT EXISTS(SELECT 1 FROM remote_telemetry_outages o WHERE o.node=l.node AND (o.ended IS NULL OR o.ended>=l.received))`)
  }
  disconnect(node: string, reason: 'transport' | 'sampling' = 'transport', at = this.now()) {
    this.db.transaction((tx) => {
      const current = tx.get<{ reason: string; started: number }>(
        sql`SELECT reason,started FROM remote_telemetry_outages WHERE node=${node} AND ended IS NULL`,
      )
      if (current) {
        if (reason !== 'transport' || current.reason !== 'sampling') return
        // Upgrade the known cause without inventing a second overlapping outage.
        if (at <= current.started) {
          tx.run(sql`UPDATE remote_telemetry_outages SET reason='transport' WHERE node=${node} AND ended IS NULL`)
          return
        }
        tx.run(sql`UPDATE remote_telemetry_outages SET ended=${at} WHERE node=${node} AND ended IS NULL`)
      }
      tx.run(sql`INSERT OR IGNORE INTO remote_telemetry_outages(node,started,reason)
        SELECT node,${at},${reason} FROM remote_telemetry_latest WHERE node=${node}`)
    })
  }
  sample(node: string, s: TelemetrySample) {
    const now = this.now()
    // Dropped/old snapshots cannot overwrite fresher data or mark a node online.
    if (s.at > now + 5_000 || now - s.at > Math.max(5000, 3 * s.intervalMs)) return false
    return this.db.transaction((tx) => {
      const r = tx.run(sql`INSERT INTO remote_telemetry_latest VALUES(${node},${s.at},${now},${JSON.stringify(s)})
        ON CONFLICT(node) DO UPDATE SET at=excluded.at,received=excluded.received,sample=excluded.sample WHERE excluded.at>remote_telemetry_latest.at`)
      if (r.changes)
        tx.run(sql`UPDATE remote_telemetry_outages SET ended=max(started,${now}) WHERE node=${node} AND ended IS NULL`)
      return !!r.changes
    })
  }
  ingest(node: string, batch: TelemetryBatch) {
    const now = this.now()
    const history=activeHistory(this.db), floor=history?.cutoff()??0
    // Node identity is exclusively the authenticated transport. A wire frame has no node selector.
    try { this.db.transaction((tx) => {
      for (const m of batch.minutes) {
        if (m.at < Math.max(now - 30 * DAY,floor)) continue // acknowledge expired backlog without resurrecting it
        if (m.at > now + 5000 || m.rev < m.at || m.rev > now + 5000 || m.rev > m.at + 155000)
          throw Error('INVALID_BUCKET_TIME')
        history?.remote(node,m)
        tx.run(sql`INSERT INTO remote_telemetry_minutes VALUES(${node},${m.scope},${m.at},${m.rev},${JSON.stringify(m)})
          ON CONFLICT(node,scope,at) DO UPDATE SET rev=excluded.rev,body=excluded.body WHERE excluded.rev>remote_telemetry_minutes.rev`)
      }
      for (const e of batch.events) {
        if (e.at < Math.max(now - 30 * DAY,floor)) continue
        if (e.at > now + 5000) throw Error('INVALID_EVENT_TIME')
        const inserted=tx.run(
          sql`INSERT OR IGNORE INTO remote_telemetry_events VALUES(${node},${e.id},${e.serverId},${e.at},${e.type})`,
        )
        if(inserted.changes && history) {
          if(tx.get(sql`SELECT 1 FROM remote_telemetry_events WHERE node=${node} LIMIT 1 OFFSET 65536`))throw new HistoryQuotaError()
          history.event(node,e.serverId,e.at,e.type)
        }
      }
    }) } catch(error) {
      if(!(error instanceof HistoryQuotaError))throw error
      history?.markPressure()
      return false
    }
    return true
  }
  prune(node: string) {
    const cutoff = this.now() - 30 * DAY
    this.db.transaction((tx) => {
      tx.run(sql`DELETE FROM remote_telemetry_minutes WHERE node=${node} AND at<${cutoff}`)
      // Index-assisted cutoffs bound disk even if a node churns through server identities.
      tx.run(
        sql`DELETE FROM remote_telemetry_minutes WHERE node=${node} AND at<=(SELECT at FROM remote_telemetry_minutes WHERE node=${node} ORDER BY at DESC LIMIT 1 OFFSET 50000)`,
      )
      const archive = activeHistory(this.db)
      if (archive) {
        // Keep event identities for the whole *admissible* replay window. Never
        // discard a key just because this node generated many other lifecycle events.
        tx.run(sql`DELETE FROM remote_telemetry_events WHERE node=${node} AND at<${Math.max(cutoff,archive.cutoff())}`)
      } else {
        tx.run(sql`DELETE FROM remote_telemetry_events WHERE node=${node} AND (at<${cutoff} OR at<=(SELECT at FROM remote_telemetry_events WHERE node=${node} ORDER BY at DESC LIMIT 1 OFFSET 4096))`)
      }
      tx.run(
        sql`DELETE FROM remote_telemetry_outages WHERE node=${node} AND ended IS NOT NULL AND (ended<${cutoff} OR started<=(SELECT started FROM remote_telemetry_outages WHERE node=${node} ORDER BY started DESC LIMIT 1 OFFSET 2048))`,
      )
    })
  }
  register(
    app: FastifyInstance,
    admin: (r: FastifyRequest, p: FastifyReply) => Promise<void>,
    connected: (id: string) => boolean,
    zone: string,
    access?: ScopedTelemetryAccess,
    observation?: {config:{rateLimit:false};onRequest:Gate;preHandler:Gate[]},
  ) {
    const prefix = '/api/v1/admin/nodes'
    const gate = access?.gate ?? admin
    const limited = (req: FastifyRequest) => !!access && req.principal?.role !== 'administrator'
    app.get(prefix + '/telemetry', observation ?? { preHandler: gate }, async (req,reply) => {
      reply.header('Cache-Control','private, no-store')
      const q = req.query as { nodeId?: string },
        id = q.nodeId === undefined ? null : validId(q.nodeId)
      const rows = this.db.all<{
        id: string
        name: string
        sample: string | null
        at: number | null
        received: number | null
      }>(
        sql`SELECT n.id,n.name,l.sample,l.at,l.received FROM agent_nodes n LEFT JOIN remote_telemetry_latest l ON l.node=n.id ${id ? sql`WHERE n.id=${id}` : sql``} ORDER BY n.name,n.id`,
      )
      if (id && !rows.length && !limited(req)) throw new NodeError(404, 'NODE_NOT_FOUND')
      const now = this.now()
      return {
        nodes: rows.flatMap((r) => {
          let s = r.sample ? (JSON.parse(r.sample) as TelemetrySample) : null
          if (limited(req)) {
            const servers=s?.servers.filter(value=>access!.permits(req,r.id,value.id))??[]
            if (!s || servers.length===0) return []
            s={at:s.at,intervalMs:s.intervalMs,host:hiddenHost,servers}
          }
          return [{
            id: r.id,
            name: r.name,
            sample: s,
            lastSampleAt: r.at,
            online:
              !!s &&
              connected(r.id) &&
              r.received !== null &&
              now - r.received <= Math.max(5000, 3 * s.intervalMs) &&
              now - s.at <= Math.max(5000, 3 * s.intervalMs),
          }]
        }),
      }
    })
    const scope = (req: FastifyRequest) => {
      const node = validId((req.params as { nodeId: string }).nodeId),
        q = req.query as Record<string, string | undefined>
      const server = q['serverId'] === undefined ? 'host' : validId(q['serverId'])
      if (limited(req) && (server === 'host' || !access!.permits(req,node,server))) throw new NodeError(404,'SERVER_NOT_FOUND')
      if (!this.db.get(sql`SELECT 1 FROM agent_nodes WHERE id=${node}`)) throw new NodeError(404, 'NODE_NOT_FOUND')
      const tz = q['timeZone'] ?? zone
      if (typeof tz !== 'string' || tz.length > 80) throw new NodeError(400, 'INVALID_TIME_ZONE')
      try {
        new Intl.DateTimeFormat('en', { timeZone: tz })
      } catch {
        throw new NodeError(400, 'INVALID_TIME_ZONE')
      }
      return { node, q, server, tz }
    }
    if (access) app.get(prefix+'/:nodeId/servers/:serverId/activity',{preHandler:gate},async(req,reply)=>{
      reply.header('Cache-Control','private, no-store')
      const params=req.params as {nodeId:string;serverId:string},node=validId(params.nodeId),server=validId(params.serverId)
      if(limited(req)&&!access.permits(req,node,server))throw new NodeError(404,'SERVER_NOT_FOUND')
      const query=req.query as {from?:string;to?:string}
      const from=query.from===undefined?0:Date.parse(query.from),to=query.to===undefined?this.now():Date.parse(query.to)
      if(!Number.isFinite(from)||!Number.isFinite(to)||from>to)throw new NodeError(400,'INVALID_DATE')
      return {events:this.db.all<{id:string;at:number;type:string}>(sql`SELECT id,at,kind AS type FROM remote_telemetry_events
        WHERE node=${node} AND server=${server} AND at>=${from} AND at<=${to} ORDER BY at DESC,id DESC LIMIT 100`)}
    })
    app.get(prefix + '/:nodeId/telemetry/history', { preHandler: gate }, async (req,reply) => {
      reply.header('Cache-Control','private, no-store')
      const { node, q, server, tz } = scope(req)
      const date = q['date'] ?? ''
      let w
      try {
        w = localDayWindow(date, tz)
      } catch {
        throw new NodeError(400, 'INVALID_DATE')
      }
      const from = Date.parse(w.from),
        to = Date.parse(w.to)
      const rows = this.db.all<{ body: string }>(
        sql`SELECT body FROM remote_telemetry_minutes WHERE node=${node} AND scope=${server} AND at>=${from} AND at<${to} ORDER BY at`,
      )
      const ms = rows.map((r) => JSON.parse(r.body) as Minute)
      const events = this.db.all<TelemetryHistory['events'][number]>(
        sql`SELECT at,server AS serverId,kind AS type FROM remote_telemetry_events WHERE node=${node} AND at>=${from} AND at<${to} ${server === 'host' ? sql`` : sql`AND server=${server}`} ORDER BY at,id LIMIT 4096`,
      )
      const outages = this.db.all<{ from: number; to: number | null; reason: string }>(
        sql`SELECT reason,max(started,${from}) AS "from",CASE WHEN ended IS NULL AND ${to}>${this.now()} THEN NULL ELSE min(coalesce(ended,${to}),${to}) END AS "to" FROM remote_telemetry_outages WHERE node=${node} AND started<${to} AND (ended IS NULL OR ended>${from}) AND ${from}<=${this.now()} ORDER BY started`,
      )
      return {
        date,
        timeZone: tz,
        from,
        to,
        summary: summarize(ms),
        points: ms.map((m) => ({ at: m.at, ...summarize([m]) })),
        events,
        outages,
      }
    })
    app.get(prefix + '/:nodeId/telemetry/calendar', { preHandler: gate }, async (req,reply) => {
      reply.header('Cache-Control','private, no-store')
      const { node, q, server, tz } = scope(req)
      const month = q['month'] ?? ''
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new NodeError(400, 'INVALID_MONTH')
      const [y, m] = month.split('-').map(Number) as [number, number]
      const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
      let from: number, to: number
      try {
        from = startOfLocalDate(month + '-01', tz)
        to = startOfLocalDate(next, tz)
      } catch {
        throw new NodeError(400, 'INVALID_MONTH')
      }
      const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      const days = new Map<string, number>()
      const rows = this.db.all<{ at: number; samples: number }>(
        sql`SELECT at,max(json_extract(body,'$.samples'),json_extract(body,'$.players[0]')) AS samples FROM remote_telemetry_minutes WHERE node=${node} AND scope=${server} AND at>=${from} AND at<${to} ORDER BY at`,
      )
      for (const r of rows) {
        const date = f.format(r.at)
        days.set(date, (days.get(date) ?? 0) + r.samples)
      }
      return { days: [...days].map(([date, samples]) => ({ date, samples })) }
    })
  }
}
export function summarize(ms: Minute[]) {
  const calc = (key: 'cpu' | 'ram' | 'players') => {
    let n = 0,
      sum = 0,
      peak: number | null = null
    for (const m of ms) {
      const x = m[key]
      n += x[0]
      sum += x[1]
      if (x[2] !== null) peak = Math.max(peak ?? x[2], x[2])
    }
    return [n ? sum / n : null, peak] as const
  }
  const [cpuAvg, cpuPeak] = calc('cpu'),
    [ramAvg, ramPeak] = calc('ram'),
    [playersAvg, playersPeak] = calc('players')
  return {
    samples: ms.reduce((n, m) => n + Math.max(m.samples, m.players[0]), 0),
    cpuAvg,
    cpuPeak,
    ramAvg,
    ramPeak,
    playersAvg,
    playersPeak,
    observedRunningMs: ms.reduce((n, m) => n + m.observedRunningMs, 0),
  }
}
