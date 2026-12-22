import { expect, it } from 'vitest'
import { DatabaseSync } from './sqlite.js'
import { TelemetryLink } from './telemetry-link.js'
import type { TelemetryBatch, Minute } from '@mmsmanager/shared/telemetry'

it('retains the unsent revision when a delayed or unknown batch ACK arrives; retries after reconnection', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(
      'CREATE TABLE telemetry_live(id,body);CREATE TABLE telemetry_minutes(at,scope,rev,body,dirty);CREATE TABLE telemetry_events(id,server,at,kind)',
    )
    const at = Math.floor(Date.now() / 60000) * 60000,
      m: Minute = {
        at,
        scope: 'host',
        rev: at + 10,
        samples: 1,
        cpu: [1, 0, 0],
        ram: [0, 0, null],
        players: [0, 0, null],
        observedRunningMs: 0,
      }
    db.prepare('INSERT INTO telemetry_minutes VALUES(?,?,?,?,1)').run(at, 'host', m.rev, JSON.stringify(m))
    const sent: TelemetryBatch[] = []
    const send = (v: unknown) => {
      sent.push((v as { batch: TelemetryBatch }).batch)
    }
    let link = new TelemetryLink(db)
    link.tick(send, 5000)
    expect(sent[0]!.minutes[0]).toEqual(m)
    const next = { ...m, rev: m.rev + 1, samples: 2 }
    db.prepare('UPDATE telemetry_minutes SET body=?,rev=?').run(JSON.stringify(next), next.rev)
    link.ack('other')
    link.ack(sent[0]!.id)
    const dirty = () => db.prepare('SELECT dirty FROM telemetry_minutes').get()?.['dirty']
    expect(dirty()).toBe(1)
    link = new TelemetryLink(db)
    link.tick(send, 5000)
    expect(sent[1]!.minutes[0]).toEqual(next)
    link.ack(sent[1]!.id)
    expect(dirty()).toBe(0)
  } finally {
    db.close()
  }
})
