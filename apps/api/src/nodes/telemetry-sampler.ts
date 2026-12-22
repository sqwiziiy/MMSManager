import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import type Database from 'better-sqlite3'
import { DEFAULT_MONITORING_SETTINGS } from '@mmsmanager/shared'
import {
  telemetrySampleSchema,
  telemetrySettings,
  type TelemetrySample,
  type TelemetrySettings,
  type Minute,
} from '@mmsmanager/shared/telemetry'
import { SystemInformationReader, type SnapshotReader } from '../machine/reader.js'

const DAY = 86400_000
const wireText = (s: string) => s.replace(/\p{C}/gu, ' ').slice(0, 120)
export async function readTemperatures(root = '/sys/class/hwmon') {
  const values: { name: string; celsius: number }[] = []
  for (const hw of (await readdir(root).catch(() => [])).filter((x) => /^hwmon\d+$/.test(x)).slice(0, 32)) {
    const chip = (await readFile(root + '/' + hw + '/name', 'utf8').catch(() => hw)).trim()
    const files = await readdir(root + '/' + hw).catch(() => [])
    for (const input of files.filter((x) => /^temp\d+_input$/.test(x)).slice(0, 32)) {
      const raw = (await readFile(root + '/' + hw + '/' + input, 'utf8').catch(() => '')).trim()
      if (!/^-?\d+$/.test(raw)) continue
      const celsius = Number(raw) / 1000
      if (celsius < -100 || celsius > 250) continue
      const label = (
        await readFile(root + '/' + hw + '/' + input.replace('_input', '_label'), 'utf8').catch(() =>
          input.replace('_input', ''),
        )
      ).trim()
      values.push({ name: wireText(chip + ' ' + label), celsius })
      if (values.length === 32) return values
    }
  }
  return values
}

export function prepareTelemetrySpool(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS telemetry_live(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS telemetry_config(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS telemetry_minutes(at INTEGER NOT NULL,scope TEXT NOT NULL,rev INTEGER NOT NULL,body TEXT NOT NULL,dirty INTEGER NOT NULL,PRIMARY KEY(at,scope));
  CREATE INDEX IF NOT EXISTS telemetry_unsent ON telemetry_minutes(dirty,at,scope);
  CREATE TABLE IF NOT EXISTS telemetry_events(id TEXT PRIMARY KEY,server TEXT NOT NULL,at INTEGER NOT NULL,kind TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS telemetry_events_time ON telemetry_events(at);
  CREATE TRIGGER IF NOT EXISTS telemetry_session_start AFTER INSERT ON local_server_sessions BEGIN
    INSERT OR IGNORE INTO telemetry_events VALUES(NEW.id||':s',NEW.server_id,CAST(ROUND((julianday(NEW.started_at)-2440587.5)*86400000) AS INTEGER),'server_started');
  END;
  CREATE TRIGGER IF NOT EXISTS telemetry_session_end AFTER UPDATE OF ended_at ON local_server_sessions WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
    INSERT OR IGNORE INTO telemetry_events VALUES(NEW.id||':e',NEW.server_id,CAST(ROUND((julianday(NEW.ended_at)-2440587.5)*86400000) AS INTEGER),
      CASE NEW.outcome WHEN 'stopped' THEN 'server_stopped' WHEN 'crashed' THEN 'server_crashed' ELSE 'server_session_interrupted' END);
  END;
  CREATE TABLE IF NOT EXISTS telemetry_player_cursor (scope TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS telemetry_schema (step INTEGER PRIMARY KEY CHECK(step=1));`)
  db.transaction(() => {
    const fresh = db.prepare('INSERT OR IGNORE INTO telemetry_schema VALUES(1)').run().changes
    if (!fresh) return
    // Upgrade an existing registry without inventing state transitions; never re-enqueue
    // acknowledged lifecycle evidence just because the transport/supervisor restarted.
    const cutoff = new Date(Date.now() - 2 * DAY).toISOString()
    db.prepare(
      `INSERT OR IGNORE INTO telemetry_events SELECT id||':s',server_id,CAST(ROUND((julianday(started_at)-2440587.5)*86400000) AS INTEGER),'server_started'
      FROM local_server_sessions WHERE started_at>=? ORDER BY started_at DESC LIMIT 2048`,
    ).run(cutoff)
    db.prepare(
      `INSERT OR IGNORE INTO telemetry_events SELECT id||':e',server_id,CAST(ROUND((julianday(ended_at)-2440587.5)*86400000) AS INTEGER),
      CASE outcome WHEN 'crashed' THEN 'server_crashed' WHEN 'stopped' THEN 'server_stopped' ELSE 'server_session_interrupted' END
      FROM local_server_sessions WHERE ended_at>=? ORDER BY ended_at DESC LIMIT 2048`,
    ).run(cutoff)
  })()
}

type ServerReading = TelemetrySample['servers'][number] & { startedAt: string | null }
export class TelemetrySampler {
  private readonly reader: SnapshotReader
  private active = false
  private lastTick = -Infinity
  private sensors: { name: string; celsius: number }[] = []
  private sensorsAt = -Infinity
  private lastGc = -Infinity
  private previous: { at: number; mono: number; running: Map<string, string> } | null = null
  constructor(
    private readonly db: Database.Database,
    private readonly servers: (settings: TelemetrySettings) => Promise<ServerReading[]>,
    dir: string,
    reader?: SnapshotReader,
  ) {
    prepareTelemetrySpool(db)
    const real = new SystemInformationReader()
    real.configureStoragePaths({ applicationData: dir, serverData: dir, home: os.homedir() })
    this.reader = reader ?? real
  }
  async tick() {
    if (this.active) return
    this.active = true
    try {
      const config = this.db.prepare('SELECT body FROM telemetry_config WHERE id=1').get() as
        | { body: string }
        | undefined
      const settings = config ? telemetrySettings.parse(JSON.parse(config.body)) : DEFAULT_MONITORING_SETTINGS
      const mono = performance.now()
      if (mono - this.lastTick < settings.fastSampleMs - 5) return
      this.lastTick = mono
      if (this.reader instanceof SystemInformationReader) this.reader.configureDiskRefresh(settings.diskRefreshMs)
      const sensor =
        mono - this.sensorsAt >= settings.diskRefreshMs
          ? readTemperatures().then((x) => {
              this.sensors = x
              this.sensorsAt = mono
            })
          : Promise.resolve()
      const [snap, readings] = await Promise.all([this.reader.read(), this.servers(settings), sensor])
      const at = Date.now(),
        { host, sample } = snap
      const live = telemetrySampleSchema.parse({
        at,
        intervalMs: settings.fastSampleMs,
        host: {
          cpuPercent: this.previous ? sample.cpuPercent : null,
          cpuModel: host.cpuModel === null ? null : wireText(host.cpuModel),
          coreCount: host.coreCount,
          uptimeSeconds: host.uptimeSeconds,
          memoryUsedBytes: sample.memory.usedBytes,
          memoryTotalBytes: sample.memory.totalBytes,
          swapUsedBytes: sample.memory.swapUsedBytes,
          swapTotalBytes: sample.memory.swapTotalBytes,
          rxBytesPerSecond: this.previous ? sample.network.rxBytesPerSecond : null,
          txBytesPerSecond: this.previous ? sample.network.txBytesPerSecond : null,
          loadAverage:
            process.platform === 'win32' || !sample.loadAverage
              ? null
              : [sample.loadAverage.one, sample.loadAverage.five, sample.loadAverage.fifteen],
          disks: (snap.storageVolumes ?? [])
            .slice(0, 128)
            .map(({ id, name, totalBytes, usedBytes, availableBytes }) => ({
              id,
              name,
              totalBytes,
              usedBytes,
              availableBytes,
            })),
          temperatures: this.sensors,
        },
        servers: readings.map(({ startedAt: _, ...row }) => (void _, row)),
      })
      const running = new Map(
        readings.flatMap((r) =>
          r.state === 'running' && r.startedAt && r.uptimeSeconds !== null ? [[r.id, r.startedAt] as const] : [],
        ),
      )
      this.persist(live, running, mono, { disk:sample.storage?.usedBytes??null,rx:sample.network.rxTransferredBytes,tx:sample.network.txTransferredBytes })
    } finally {
      this.active = false
    }
  }
  private getMinute(scope: string, at: number): Minute {
    const row = this.db.prepare('SELECT body FROM telemetry_minutes WHERE at=? AND scope=?').get(at, scope) as
      | { body: string }
      | undefined
    return row
      ? (JSON.parse(row.body) as Minute)
      : {
          scope,
          at,
          rev: 0,
          samples: 0,
          cpu: [0, 0, null],
          ram: [0, 0, null],
          players: [0, 0, null],
          observedRunningMs: 0,
        }
  }
  private putMinute(m: Minute, at: number) {
    m.rev = Math.max(m.rev + 1, at)
    this.db
      .prepare(
        'INSERT INTO telemetry_minutes VALUES(?,?,?,?,1) ON CONFLICT(at,scope) DO UPDATE SET rev=excluded.rev,body=excluded.body,dirty=1',
      )
      .run(m.at, m.scope, m.rev, JSON.stringify(m))
  }
  // An authoritative list result is a separate observation clock. Never re-count a
  // cached value on every host tick or move it across midnight into a different day.
  recordPlayers(id: string, at: number, count: number) {
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return
    this.db.transaction(() => {
      const newer = this.db
        .prepare(
          'INSERT INTO telemetry_player_cursor VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE excluded.at>at',
        )
        .run(id, at).changes
      if (!newer) return
      const bucket = Math.floor(at / 60000) * 60000,
        m = this.getMinute(id, bucket)
      m.players[0]++
      m.players[1] += count
      m.players[2] = Math.max(m.players[2] ?? count, count)
      this.putMinute(m, at)
    })()
  }
  // Aggregate each observed value separately. Clock jumps, missing samples and JVM changes
  // never create synthetic zeroes or bridge a period of unknown availability.
  persist(live: TelemetrySample, running: Map<string, string>, mono: number, io?:{disk:number|null;rx:number|null;tx:number|null}) {
    const at = live.at,
      bucket = Math.floor(at / 60000) * 60000,
      prior = this.previous
    this.db.transaction(() => {
      const latest = this.db.prepare("SELECT json_extract(body,'$.at') AS at FROM telemetry_live WHERE id=1").get() as
        | { at: number }
        | undefined
      if (latest && latest.at >= at) return
      this.db
        .prepare('INSERT INTO telemetry_live VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
        .run(JSON.stringify(live))
      const add = (series: Minute['cpu'], v: number | null) => {
        if (v !== null) {
          series[0]++
          series[1] += v
          series[2] = Math.max(series[2] ?? v, v)
        }
      }
      const addRow = (scope: string, cpu: number | null, ram: number | null) => {
        const m = this.getMinute(scope, bucket)
        m.samples++
        if (scope==='host'&&io) {
          if(io.disk!==null)m.diskPeakBytes=Math.max(m.diskPeakBytes??io.disk,io.disk)
          if(io.rx!==null&&prior&&at-prior.at<=live.intervalMs*1.6+300)m.rxBytes=(m.rxBytes??0)+io.rx
          if(io.tx!==null&&prior&&at-prior.at<=live.intervalMs*1.6+300)m.txBytes=(m.txBytes??0)+io.tx
        }
        add(m.cpu, cpu)
        add(m.ram, ram)
        if (prior && running.has(scope) && running.get(scope) === prior.running.get(scope)) {
          const dt = at - prior.at,
            elapsed = mono - prior.mono
          if (dt > 0 && dt <= live.intervalMs * 1.6 + 300 && Math.abs(dt - elapsed) < 300) {
            // A long but valid interval may cross one or two UTC minute boundaries.
            for (let t = prior.at; t < at; ) {
              const b = Math.floor(t / 60000) * 60000,
                stop = Math.min(at, b + 60000),
                dest = b === bucket ? m : this.getMinute(scope, b)
              dest.observedRunningMs = Math.min(60000, dest.observedRunningMs + stop - t)
              if (dest !== m) this.putMinute(dest, at)
              t = stop
            }
          }
        }
        this.putMinute(m, at)
      }
      addRow('host', live.host.cpuPercent, live.host.memoryUsedBytes)
      for (const s of live.servers) addRow(s.id, s.cpuPercent, s.memoryRssBytes)
      if (at - this.lastGc >= 60000) {
        // Keep at most 48 h / 32k scope-minutes and 4096 lifecycle events while offline.
        this.db.prepare('DELETE FROM telemetry_minutes WHERE at<?').run(at - 2 * DAY)
        this.db.exec(
          'DELETE FROM telemetry_minutes WHERE rowid IN (SELECT rowid FROM telemetry_minutes ORDER BY at DESC LIMIT -1 OFFSET 32000)',
        )
        this.db.prepare('DELETE FROM telemetry_events WHERE at<?').run(at - 2 * DAY)
        this.db.exec(
          'DELETE FROM telemetry_events WHERE rowid IN (SELECT rowid FROM telemetry_events ORDER BY at DESC LIMIT -1 OFFSET 4096)',
        )
        this.db.prepare('DELETE FROM telemetry_player_cursor WHERE at<?').run(at - 2 * DAY)
        this.db.exec(
          'DELETE FROM telemetry_player_cursor WHERE rowid IN (SELECT rowid FROM telemetry_player_cursor ORDER BY at DESC LIMIT -1 OFFSET 512)',
        )
        this.lastGc = at
      }
    })()
    this.previous = { at, mono, running }
  }
}
