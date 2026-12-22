import Fastify from 'fastify'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../db/client.js'
import { TelemetryStore, summarize } from './telemetry-store.js'
import { TelemetrySampler, readTemperatures } from './telemetry-sampler.js'
import { batchSchema, telemetrySampleSchema, type Minute, type TelemetrySample } from '@mmsmanager/shared/telemetry'

const a = randomUUID(),
  b = randomUUID(),
  sid = randomUUID()
const sample = (at: number): TelemetrySample => ({
  at,
  intervalMs: 1000,
  host: {
    cpuPercent: 12,
    cpuModel: 'Fixture',
    coreCount: 4,
    memoryUsedBytes: 10,
    memoryTotalBytes: 100,
    swapUsedBytes: null,
    swapTotalBytes: null,
    rxBytesPerSecond: null,
    txBytesPerSecond: null,
    uptimeSeconds: 30,
    loadAverage: null,
    temperatures: [],
    disks: [],
  },
  servers: [
    {
      id: sid,
      name: 'Game',
      state: 'running',
      cpuPercent: null,
      memoryRssBytes: 400,
      playersOnline: null,
      uptimeSeconds: 3,
      lastExitCode: null,
      tps: null,
      mspt: null,
    },
  ],
})
const minute = (at: number, scope: string, rev = at + 100): Minute => ({
  at,
  scope,
  rev,
  samples: 2,
  cpu: [2, 60, 40],
  ram: [1, 100, 100],
  players: [0, 0, null],
  observedRunningMs: 1000,
})
describe('remote observation history', () => {
  let sqlite: Awaited<ReturnType<typeof openDatabase>>,
    store: TelemetryStore,
    now: number,
    app: ReturnType<typeof Fastify>
  beforeEach(async () => {
    sqlite = await openDatabase({ path: ':memory:' })
    sqlite.native.prepare('INSERT INTO agent_nodes(id,name) VALUES (?,?)').run(a, 'A')
    sqlite.native.prepare('INSERT INTO agent_nodes(id,name) VALUES (?,?)').run(b, 'B')
    now = Date.parse('2026-03-30T00:00:00Z')
    store = new TelemetryStore(sqlite.db, () => now)
    app = Fastify()
    store.register(
      app,
      async () => {},
      () => true,
      'UTC',
    )
  })
  afterEach(async () => {
    await app.close()
    sqlite.native.close()
  })
  it('returns only individually granted server telemetry and activity, not node host observations', async () => {
    await app.close()
    app=Fastify()
    let grant=true
    store.register(app,async()=>{},()=>true,'UTC',{gate:async()=>{},permits:(_request,node,server)=>grant&&node===a&&server===sid})
    const other=randomUUID()
    const first=sample(now)
    store.sample(a,{...first,servers:[...first.servers,{...first.servers[0]!,id:other,name:'Other'}]})
    store.sample(b,first)
    const at=now-60_000
    store.ingest(a,{id:randomUUID(),minutes:[minute(at,sid),minute(at,other)],events:[
      {id:randomUUID()+':s',at,serverId:sid,type:'server_started'},
      {id:randomUUID()+':s',at,serverId:other,type:'server_started'},
    ]})
    const prefix='/api/v1/admin/nodes'
    const overview=await app.inject(prefix+'/telemetry')
    expect(overview.statusCode).toBe(200)
    expect(overview.headers['cache-control']).toBe('private, no-store')
    expect(overview.json().nodes).toMatchObject([{id:a,sample:{host:{cpuPercent:null,cpuModel:null,disks:[]},servers:[{id:sid}]}}])
    expect(overview.json().nodes).toHaveLength(1)
    expect((await app.inject(prefix+'/'+a+'/servers/'+sid+'/activity')).json().events).toHaveLength(1)
    expect((await app.inject(prefix+'/'+b+'/servers/'+sid+'/activity')).statusCode).toBe(404)
    expect((await app.inject(prefix+'/'+a+'/telemetry/history?date=2026-03-29')).statusCode).toBe(404)
    expect((await app.inject(prefix+'/'+a+'/telemetry/history?date=2026-03-29&serverId='+sid)).statusCode).toBe(200)
    grant=false
    expect((await app.inject(prefix+'/telemetry')).json()).toEqual({nodes:[]})
    expect((await app.inject(prefix+'/'+a+'/servers/'+sid+'/activity')).statusCode).toBe(404)
  })
  it('upserts a cumulative revision exactly once after panel restart and stale replays cannot roll it back', () => {
    const at = now - 60000,
      m = minute(at, sid),
      e = { id: randomUUID() + ':s', at, serverId: sid, type: 'server_started' as const }
    const batch = { id: randomUUID(), minutes: [m], events: [e] }
    store.ingest(a, batch)
    store.ingest(b, batch)
    store = new TelemetryStore(sqlite.db, () => now)
    store.ingest(a, { ...batch, minutes: [{ ...m, rev: m.rev + 1, samples: 3, cpu: [3, 80, 40] }] })
    store.ingest(a, batch)
    const read = (n: string) =>
      JSON.parse(
        (sqlite.native.prepare('SELECT body FROM remote_telemetry_minutes WHERE node=?').get(n) as { body: string })
          .body,
      )
    expect(read(a)).toMatchObject({ samples: 3, cpu: [3, 80, 40] })
    expect(read(b)).toEqual(m)
    expect(sqlite.native.prepare('SELECT count(*) n FROM remote_telemetry_events WHERE node=?').get(a)).toEqual({
      n: 1,
    })
    expect(() =>
      store.ingest(a, {
        ...batch,
        minutes: [
          { ...m, at: now, rev: now + 1 },
          { ...m, at: now + 60000, rev: now + 60000 },
        ],
      }),
    ).toThrow()
    expect(sqlite.native.prepare('SELECT count(*) n FROM remote_telemetry_minutes WHERE node=?').get(a)).toEqual({
      n: 1,
    })
  })
  it('keeps recoverable contact outages separate from JVM events; samples do not reappear fresh on replay', async () => {
    const first = now
    store.sample(a, sample(first))
    now += 2000
    store.disconnect(a)
    now += 60000
    store.restart()
    expect(store.sample(a, sample(first))).toBe(false)
    const overview = async () =>
      JSON.parse((await app.inject('/api/v1/admin/nodes/telemetry?nodeId=' + a)).body).nodes[0]
    expect(await overview()).toMatchObject({ online: false, lastSampleAt: first })
    store.sample(a, sample(now))
    expect(await overview()).toMatchObject({ online: true, lastSampleAt: now })
    const history = JSON.parse(
      (await app.inject('/api/v1/admin/nodes/' + a + '/telemetry/history?date=2026-03-30')).body,
    )
    expect(history.outages).toEqual([{ from: first + 2000, to: now, reason: 'transport' }])
    expect(history.events).toEqual([])
    expect(history.summary.samples).toBe(0)
    expect(history.summary.cpuAvg).toBeNull()
  })
  it('scopes minute data to half-open DST days and uses the same local date boundaries for the calendar', async () => {
    const from = Date.parse('2026-03-28T23:00:00Z'),
      to = Date.parse('2026-03-29T22:00:00Z')
    store.ingest(a, {
      id: randomUUID(),
      minutes: [minute(from - 60000, sid), minute(from, sid), minute(to - 60000, sid), minute(to, sid)],
      events: [],
    })
    const path = '/api/v1/admin/nodes/' + a + '/telemetry/'
    const history = JSON.parse(
      (await app.inject(path + 'history?date=2026-03-29&serverId=' + sid + '&timeZone=Europe/Paris')).body,
    )
    expect(history.to - history.from).toBe(23 * 3600000)
    expect(history.points.map((x: Minute) => x.at)).toEqual([from, to - 60000])
    expect(history.summary).toMatchObject({ samples: 4, cpuAvg: 30, playersPeak: null, observedRunningMs: 2000 })
    const days = JSON.parse(
      (await app.inject(path + 'calendar?month=2026-03&serverId=' + sid + '&timeZone=Europe/Paris')).body,
    ).days
    expect(days).toEqual([
      { date: '2026-03-28', samples: 2 },
      { date: '2026-03-29', samples: 4 },
      { date: '2026-03-30', samples: 2 },
    ])
  })
  it('counts valid zeros and independent denominators without averaging averages', () => {
    const m = minute(now, sid),
      empty: Minute = { ...m, samples: 1, cpu: [1, 0, 0], ram: [0, 0, null], players: [1, 0, 0] }
    expect(summarize([m, empty])).toMatchObject({ cpuAvg: 20, cpuPeak: 40, ramAvg: 100, playersAvg: 0, playersPeak: 0 })
    expect(batchSchema.safeParse({ id: a, minutes: [{ ...m, cpu: [3, 1, 1] }], events: [] }).success).toBe(false)
    expect(telemetrySampleSchema.safeParse({ ...sample(now), nodeId: b }).success).toBe(false)
  })
  it('accounts only observed intervals on the same owned game; splits a minute boundary and skips outages', () => {
    const sampler = new TelemetrySampler(sqlite.native, async () => [], '.'),
      running = new Map([[sid, 'boot-1']])
    for (const dt of [-1000, 0, 1000, 31000]) sampler.persist(sample(now + dt), running, 5000 + dt)
    sampler.persist(sample(now + 32000), new Map([[sid, 'boot-2']]), 37000)
    const minutes = sqlite.native
      .prepare('SELECT body FROM telemetry_minutes WHERE scope=? ORDER BY at')
      .all(sid)
      .map((x) => JSON.parse((x as { body: string }).body))
    expect(minutes.map((x) => x.observedRunningMs)).toEqual([1000, 1000])
    expect(minutes.every((x) => x.cpu[0] === 0 && x.players[0] === 0)).toBe(true)
  })
  it('bounds a high-churn history even when all data is within the age limit', () => {
    const insert = sqlite.native.prepare('INSERT INTO remote_telemetry_minutes VALUES(?,?,?,?,?)'),
      start = now - 24 * 3600000
    sqlite.native.transaction(() => {
      for (let i = 0; i < 50100; i++) {
        const at = start + Math.floor(i / 50) * 60000
        insert.run(a, 's' + (i % 50), at, at + 1, '{}')
      }
    })()
    store.prune(a)
    const n = sqlite.native.prepare('SELECT count(*) n FROM remote_telemetry_minutes').get() as { n: number }
    expect(n.n).toBeLessThanOrEqual(50000)
    expect(n.n).toBeGreaterThan(49900)
  })
  it('separately labels stale sampling over a connected transport and a subsequent actual disconnect', async () => {
    const first = now
    store.sample(a, sample(now))
    now += 7000
    store.disconnect(a, 'sampling', first + 5000)
    now += 1000
    store.disconnect(a)
    now += 2000
    store.sample(a, sample(now))
    const result = await app.inject('/api/v1/admin/nodes/' + a + '/telemetry/history?date=2026-03-30')
    expect(result.json().outages).toEqual([
      { from: first + 5000, to: first + 8000, reason: 'sampling' },
      { from: first + 8000, to: first + 10000, reason: 'transport' },
    ])
    expect(result.json().events).toEqual([])
  })
  it('timestamps and counts only distinct authoritative player responses across midnight, retries and slow host ticks', () => {
    let sampler = new TelemetrySampler(sqlite.native, async () => [], '.')
    const last = now - 20,
      cached = sample(now + 1000)
    cached.servers[0]!.playersOnline = 6
    sampler.recordPlayers(sid, last, 6)
    sampler.persist(cached, new Map(), 1000)
    sampler = new TelemetrySampler(sqlite.native, async () => [], '.')
    sampler.recordPlayers(sid, last, 6)
    sampler.persist({ ...cached, at: now + 60000, intervalMs: 60000 }, new Map(), 61000)
    sampler.recordPlayers(sid, now + 60015, 0)
    const source = sqlite.native.prepare('SELECT body FROM telemetry_minutes WHERE scope=? ORDER BY at').all(sid) as {
      body: string
    }[]
    const buckets = source.map((row) => JSON.parse(row.body) as Minute)
    expect(buckets.map((m) => m.players)).toEqual([
      [1, 6, 6],
      [0, 0, null],
      [1, 0, 0],
    ])
    expect(buckets.every((m) => batchSchema.safeParse({ id: a, minutes: [m], events: [] }).success)).toBe(true)
  })

  it('prunes expired disconnected backlogs; creates only confirmed lifecycle events from sessions', () => {
    const sampler = new TelemetrySampler(sqlite.native, async () => [], '.')
    sampler.persist(sample(now - 3 * 86400000), new Map(), 1)
    sampler.persist(sample(now), new Map(), 2)
    expect(sqlite.native.prepare('SELECT min(at) at FROM telemetry_minutes').get()).toEqual({ at: now })
    const stamp = new Date(now).toISOString()
    sqlite.native
      .prepare(
        "INSERT INTO local_servers (id,name,directory,source,software,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at) VALUES (?,'Fixture','/isolated','created','vanilla',512,1024,'accepted',1,'[]',?,?)",
      )
      .run(sid, stamp, stamp)
    const session = randomUUID()
    sqlite.native
      .prepare("INSERT INTO local_server_sessions (id,server_id,started_at,outcome) VALUES(?,?,?,'running')")
      .run(session, sid, stamp)
    sqlite.native
      .prepare("UPDATE local_server_sessions SET ended_at=?,outcome='crashed' WHERE id=?")
      .run(stamp, session)
    expect(sqlite.native.prepare('SELECT kind FROM telemetry_events ORDER BY rowid').all()).toEqual([
      { kind: 'server_started' },
      { kind: 'server_crashed' },
    ])
  })
})
it('reads temperatures only from available numeric milli-Celsius sensor inputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mms-sensors-'))
  try {
    await mkdir(join(dir, 'hwmon1'))
    await writeFile(join(dir, 'hwmon1/name'), 'CPU')
    await writeFile(join(dir, 'hwmon1/temp1_input'), '48500')
    await writeFile(join(dir, 'hwmon1/temp2_input'), '')
    expect(await readTemperatures(dir)).toEqual([{ name: 'CPU temp1', celsius: 48.5 }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
