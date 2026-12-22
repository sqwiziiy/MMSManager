import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from '@mmsmanager/shared/file-link'
import { refused } from './file-spool.js'

const context = new AsyncLocalStorage<{ server: string; key: string }>()
export const asNodeData = <T>(server: string, key: string, work: () => T) =>
  context.run({ server, key }, work)
export const nodeDataActor = (server: string, actor: string) =>
  actor === 'runtime-service' && context.getStore()?.server === server
const publicCode = (e: unknown) => {
  const c = (e as { code?: unknown } | null)?.code
  return typeof c === 'string' && /^[A-Z0-9_]{1,80}$/.test(c) ? c : 'DATA_OPERATION_FAILED'
}
type Row = {
  id: string
  scope: string
  server: string
  kind: string
  digest: string
  state: string
  bytes: number
  at: string
  error: string | null
  result: string | null
  object_id: string | null
  before_sha: string | null
  after_sha: string | null
  safety: string | null
}
const publicRow = (r: Row) => ({
  id: r.id,
  kind: r.kind,
  state: r.state,
  processedBytes: r.bytes,
  updatedAt: r.at,
  error: r.error,
  result: r.result ? (JSON.parse(r.result) as unknown) : null,
})
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  return (
    '{' +
    Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonical((v as Record<string, unknown>)[k]))
      .join(',') +
    '}'
  )
}
export const REPLAY_WINDOW = 1024
export const TERMINAL_RECEIPTS = 2048
export const UNRESOLVED_RECEIPTS = 4096
const RECOVERY_RESERVE = 16
/** A fresh per-supervisor secret rejects old tickets even after restoring a registry backup.
 * Within a run, the durable sliding sequence window and receipt are updated together.
 * Issuing a ticket never claims or executes anything. */
export class DataLedger {
  private readonly epoch = randomUUID()
  private readonly key = randomBytes(32)
  private issued = 0

  constructor(private sql: Database.Database, private retention = TERMINAL_RECEIPTS, private window = REPLAY_WINDOW, private unresolved = UNRESOLVED_RECEIPTS) {
    if (!Number.isSafeInteger(retention) || retention < 0 || !Number.isSafeInteger(window) || window < 1 || !Number.isSafeInteger(unresolved) || unresolved < 1)
      throw new Error('Invalid data journal limits')
    sql.exec(`CREATE TABLE IF NOT EXISTS node_data_receipts(id TEXT PRIMARY KEY,scope TEXT NOT NULL,server TEXT NOT NULL,kind TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,bytes INTEGER NOT NULL DEFAULT 0,at TEXT NOT NULL,error TEXT,result TEXT,object_id TEXT,before_sha TEXT,after_sha TEXT,safety TEXT);
      CREATE INDEX IF NOT EXISTS node_data_scope ON node_data_receipts(server,state,at);`)
    sql.exec(`CREATE INDEX IF NOT EXISTS node_data_terminal ON node_data_receipts(at DESC,id DESC) WHERE state IN ('succeeded','failed');
      CREATE INDEX IF NOT EXISTS node_data_unresolved ON node_data_receipts(id) WHERE state IN ('running','uncertain');
      CREATE TABLE IF NOT EXISTS node_data_window(singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch TEXT NOT NULL, high INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS node_data_sequences(seq INTEGER PRIMARY KEY);`)
    sql.transaction(() => {
      if (!(sql.pragma('table_info(node_data_receipts)') as { name: string }[]).some(c => c.name === 'admission_epoch'))
        sql.exec('ALTER TABLE node_data_receipts ADD COLUMN admission_epoch TEXT')
      // Upgrading the guard and deleting receipts must be atomic, including the first startup.
      // An old supervisor on this upgraded registry cannot accept a forgotten UUID.
      sql.exec(`CREATE TRIGGER IF NOT EXISTS node_data_require_admission BEFORE INSERT ON node_data_receipts
        WHEN NOT EXISTS (SELECT 1 FROM node_data_window WHERE singleton=1 AND epoch=NEW.admission_epoch)
        BEGIN SELECT RAISE(ABORT,'DATA_TICKET_REQUIRED'); END;`)
      sql.prepare('INSERT OR REPLACE INTO node_data_window(singleton,epoch,high) VALUES (1,?,0)').run(this.epoch)
      sql.exec('DELETE FROM node_data_sequences')
      this.compact()
    }).immediate()
    // Same database/transaction as the actual local journal: a power loss cannot leave
    // a published world intent disconnected from its command receipt.
    for (const name of ['before_sha', 'after_sha', 'safety'])
      if (!(sql.pragma('table_info(node_data_receipts)') as { name: string }[]).some((c) => c.name === name))
        sql.exec('ALTER TABLE node_data_receipts ADD COLUMN ' + name + ' TEXT')
    sql.function('mms_data_key', () => context.getStore()?.key ?? null)
    for (const [table, event, condition] of [
      ['world_trash', 'INSERT', "kind='worldTrash'"],
      ['world_trash', 'UPDATE', "kind IN ('worldRestore','worldPurge','worldRecover')"],
      ['local_server_backup_restores', 'INSERT', "kind='backupRestore'"],
      ['local_server_backups', 'INSERT', "kind='backupCreate' AND NEW.kind='manual'"],
    ])
      sql.exec(
        `CREATE TEMP TRIGGER IF NOT EXISTS receipt_${table}_${event} AFTER ${event} ON ${table} BEGIN UPDATE node_data_receipts SET object_id=NEW.id WHERE id=mms_data_key() AND server=NEW.server_id AND ${condition}; END`,
      )
    sql.exec(`CREATE TEMP TRIGGER IF NOT EXISTS receipt_backup_delete AFTER INSERT ON backup_deletions BEGIN
      UPDATE node_data_receipts SET object_id=NEW.backup_id WHERE id=mms_data_key() AND server=NEW.server_id AND kind='backupDelete';END;
      CREATE TEMP TRIGGER IF NOT EXISTS receipt_node_config AFTER INSERT ON local_server_events BEGIN UPDATE node_data_receipts SET object_id=NEW.action
      WHERE id=mms_data_key() AND server=NEW.server_id AND (
        (kind='softwareReplace' AND NEW.action IN ('server-software-replaced','server-software-recovery-required','server-software-rolled-back')) OR
        (kind IN ('taskCreate','taskEdit','taskDelete') AND NEW.action='node-task-updated') OR
        (kind='restartUpdate' AND NEW.action='server-restart-schedule-updated') OR
        (kind='runtimeUpdate' AND NEW.action='server-runtime-settings-updated') OR
        (kind='jobAck' AND NEW.action='server-backup-schedule-missed-acknowledged')); END;
      CREATE TEMP TRIGGER IF NOT EXISTS receipt_settings AFTER INSERT ON local_server_events BEGIN UPDATE node_data_receipts SET object_id=CAST(NEW.id AS TEXT)
      WHERE id=mms_data_key() AND server=NEW.server_id AND ((kind='automationUpdate' AND NEW.action='server-backup-schedule-updated') OR (kind='policyUpdate' AND NEW.action='server-backup-policy-updated'));END;`)
  }
  reserve(server: string, scope: string) {
    if (this.issued >= Number.MAX_SAFE_INTEGER) throw refused('DATA_TICKET_REQUIRED')
    const seq = ++this.issued
    const id = randomUUID()
    const mac = this.signTicket(server, scope, id, seq)
    return { id, ticket: `${this.epoch}.${seq}.${mac.toString('base64url')}` }
  }

  private signTicket(server: string, scope: string, id: string, seq: number) {
    return createHmac('sha256', this.key).update(JSON.stringify([this.epoch, server, scope, id, seq])).digest()
  }

  private claim(server: string, scope: string, id: string, ticket: string | undefined) {
    if (!ticket) throw refused('DATA_TICKET_REQUIRED')
    const parts = /^([a-f0-9-]{36})\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/.exec(ticket)
    if (!parts || parts[1] !== this.epoch) throw refused('DATA_TICKET_STALE')
    const seq = Number(parts[2])
    if (!Number.isSafeInteger(seq) || seq > this.issued) throw refused('DATA_TICKET_STALE')
    const mac = Buffer.from(parts[3]!, 'base64url')
    if (mac.length !== 32 || !timingSafeEqual(mac, this.signTicket(server, scope, id, seq)))
      throw refused('DATA_TICKET_STALE')
    const row = this.sql.prepare('SELECT epoch,high FROM node_data_window WHERE singleton=1').get() as { epoch: string; high: number } | undefined
    if (!row || row.epoch !== this.epoch || seq <= row.high - this.window ||
        this.sql.prepare('SELECT 1 FROM node_data_sequences WHERE seq=?').get(seq))
      throw refused('DATA_TICKET_STALE')
    const high = Math.max(row.high, seq)
    this.sql.prepare('INSERT INTO node_data_sequences(seq) VALUES (?)').run(seq)
    this.sql.prepare('UPDATE node_data_window SET high=? WHERE singleton=1').run(high)
    this.sql.prepare('DELETE FROM node_data_sequences WHERE seq<=?').run(high - this.window)
  }

  private compact() {
    this.sql.prepare(`DELETE FROM node_data_receipts WHERE id IN (
      SELECT id FROM node_data_receipts WHERE state IN ('succeeded','failed')
      ORDER BY at DESC,id DESC LIMIT 256 OFFSET ?)`).run(this.retention)
  }

  /** Opt in *before* entering the local registry operation. In this protocol, registration,
   * retention identity, audit and the terminal receipt can only commit together.
   * Older uncertain receipts have no such proof and must remain blocked. */
  prepareRegistration(server: string, kind: 'serverUnregister' | 'serverRestore') {
    const key = context.getStore()
    if (key?.server !== server || !this.sql.prepare(
      "UPDATE node_data_receipts SET object_id='registration-tx-v1' WHERE id=? AND server=? AND kind=? AND state='running' AND object_id IS NULL",
    ).run(key.key, server, kind).changes) throw refused('DATA_RECOVERY_REQUIRED')
  }

  commitRegistration(server: string, kind: 'serverUnregister' | 'serverRestore') {
    const key = context.getStore()
    if (!this.sql.inTransaction || key?.server !== server || !this.sql.prepare(
      "UPDATE node_data_receipts SET state='succeeded',result=?,at=?,error=NULL WHERE id=? AND server=? AND kind=? AND state='running' AND object_id='registration-tx-v1'",
    ).run(JSON.stringify(kind === 'serverUnregister' ? { retained: true } : { restored: true }),
      new Date().toISOString(), key.key, server, kind).changes) throw refused('DATA_RECOVERY_REQUIRED')
  }

  switchIntent(server: string, before: string, after: string, safety: string) {
    const key = context.getStore()
    if (
      key?.server !== server ||
      !this.sql
        .prepare(
          "UPDATE node_data_receipts SET before_sha=?,after_sha=?,safety=? WHERE id=? AND server=? AND kind='worldActive' AND state='running'",
        )
        .run(before, after, safety, key.key, server).changes
    )
      throw refused('DATA_RECOVERY_REQUIRED')
  }
  async reconcileSwitches(read: (s: string) => Promise<string>) {
    const rows = this.sql
      .prepare("SELECT * FROM node_data_receipts WHERE state='uncertain' AND kind='worldActive'")
      .all() as Row[]
    for (const r of rows)
      try {
        const current = await read(r.server)
        if (!r.before_sha || current === r.before_sha)
          this.finish(r.id, 'failed', 'INTERRUPTED_BEFORE_PUBLICATION', null)
        else if (current === r.after_sha && r.safety)
          this.finish(r.id, 'succeeded', null, { safetyBackupId: r.safety })
      } catch {
        /* ambiguous/gone/unsafe: retain persistent start guard */
      }
  }
  reconcile(uncertainOnly = false) {
    const rows = this.sql
      .prepare(
        'SELECT * FROM node_data_receipts WHERE ' +
          (uncertainOnly ? "state='uncertain'" : "state IN ('running','uncertain')"),
      )
      .all() as Row[]
    for (const r of rows) {
      let state = 'uncertain',
        error: string | null = 'DATA_RECOVERY_REQUIRED',
        result: unknown = null
      if (['worldTrash', 'worldRestore', 'worldPurge', 'worldRecover'].includes(r.kind)) {
        const w =
          r.object_id &&
          (this.sql
            .prepare('SELECT phase,safety_backup_id AS safety FROM world_trash WHERE id=? AND server_id=?')
            .get(r.object_id, r.server) as { phase: string; safety: string } | undefined)
        if (!w && !r.object_id) {
          state = 'failed'
          error = 'INTERRUPTED_BEFORE_PUBLICATION'
        } else if (
          w &&
          (r.kind === 'worldRecover'
            ? ['available', 'purged', 'restored'].includes(w.phase)
            : w.phase ===
              (
                { worldTrash: 'available', worldRestore: 'restored', worldPurge: 'purged' } as Record<
                  string,
                  string
                >
              )[r.kind])
        ) {
          state = 'succeeded'
          error = null
          result = { id: r.object_id, safetyBackupId: w.safety }
        }
      } else if (r.kind === 'backupRestore') {
        const table = 'local_server_backup_restores'
        const w = r.object_id
          ? (this.sql
              .prepare('SELECT status FROM ' + table + ' WHERE id=? AND server_id=?')
              .get(r.object_id, r.server) as { status: string } | undefined)
          : undefined
        if (!r.object_id || w?.status === 'rolled-back') {
          state = 'failed'
          error = 'INTERRUPTED_ROLLED_BACK'
        } else if (w?.status === 'completed') {
          state = 'succeeded'
          error = null
          result = { recovered: true }
        }
      } else if (r.kind === 'backupCreate') {
        if (
          r.object_id &&
          this.sql
            .prepare('SELECT 1 FROM local_server_backups WHERE id=? AND server_id=?')
            .get(r.object_id, r.server)
        ) {
          state = 'succeeded'
          error = null
          result = { id: r.object_id, recovered: true }
        } else {
          state = 'failed'
          error = 'INTERRUPTED_BEFORE_PUBLICATION'
        }
      }
      if (['serverUnregister', 'serverRestore'].includes(r.kind) && r.object_id === 'registration-tx-v1') {
        // A committed mutation would already have committed its succeeded receipt.
        state = 'failed'
        error = 'INTERRUPTED_BEFORE_PUBLICATION'
      }
      if(r.kind==='softwareReplace'){
        if(!r.object_id){state='failed';error='INTERRUPTED_BEFORE_PUBLICATION'}
        if(r.object_id==='server-software-rolled-back'){state='failed';error='INTERRUPTED_ROLLED_BACK'}
        if(r.object_id==='server-software-replaced'){state='succeeded';error=null;result={recovered:true}}
      }
      if (['policyUpdate','automationUpdate','runtimeUpdate','restartUpdate','jobAck','taskCreate','taskEdit','taskDelete'].includes(r.kind)) {
        if (r.object_id) {
          state = 'succeeded'
          error = null
          result = { recovered: true }
        } else {
          state = 'failed'
          error = 'INTERRUPTED_BEFORE_PUBLICATION'
        }
      }
      if (r.kind === 'backupDelete') {
        if (!r.object_id) {
          state = 'failed'
          error = 'INTERRUPTED_BEFORE_PUBLICATION'
        } else if (
          !this.sql
            .prepare('SELECT 1 FROM local_server_backups WHERE id=? AND server_id=?')
            .get(r.object_id, r.server) &&
          !this.sql
            .prepare('SELECT 1 FROM backup_deletions WHERE backup_id=? AND server_id=?')
            .get(r.object_id, r.server)
        ) {
          state = 'succeeded'
          error = null
          result = { backupId: r.object_id, deleted: true }
        }
      }
      this.finish(r.id, state, error, result)
    }
  }
  private finish(id: string, state: string, error: string | null, result: unknown, bytes = 0) {
    const value = JSON.stringify(result ?? null)
    this.sql
      .prepare("UPDATE node_data_receipts SET state=?,error=?,result=?,bytes=MAX(bytes,?),at=? WHERE id=? AND state IN ('running','uncertain')")
      .run(
        state,
        error,
        Buffer.byteLength(value) <= 32768 ? value : '{"recovered":true}',
        bytes,
        new Date().toISOString(),
        id,
      )
  }
  stopped(server: string) {
    return !!this.sql
      .prepare("SELECT 1 FROM local_server_runtime WHERE server_id=? AND status='stopped'")
      .get(server)
  }
  blocked(server: string) {
    return !!this.sql
      .prepare(
        "SELECT 1 FROM node_data_receipts WHERE server=? AND state IN ('running','uncertain') AND id<>?",
      )
      .get(server, context.getStore()?.key ?? '')
  }
  get(server: string, id: string) {
    const row = this.sql
      .prepare('SELECT * FROM node_data_receipts WHERE id=? AND server=?')
      .get(id, server) as Row | undefined
    if (!row) throw refused('DATA_OPERATION_NOT_FOUND')
    return publicRow(row)
  }
  list(server: string) {
    return (
      this.sql
        .prepare(
          'SELECT id,kind,state,bytes,at,error,NULL AS result FROM node_data_receipts WHERE server=? ORDER BY at DESC LIMIT 50',
        )
        .all(server) as Row[]
    ).map(publicRow)
  }
  submit(
    server: string,
    scope: string,
    id: string,
    kind: string,
    input: unknown,
    run: (progress: (n: number) => void) => Promise<unknown>,
    ticket?: string,
  ) {
    z.uuid().parse(id)
    const digest = createHash('sha256').update(canonical(input)).digest('hex')
    const existing = this.sql.prepare('SELECT * FROM node_data_receipts WHERE id=?').get(id) as
      | Row
      | undefined
    if (existing) {
      if (
        existing.server !== server ||
        existing.scope !== scope ||
        existing.kind !== kind ||
        existing.digest !== digest
      )
        throw refused('DATA_KEY_CONFLICT')
      return publicRow(existing)
    }
    if (this.blocked(server) && kind !== 'worldRecover') throw refused('DATA_OPERATION_BUSY_OR_UNCERTAIN')
    if (kind === 'worldRecover') {
      const object = (input as { object?: unknown })?.object
      if (
        typeof object !== 'string' ||
        this.sql
          .prepare(
            "SELECT 1 FROM node_data_receipts WHERE server=? AND (state='running' OR (state='uncertain' AND (kind NOT IN ('worldTrash','worldRestore','worldPurge','worldRecover') OR object_id IS NULL OR object_id<>?)))",
          )
          .get(server, object)
      )
        throw refused('DATA_OPERATION_BUSY_OR_UNCERTAIN')
    }
    if (this.sql.prepare("SELECT 1 FROM node_data_receipts WHERE state='running' LIMIT 1 OFFSET 3").get())
      throw refused('DATA_OPERATION_BUSY')
    this.sql.transaction(() => {
      const limit = this.unresolved + (kind === 'worldRecover' ? RECOVERY_RESERVE : 0)
      if (this.sql.prepare("SELECT 1 FROM node_data_receipts WHERE state IN ('running','uncertain') LIMIT 1 OFFSET ?").get(limit - 1))
        throw refused('DATA_JOURNAL_RECOVERY_REQUIRED')
      this.claim(server, scope, id, ticket)
      this.sql
        .prepare("INSERT INTO node_data_receipts(id,scope,server,kind,digest,state,at,admission_epoch) VALUES (?,?,?,?,?,'running',?,?)")
        .run(id, scope, server, kind, digest, new Date().toISOString(), this.epoch)
    }).immediate()
    let highest = 0
    const persist = (s: string, e: string | null, v: unknown) => {
      // Leave running receipt in durable storage if the terminal write fails;
      // never retry the side effect, even when disk space later returns.
      try {
        this.finish(id, s, e, v, highest)
      } catch {
        /* operator must inspect; start remains locked */
      }
    }
    let previous = 0
    const progress = (bytes: number) => {
      if (!Number.isSafeInteger(bytes) || bytes < 0) return
      highest = Math.max(highest, bytes)
      if (Date.now() - previous < 250) return
      previous = Date.now()
      this.sql
        .prepare('UPDATE node_data_receipts SET bytes=MAX(bytes,?),at=? WHERE id=?')
        .run(bytes, new Date().toISOString(), id)
    }
    void asNodeData(server, id, async () => {
      try {
        const result = await run(progress)
        persist('succeeded', null, result)
        if (kind === 'worldRecover') this.reconcile(true)
      } catch (e) {
        const code = publicCode(e)
        const row = this.sql
          .prepare('SELECT object_id,before_sha FROM node_data_receipts WHERE id=?')
          .get(id) as Pick<Row, 'object_id' | 'before_sha'>
        // An exception is not proof of failure after a linked domain intent or
        // fingerprinted publication. Resolve from durable facts; do not unlock on a guess.
        if (
          code.includes('RECOVERY_REQUIRED') ||
          code.includes('ROLLBACK_FAILED') ||
          (row.object_id && row.object_id !== 'registration-tx-v1') ||
          row.before_sha
        ) {
          persist('uncertain', code, null)
          this.reconcile(true)
        } else persist('failed', code, null)
      } finally {
        // Housekeeping cannot revise a durable operation outcome.
        try { this.compact() } catch { /* retry on next successful write or startup */ }
      }
    }).catch(() => {
      /* receipt remains locked */
    })
    return this.get(server, id)
  }
}
