import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { openDatabase } from '../db/client.js'
import { DataLedger, nodeDataActor } from './data-ledger.js'

describe('durable node data receipts', () => {
  let opened: Awaited<ReturnType<typeof openDatabase>>, ledger: DataLedger
  const server = randomUUID(),
    other = randomUUID()
  beforeEach(async () => {
    opened = await openDatabase({ path: ':memory:' })
    ledger = new DataLedger(opened.native)
  })
  afterEach(() => opened.native.close())
  it('claims once, checks server/actor/payload, preserves final progress and denies forged local actors', async () => {
    const { id: key, ticket } = ledger.reserve(server, 'owner')
    let done!: () => void
    const gate = new Promise<void>((r) => {
        done = r
      }),
      run = vi.fn(async (progress: (bytes: number) => void) => {
        expect(nodeDataActor(server, 'runtime-service')).toBe(true)
        expect(nodeDataActor(other, 'runtime-service')).toBe(false)
        expect(nodeDataActor(server, 'member')).toBe(false)
        progress(8)
        progress(113)
        await gate
        return { id: 123 }
      })
    expect(nodeDataActor(server, 'runtime-service')).toBe(false)
    expect(ledger.submit(server, 'owner', key, 'backupCreate', { a: 1, b: 2 }, run, ticket).state).toBe('running')
    expect(ledger.submit(server, 'owner', key, 'backupCreate', { b: 2, a: 1 }, run).id).toBe(key)
    expect(ledger.blocked(server)).toBe(true)
    for (const [s, scope, kind, input] of [
      [other, 'owner', 'backupCreate', { a: 1, b: 2 }],
      [server, 'other', 'backupCreate', { a: 1, b: 2 }],
      [server, 'owner', 'backupDelete', { a: 1, b: 2 }],
      [server, 'owner', 'backupCreate', { a: 1, b: 3 }],
    ] as const)
      expect(() => ledger.submit(s, scope, key, kind, input, run)).toThrow('DATA_KEY_CONFLICT')
    expect(() => ledger.get(other, key)).toThrow('DATA_OPERATION_NOT_FOUND')
    done()
    await vi.waitFor(() =>
      expect(ledger.get(server, key)).toMatchObject({
        state: 'succeeded',
        processedBytes: 113,
        result: { id: 123 },
      }),
    )
    expect(ledger.submit(server, 'owner', key, 'backupCreate', { a: 1, b: 2 }, run).state).toBe('succeeded')
    expect(run).toHaveBeenCalledTimes(1)
    expect(ledger.blocked(server)).toBe(false)
    expect(ledger.list(other)).toEqual([])
  })
  it('recovers terminal settings only from their durable transaction and refuses ambiguous switches', async () => {
    const pending = (id: string, kind: string, obj: string | null) =>
      opened.native
        .prepare(
          "INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at,object_id,admission_epoch) VALUES (?,'owner',?,?,'digest','running','time',?,(SELECT epoch FROM node_data_window WHERE singleton=1))",
        )
        .run(id, server, kind, obj)
    const committed = randomUUID(),
      unclaimed = randomUUID(),
      switched = randomUUID(),
      safety = randomUUID()
    pending(committed, 'policyUpdate', '91')
    pending(unclaimed, 'automationUpdate', null)
    pending(switched, 'worldActive', null)
    opened.native
      .prepare('UPDATE node_data_receipts SET before_sha=?,after_sha=?,safety=? WHERE id=?')
      .run('before', 'after', safety, switched)
    ledger.reconcile()
    expect(ledger.get(server, committed)).toMatchObject({ state: 'succeeded', result: { recovered: true } })
    expect(ledger.get(server, unclaimed)).toMatchObject({
      state: 'failed',
      error: 'INTERRUPTED_BEFORE_PUBLICATION',
    })
    await ledger.reconcileSwitches(async () => 'unknown')
    expect(ledger.get(server, switched).state).toBe('uncertain')
    expect(ledger.blocked(server)).toBe(true)
    await ledger.reconcileSwitches(async () => 'after')
    expect(ledger.get(server, switched)).toMatchObject({
      state: 'succeeded',
      result: { safetyBackupId: safety },
    })
    expect(ledger.blocked(server)).toBe(false)
  })
  it('compacts terminal detail, preserves uncertain receipts and rejects replay within and below the window', async () => {
    ledger = new DataLedger(opened.native, 1, 2)
    const ambiguous = randomUUID()
    opened.native.prepare("INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at,admission_epoch) VALUES (?,'owner',?,'worldRestore','x','uncertain','today',(SELECT epoch FROM node_data_window WHERE singleton=1))").run(ambiguous, other)
    const run = vi.fn(async () => ({ ok: true }))
    const first = ledger.reserve(server, 'owner')
    ledger.submit(server, 'owner', first.id, 'backupCreate', {}, run, first.ticket)
    await vi.waitFor(() => expect(ledger.get(server, first.id).state).toBe('succeeded'))
    for (let i = 0; i < 3; i++) {
      const current = ledger.reserve(server, 'owner')
      ledger.submit(server, 'owner', current.id, 'backupCreate', {}, run, current.ticket)
      await vi.waitFor(() => expect(ledger.blocked(server)).toBe(false))
    }
    expect(() => ledger.get(server, first.id)).toThrow('DATA_OPERATION_NOT_FOUND')
    expect(() => ledger.submit(server, 'owner', first.id, 'backupCreate', {}, run, first.ticket)).toThrow('DATA_TICKET_STALE')
    expect(() => ledger.submit(server, 'owner', randomUUID(), 'backupCreate', {}, run)).toThrow('DATA_TICKET_REQUIRED')
    expect(ledger.get(other, ambiguous).state).toBe('uncertain')
    expect(run).toHaveBeenCalledTimes(4)
    expect(opened.native.prepare('SELECT count(*) n FROM node_data_sequences').get()).toEqual({ n: 2 })
  })

  it('rejects previously issued tickets after restart or restoring a prior registry copy', async () => {
    const recovered = await openDatabase({ path: ':memory:' })
    try {
      const before = ledger.reserve(server, 'owner')
      const run = vi.fn(async () => true)
      expect(() => ledger.submit(other, 'owner', before.id, 'backupCreate', {}, run, before.ticket)).toThrow('DATA_TICKET_STALE')
      expect(() => ledger.submit(server, 'other', before.id, 'backupCreate', {}, run, before.ticket)).toThrow('DATA_TICKET_STALE')
      const restored = new DataLedger(recovered.native)
      expect(() => restored.submit(server, 'owner', before.id, 'backupCreate', {}, run, before.ticket)).toThrow('DATA_TICKET_STALE')
      const restarted = new DataLedger(opened.native)
      expect(() => restarted.submit(server, 'owner', before.id, 'backupCreate', {}, run, before.ticket)).toThrow('DATA_TICKET_STALE')
      expect(run).not.toHaveBeenCalled()
    } finally { recovered.native.close() }
  })

  it('can admit safe recovery work after migrating a legacy ledger at its old 65536-key limit', async () => {
    opened.native.exec(`WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<65536)
      INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at,admission_epoch)
      SELECT 'old-'||n,'scope','old-server','backupCreate','d','succeeded','old',(SELECT epoch FROM node_data_window WHERE singleton=1) FROM counter`)
    ledger = new DataLedger(opened.native)
    const { id, ticket } = ledger.reserve(server, 'owner')
    expect(ledger.submit(server, 'owner', id, 'backupCreate', {}, async () => true, ticket).state).toBe('running')
    await vi.waitFor(() => expect(ledger.get(server, id).state).toBe('succeeded'))
    expect((opened.native.prepare("SELECT count(*) n FROM node_data_receipts WHERE state='succeeded'").get() as { n: number }).n).toBeLessThan(65536)
  })

  it('blocks a legacy runtime insert on a registry where terminal receipts have been compacted', () => {
    const oldInsert = opened.native.prepare("INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at) VALUES (?,'scope',?,'backupCreate','old','running','now')")
    expect(() => oldInsert.run(randomUUID(), server)).toThrow('DATA_TICKET_REQUIRED')
  })

  it('preserves unresolved work and reserves admission for an authorized recovery', async () => {
    ledger = new DataLedger(opened.native, 10, 10, 1)
    const ambiguous = randomUUID(), object = randomUUID()
    opened.native.prepare("INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at,object_id,admission_epoch) VALUES (?,'owner',?,'worldRestore','x','uncertain','today',?,(SELECT epoch FROM node_data_window WHERE singleton=1))").run(ambiguous, other, object)
    const rejected = ledger.reserve(server, 'owner'), recovery = ledger.reserve(other, 'owner')
    const work = vi.fn(async () => true)
    expect(() => ledger.submit(server, 'owner', rejected.id, 'backupCreate', {}, work, rejected.ticket)).toThrow('DATA_JOURNAL_RECOVERY_REQUIRED')
    expect(work).not.toHaveBeenCalled()
    expect(ledger.get(other, ambiguous).state).toBe('uncertain')
    expect(ledger.submit(other, 'owner', recovery.id, 'worldRecover', { object }, work, recovery.ticket).state).toBe('running')
    await vi.waitFor(() => expect(ledger.get(other, recovery.id).state).toBe('succeeded'))
  })

})
