import type {NodeConfiguration} from './configuration.js'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  serverAutomationUpdateSchema,
  backupPolicySchema,
  backupDeleteRequestSchema,
  serverBackupRestoreRequestSchema,
  worldTrashMoveSchema,
  worldTrashRestoreSchema,
  worldTrashConfirmSchema,
} from '@mmsmanager/shared'
import { CHUNK_BYTES, z, transferDigest } from '@mmsmanager/shared/file-link'
import type { createLocalProvider } from '../providers/local.js'
import type { ServerProviderRegistry } from '../providers/provider.js'
import { asNodeData, type DataLedger } from './data-ledger.js'
import { refused } from './file-spool.js'
import { inFileScope } from '../servers/scoped-filesystem.js'
type DataPort = Awaited<ReturnType<typeof createLocalProvider>>['nodeData']
export const readKind = z.enum([
  'lifecycle','worlds',
  'trash',
  'backups',
  'preview',
  'policy',
  'policyPreview', 'runtimeSettings','softwareInfo','scheduledTasks',
  'automation',
])
export const writeKind = z.enum([
  'serverRename','serverUnregister','serverRestore','serverPrepare','serverDelete','recoveryClean','worldTrash',
  'worldRestore',
  'worldPurge',
  'worldRecover',
  'worldActive',
  'backupCreate',
  'backupRestore',
  'backupDelete',
  'policyUpdate',
  'automationUpdate','runtimeUpdate','softwareReplace','restartUpdate','jobAck','taskCreate','taskEdit','taskDelete',
])
const readInput = z.object({ kind: readKind, id: z.uuid().optional() }).strict()
const writeInput = z
  .object({ key: z.uuid(), ticket: z.string().max(128).optional(), kind: writeKind, object: z.uuid().optional(), body: z.unknown() })
  .strict()
const object = (id: string | undefined) => z.uuid().parse(id)
const empty = z.object({}).strict()
const actor = 'runtime-service'
export class NodeData {
  constructor(
    private ledger: DataLedger,
    private provider: ServerProviderRegistry,
    private local: DataPort,
    private dir: string,
    private managed: string,
    readonly config?:NodeConfiguration,
  ) {}
  private reviews = new Map<string, { scope: string; expires: number; error?: string; value?: unknown }>()
  private reviewing = 0
  beginPreview(server: string, scope: string, id: string) {
    this.sweep()
    if (this.reviewing >= 2 || this.reviews.size >= 4) throw refused('TRANSFER_BUSY')
    this.reviewing++
    const ticket = randomUUID(),
      slot: { scope: string; expires: number; error?: string; value?: unknown } = {
        scope,
        expires: Date.now() + 60_000,
      }
    this.reviews.set(ticket, slot)
    void this.read(server, { kind: 'preview', id })
      .then((value) => {
        slot.value = value
      })
      .catch((e: unknown) => {
        const code = (e as { code?: unknown } | null)?.code
        slot.error = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'BACKUP_UNAVAILABLE'
      })
      .finally(() => {
        this.reviewing--
      })
    return { ticket }
  }
  previewReady(scope: string, id: string) {
    const t = this.reviews.get(id)
    if (!t || t.scope !== scope || t.expires < Date.now()) throw refused('TRANSFER_NOT_FOUND')
    if (t.error) {
      this.reviews.delete(id)
      throw refused(t.error)
    }
    t.expires = Date.now() + 60_000
    if (t.value) {
      this.reviews.delete(id)
      return { ready: true, value: t.value }
    }
    return { ready: false }
  }
  scoped<T>(fn: () => Promise<T>) {
    return inFileScope(
      [this.managed, join(this.dir, 'server-backups'), join(this.dir, 'properties-backups'),join(this.dir,'node-software-recovery')],
      fn,
      1024,
    )
  }
  async read(s: string, input: unknown) {
    const d = readInput.parse(input),
      p = this.provider
    return asNodeData(s, '', () =>
      this.scoped(async () => {
        switch (d.kind) {
          case 'lifecycle':if(!this.config?.lifecycle)throw refused('LIFECYCLE_UNAVAILABLE');return this.config.lifecycle.status(s)
          case 'runtimeSettings':case 'softwareInfo':case 'scheduledTasks':
            if(!this.config)throw refused('CONFIG_UNAVAILABLE')
            return d.kind==='runtimeSettings'?this.config.runtime(s):d.kind==='softwareInfo'?this.config.software(s):this.config.tasks.list(s)
          case 'worlds':
            return { worlds: await p.call(s, 'worlds', 'get') }
          case 'trash':
            return { items: await p.call(s, 'worldTrash', 'list', actor) }
          case 'backups':
            return p.call(s, 'backups', 'list')
          case 'preview':
            return { preview: await p.call(s, 'backups', 'preview', object(d.id), true) }
          case 'policy':
            return p.call(s, 'backups', 'getPolicy')
          case 'policyPreview':
            return p.call(s, 'backups', 'policyPreview')
          case 'automation':
            return { automation: await p.call(s, 'automation', 'get') }
        }
      }),
    )
  }
  reserve(s: string, scope: string) {
    return this.ledger.reserve(s, scope)
  }
  submit(s: string, scope: string, input: unknown) {
    const d = writeInput.parse(input),
      p = this.provider
    return {
      operation: this.ledger.submit(
        s,
        scope,
        d.key,
        d.kind,
        { object: d.object ?? null, body: d.body },
        (progress) =>
          this.scoped(async () => {
            if (!['serverRename','serverRestore','serverUnregister','policyUpdate','automationUpdate','runtimeUpdate','restartUpdate','jobAck','taskCreate','taskEdit','taskDelete'].includes(d.kind) && !this.ledger.stopped(s))
              throw refused('WORLD_NOT_STOPPED')
            switch (d.kind) {
              case 'serverRename':case 'serverUnregister':case 'serverRestore':case 'serverPrepare':case 'serverDelete':case 'recoveryClean':
                if(!this.config?.lifecycle)throw refused('LIFECYCLE_UNAVAILABLE');return this.config.lifecycle.submit(s,d.kind,d.key,d.body)
              case 'softwareReplace':case 'runtimeUpdate':case 'restartUpdate':case 'jobAck':case 'taskCreate':case 'taskEdit':case 'taskDelete':
                if(!this.config)throw refused('CONFIG_UNAVAILABLE')
                return this.config.submit(s,d.kind,d.key,d.object,d.body)
              case 'worldTrash': {
                const v = worldTrashMoveSchema.parse(d.body)
                return p.call(s, 'worldTrash', 'move', actor, v.source, v.confirmation)
              }
              case 'worldRestore': {
                const v = worldTrashRestoreSchema.parse(d.body)
                return p.call(
                  s,
                  'worldTrash',
                  'restore',
                  actor,
                  object(d.object),
                  v.destination,
                  v.confirmation,
                )
              }
              case 'worldPurge':
                return p.call(
                  s,
                  'worldTrash',
                  'purge',
                  actor,
                  object(d.object),
                  worldTrashConfirmSchema.parse(d.body).confirmation,
                )
              case 'worldRecover':
                empty.parse(d.body)
                return p.call(s, 'worldTrash', 'recover', actor, object(d.object))
              case 'worldActive': {
                const v = z
                  .object({
                    destination: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
                    expectedSha256: transferDigest,
                    confirmation: z.string().max(80),
                  })
                  .strict()
                  .parse(d.body)
                if (v.confirmation !== 'SWITCH ' + v.destination) throw refused('WORLD_CONFIRMATION_REQUIRED')
                return this.local.switchWorld(
                  s,
                  actor,
                  v.destination,
                  v.expectedSha256,
                  (old, next, safety) => this.ledger.switchIntent(s, old, next, safety),
                )
              }
              case 'backupCreate':
                empty.parse(d.body)
                return {
                  backup: await p.call(s, 'backups', 'create', actor, { onArchiveProgress: progress }),
                }
              case 'backupRestore':
                return p.call(
                  s,
                  'backups',
                  'restore',
                  actor,
                  object(d.object),
                  serverBackupRestoreRequestSchema.parse(d.body).confirmation,
                  progress,
                  true,
                )
              case 'backupDelete':
                return p.call(
                  s,
                  'backups',
                  'deleteBackup',
                  object(d.object),
                  actor,
                  backupDeleteRequestSchema.parse(d.body).confirmation,
                )
              case 'policyUpdate':
                return p.call(s, 'backups', 'updatePolicy', actor, backupPolicySchema.parse(d.body))
              case 'automationUpdate':
                return {
                  automation: await p.call(
                    s,
                    'automation',
                    'update',
                    actor,
                    serverAutomationUpdateSchema.parse(d.body),
                  ),
                }
            }
          }),
        d.ticket,
      ),
    }
  }
  get(s: string, id: string) {
    return { operation: this.ledger.get(s, id) }
  }
  list(s: string) {
    return { operations: this.ledger.list(s) }
  }
  // A verified, pinned archive descriptor avoids a second multi-GiB disk copy. Each chunk
  // is independently hashed, while the finished download must match the immutable local ledger.
  private readers = new Map<
    string,
    {
      scope: string
      data: Awaited<ReturnType<DataPort['openArchive']>>
      ctime: number
      mtime: number
      expires: number
    }
  >()
  private opening = 0
  private pending = new Map<
    string,
    { scope: string; expires: number; error?: string; value?: { id: string; size: number; sha256: string } }
  >()
  beginDownload(s: string, scope: string, id: string) {
    this.sweep()
    if (this.readers.size + this.opening >= 3 || this.pending.size >= 6) throw refused('TRANSFER_BUSY')
    const key = randomUUID(),
      ticket: {
        scope: string
        expires: number
        error?: string
        value?: { id: string; size: number; sha256: string }
      } = { scope, expires: Date.now() + 60_000 }
    this.pending.set(key, ticket)
    this.opening++
    void this.scoped(() => this.local.openArchive(s, id))
      .then(async (data) => {
        try {
          const st = await data.handle.stat()
          if (!this.pending.has(key) || ticket.expires < Date.now()) throw refused('TRANSFER_CANCELLED')
          this.readers.set(key, {
            scope,
            data,
            ctime: st.ctimeMs,
            mtime: st.mtimeMs,
            expires: Date.now() + 60_000,
          })
          ticket.value = { id: key, size: data.sizeBytes, sha256: data.backup.archiveSha256 }
        } catch (e) {
          try {
            await data.handle.close()
          } finally {
            data.release()
          }
          throw e
        }
      })
      .catch((e: unknown) => {
        const code = (e as { code?: unknown } | null)?.code
        ticket.error =
          typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'BACKUP_UNAVAILABLE'
      })
      .finally(() => {
        this.opening--
      })
    return { ticket: key }
  }
  ready(scope: string, id: string) {
    const t = this.pending.get(id)
    if (!t || t.scope !== scope || t.expires < Date.now()) throw refused('TRANSFER_NOT_FOUND')
    if (t.error) {
      this.pending.delete(id)
      throw refused(t.error)
    }
    t.expires = Date.now() + 60_000
    if (t.value) {
      this.pending.delete(id)
      return { ready: true, snapshot: t.value }
    }
    return { ready: false }
  }
  has(id: string) {
    return this.readers.has(id) || this.pending.has(id)
  }
  release(scope: string, id: string) {
    const t = this.pending.get(id)
    if (t) {
      if (scope !== t.scope) throw refused('TRANSFER_NOT_FOUND')
      this.pending.delete(id)
    }
    const r = this.readers.get(id)
    if (t && !r) return { cancelled: true }
    if (!r || scope !== r.scope) throw refused('TRANSFER_NOT_FOUND')
    this.readers.delete(id)
    void r.data.handle
      .close()
      .finally(r.data.release)
      .catch(() => {})
    return { cancelled: true }
  }
  async pull(scope: string, id: string, offset: number) {
    const r = this.readers.get(id)
    if (!r || r.expires < Date.now() || scope !== r.scope) throw refused('TRANSFER_NOT_FOUND')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= r.data.sizeBytes)
      throw refused('TRANSFER_OFFSET')
    const stable = async () => {
      const stat = await r.data.handle.stat()
      if (
        stat.nlink !== 1 ||
        stat.ctimeMs !== r.ctime ||
        stat.mtimeMs !== r.mtime ||
        stat.size !== r.data.sizeBytes
      )
        throw refused('TRANSFER_SOURCE_CHANGED')
    }
    await stable()
    const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, r.data.sizeBytes - offset))
    const { bytesRead } = await r.data.handle.read(bytes, 0, bytes.length, offset)
    if (bytesRead !== bytes.length) throw refused('TRANSFER_INTEGRITY')
    await stable()
    r.expires = Date.now() + 60_000
    return {
      offset,
      data: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  }
  sweep(close = false) {
    for (const [id, t] of this.reviews) if (close || t.expires < Date.now()) this.reviews.delete(id)
    for (const [id, t] of this.pending) if (close || t.expires < Date.now()) this.release(t.scope, id)
    for (const [id, r] of this.readers) if (close || r.expires < Date.now()) this.release(r.scope, id)
  }
}
