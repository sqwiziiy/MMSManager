import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type TelemetrySettings, type TelemetryBatch, batchSchema } from '@mmsmanager/shared/telemetry'

/** One authenticated WSS session, at most one bounded durable-history batch in flight.
 * Only an ACK for this exact private batch clears the revisions actually delivered.
 */
export class TelemetryLink {
  historyV2 = false
  private last = 0
  private nextHistory = 0
  private wait: { batch: TelemetryBatch; sent: number } | null = null
  constructor(private db: DatabaseSync) {}
  configure(settings: TelemetrySettings) {
    this.db
      .prepare(
        'INSERT INTO telemetry_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE body<>excluded.body',
      )
      .run(JSON.stringify(settings))
  }
  tick(send: (v: unknown) => void, saveMs: number) {
    const row = this.db.prepare("SELECT body,json_extract(body,'$.at') AS at FROM telemetry_live WHERE id=1").get()
    if (row && Number(row['at']) > this.last) {
      this.last = Number(row['at'])
      send({ type: 'telemetryNow', sample: JSON.parse(String(row['body'])) })
    }
    if (this.wait) {
      if (Date.now() - this.wait.sent > 10_000) {
        this.wait.sent = Date.now()
        send({ type: 'telemetryHistory', batch: this.wait.batch })
      }
      return
    }
    if (Date.now() < this.nextHistory) return
    const minutes = this.db
      .prepare('SELECT body FROM telemetry_minutes WHERE dirty=1 ORDER BY at,scope LIMIT 80')
      .all()
      .map((row) => {
        const m = JSON.parse(String(row['body']))
        if (!this.historyV2) { delete m.diskPeakBytes; delete m.rxBytes; delete m.txBytes }
        return m
      })
    const events = this.db
      .prepare('SELECT id,server AS serverId,at,kind AS type FROM telemetry_events ORDER BY at,id LIMIT 32')
      .all()
    this.nextHistory = Date.now() + (minutes.length === 80 || events.length === 32 ? 1000 : saveMs)
    if (!minutes.length && !events.length) return
    const batch = batchSchema.parse({ id: randomUUID(), minutes, events })
    this.wait = { batch, sent: Date.now() }
    send({ type: 'telemetryHistory', batch })
  }
  ack(id: string) {
    const b = this.wait?.batch
    if (!b || b.id !== id) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const m = this.db.prepare('UPDATE telemetry_minutes SET dirty=0 WHERE at=? AND scope=? AND rev=?'),
        e = this.db.prepare('DELETE FROM telemetry_events WHERE id=?')
      for (const row of b.minutes) m.run(row.at, row.scope, row.rev)
      for (const row of b.events) e.run(row.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.wait = null
  }
}
