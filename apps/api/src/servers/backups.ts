import { fsop } from './world-fs.js'
import { parseJavaProperties } from './java-properties.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { realpath, statfs } from 'node:fs/promises'
import { chmod, lstat, mkdir, open, opendir, rename, rm, rmdir, utimes } from './scoped-filesystem.js'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { and, desc, eq, sql } from 'drizzle-orm'
import { backupSettingsSchema, DEFAULT_BACKUP_SETTINGS } from '@mmsmanager/shared'
import type { BackupSettings } from '@mmsmanager/shared'
import type { AppDatabase } from '../db/client.js'
import { backupDeletions, serverBackupPolicies, backupSettings as backupSettingsTable, localServerBackupRestores, localServerBackups, localServerEvents, localServerRuntime, localServerWorldOperations, worldTrash, localServers, users } from '../db/schema.js'
import type { ServerProcessManager } from './processes.js'
import type { ServerRegistry } from './registry.js'

export function validateBackupDeletion(serverId: string, backupId: string, confirmation: string): void {
  if (confirmation !== `DELETE ${backupId}`) throw new ServerBackupError('BACKUP_DELETE_CONFIRMATION_FAILED', 'Confirm the selected backup before deleting it.')
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(serverId)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(backupId)) throw new ServerBackupError('BACKUP_UNSAFE', 'Invalid backup identifier.')
}

const ARCHIVE_MAGIC = Buffer.from('MMSBACK1')
const ARCHIVE_END = Buffer.from('MMSBEND1')
const ENTRY_HEADER_BYTES = 25
const MAX_SUPPORTED_ARCHIVE_BYTES = 256 * 1024 ** 3
const MAX_SUPPORTED_BACKUP_ENTRIES = 250_000
const MAX_PATH_BYTES = 4096
const MAX_SUPPORTED_MANIFEST_BYTES = 128 * 1024 * 1024
const IO_CHUNK_BYTES = 128 * 1024
const PRIVATE_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker'])

export class ServerBackupError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

type BackupKind = 'manual' | 'pre-restore'
type BackupOrigin = 'manual' | 'scheduled' | 'system'
type ExclusionReason = 'private-panel-data' | 'private-system-data' | 'private-credential' | 'symlink' | 'hardlink' | 'special-file' | 'nested-mount' | 'unsafe-path' | 'user-rule'
type ManifestEntry = { path: string; kind: 'file' | 'directory'; sizeBytes: number; mode: number; modifiedAtMs: number; sha256: string | null }
type ExcludedEntry = { path: string; reason: ExclusionReason }
type BackupManifest = {
  version: 1
  backupId: string
  serverId: string
  kind: BackupKind
  createdAt: string
  archiveSizeBytes: number
  archiveSha256: string
  worldPaths: string[]
  entryCount: number
  fileCount: number
  totalFileBytes: number
  excludedCount: number
  excluded: ExcludedEntry[]
  excludedPathsTruncated: boolean
  entries: ManifestEntry[]
  userExclusions?: string[]
}
type ScannedEntry = ManifestEntry & { dev: number; ino: number; nlink: number; ctimeMs: number }
type DirectoryIdentity = { path: string; dev: number; ino: number; mtimeMs: number; ctimeMs: number }
type ServerRow = typeof localServers.$inferSelect
type BackupRow = typeof localServerBackups.$inferSelect
type RestoreRow = typeof localServerBackupRestores.$inferSelect
type ServiceHooks = {
  restorePhase?: (point:'staging'|'parked'|'installed'|'committed') => void | Promise<void>
  beforeInstall?: () => void | Promise<void>
  operationClock?: () => number
  availableBytes?: (path: string) => Promise<number>
  manifestLimitBytes?: number
  deletionStep?: (step: 'intent' | 'quarantine' | 'purged') => void | Promise<void>
  afterComparison?: () => void | Promise<void>
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && 'code' in error }
function inside(root: string, path: string): boolean {
  const value = relative(root, path)
  return value !== '' && value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value)
}
function backupPath(value: string): boolean {
  if (!value || Buffer.byteLength(value, 'utf8') > MAX_PATH_BYTES || value.startsWith('/') || value.includes('\\')
    || Array.from(value).some((char) => { const code = char.charCodeAt(0); return code <= 31 || code === 127 || code === 0xfffd })) return false
  const parts = value.split('/')
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..' && Buffer.byteLength(part, 'utf8') <= 255)
}
export function validBackupRules(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && value.every((path: unknown) =>
    typeof path === 'string' && backupPath(path) && !path.includes('*') && !path.includes('?') && !path.includes(':'))
    && new Set(value).size === value.length
    && !value.some((path: string) => value.some((other: string) => other !== path && path.startsWith(other + '/')))
}

export class BackupUnchanged extends Error {
  constructor(readonly backupId: string) { super('The server content matches the last verified backup.') }
}

function exclusion(path: string): ExclusionReason | null {
  const parts = path.split('/')
  if (parts.length === 1 && /^\.mmsmanager-software-stage-[0-9a-f-]{36}$/i.test(parts[0]!)) return 'private-system-data'
  if (parts[0] === '.mmsmanager' && ['software-rollback', 'world-trash'].includes(parts[1] ?? '')) return 'private-system-data'
  if (parts.some((part) => PRIVATE_SEGMENTS.has(part))) return 'private-system-data'
  const name = (parts.at(-1) ?? '').toLowerCase()
  if (/^mmsmanager\.sqlite(?:-(?:wal|shm))?$/.test(name)) return 'private-system-data'
  if (/^\.env(?:\.|$)/.test(name) || /^(?:id_(?:rsa|ed25519|ecdsa|dsa)|credentials|secrets|auth|token|access_token|refresh_token)(?:\.[^.]+)?$/.test(name)
    || /^(?:\.npmrc|\.netrc|\.pypirc|authorized_keys)$/.test(name) || /\.(?:pem|key|p12|pfx)$/.test(name)) return 'private-credential'
  return null
}
function asSafeInteger(value: bigint): number | null {
  const numeric = Number(value)
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null
}
function safeMode(mode: number): number {
  const safe = mode & 0o755
  return safe === 0 ? 0o600 : safe
}
function manifestShape(value: unknown): value is BackupManifest {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<BackupManifest>
  if (item.version !== 1 || typeof item.backupId !== 'string' || typeof item.serverId !== 'string'
    || !['manual', 'pre-restore'].includes(String(item.kind)) || typeof item.createdAt !== 'string'
    || !Number.isSafeInteger(item.archiveSizeBytes) || typeof item.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.archiveSha256)
    || !Number.isInteger(item.entryCount) || !Number.isInteger(item.fileCount) || typeof item.totalFileBytes !== 'number' || !Number.isSafeInteger(item.totalFileBytes)
    || typeof item.excludedCount !== 'number' || !Number.isInteger(item.excludedCount) || !Array.isArray(item.entries) || item.entries.length > MAX_SUPPORTED_BACKUP_ENTRIES
    || !Array.isArray(item.excluded) || item.excluded.length > 1000 || typeof item.excludedPathsTruncated !== 'boolean'
    || !Array.isArray(item.worldPaths) || item.worldPaths.length > 100 || item.worldPaths.some((path) => typeof path !== 'string' || !backupPath(path))
    || new Set(item.worldPaths).size !== item.worldPaths.length) return false
  for (const entry of item.entries) {
    if (typeof entry !== 'object' || entry === null || !backupPath(entry.path) || !['file', 'directory'].includes(entry.kind)
      || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0 || !Number.isInteger(entry.mode) || !Number.isSafeInteger(entry.modifiedAtMs)
      || (entry.kind === 'file' ? typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) : entry.sha256 !== null || entry.sizeBytes !== 0)) return false
  }
  for (const skipped of item.excluded) {
    if (typeof skipped !== 'object' || skipped === null || !backupPath(skipped.path)
      || !['private-panel-data', 'private-system-data', 'private-credential', 'symlink', 'hardlink', 'special-file', 'nested-mount', 'unsafe-path', 'user-rule'].includes(skipped.reason)) return false
  }
  if (item.userExclusions !== undefined && (!Array.isArray(item.userExclusions) || !validBackupRules(item.userExclusions))) return false
  return item.entryCount === item.entries.length && item.fileCount === item.entries.filter((entry) => entry.kind === 'file').length
    && item.excludedCount >= item.excluded.length && item.totalFileBytes >= 0
}

async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const result = await handle.write(bytes, offset, bytes.byteLength - offset, null)
    if (result.bytesWritten <= 0) throw new ServerBackupError('BACKUP_WRITE_FAILED', 'The archive could not be written completely.')
    offset += result.bytesWritten
  }
}
async function readExact(handle: FileHandle, position: number, size: number): Promise<Buffer> {
  if (!Number.isSafeInteger(size) || size < 0 || size > Math.max(IO_CHUNK_BYTES, MAX_PATH_BYTES + ENTRY_HEADER_BYTES)) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive contains an invalid record size.')
  const buffer = Buffer.allocUnsafe(size)
  let offset = 0
  while (offset < size) {
    const result = await handle.read(buffer, offset, size - offset, position + offset)
    if (result.bytesRead <= 0) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive ended before its manifest record was complete.')
    offset += result.bytesRead
  }
  return buffer
}
function entryHeader(entry: ManifestEntry): Buffer {
  const pathBytes = Buffer.from(entry.path, 'utf8')
  const header = Buffer.alloc(ENTRY_HEADER_BYTES)
  header[0] = entry.kind === 'file' ? 1 : 2
  header.writeUInt32BE(pathBytes.byteLength, 1)
  header.writeUInt32BE(entry.mode, 5)
  header.writeBigInt64BE(BigInt(entry.modifiedAtMs), 9)
  header.writeBigUInt64BE(BigInt(entry.sizeBytes), 17)
  return Buffer.concat([header, pathBytes])
}

const unsafeRestoreOmissions=(m:BackupManifest,softwareScope=false)=>m.excludedPathsTruncated || m.excludedCount!==m.excluded.length || m.excluded.some(e=>!(e.reason==='private-system-data' && (e.path==='.mmsmanager/world-trash'||softwareScope&&e.path==='.mmsmanager/software-rollback')))
export class ServerBackupService {
  private readonly backupRoot: string
  private readonly now: () => number
  private readonly hooks: ServiceHooks
  private snapshotQueue: Promise<void> = Promise.resolve()
  private readonly readers = new Map<string, number>()
  private readonly deleting = new Set<string>()

  constructor(
    private readonly db: AppDatabase,
    private readonly servers: ServerRegistry,
    private readonly processes: ServerProcessManager,
    now: () => number = Date.now,
    hooks: ServiceHooks = {},
  ) {
    this.backupRoot = join(servers.dataDirectory, 'server-backups')
    this.now = now
    this.hooks = hooks
  }

  async prepare(): Promise<void> {
    const managedRoot = resolve(this.servers.managedRoot)
    if (this.backupRoot === managedRoot || inside(managedRoot, this.backupRoot) || inside(this.backupRoot, managedRoot)) {
      throw new ServerBackupError('BACKUP_DIRECTORY_UNSAFE', 'Private backup storage must be separate from the managed server root.')
    }
    await mkdir(this.backupRoot, { recursive: true, mode: 0o700 })
    const stat = await lstat(this.backupRoot)
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(this.backupRoot) !== resolve(this.backupRoot)) {
      throw new ServerBackupError('BACKUP_DIRECTORY_UNSAFE', 'The private backup root must be a real directory outside the live server tree.')
    }
    await chmod(this.backupRoot, 0o700)
    for (const intent of this.db.select().from(backupDeletions).all()) {
      try { await this.finishDeletion(intent.backupId, intent.serverId, intent.actorUserId) }
      catch { /* The durable intent remains visible and can be retried by an administrator. */ }
    }
    await this.recoverBackupStages()
    await this.recoverInterruptedRestores()
  }

  async list(serverId: string) {
    const server = this.serverRow(serverId)
    this.requireManaged(server)
    const rows = this.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId))
      .orderBy(desc(localServerBackups.createdAt)).limit(501).all()
    const [settings, storage] = await Promise.all([this.getSettings(), this.storageMetrics()])
    const runtimeStatus = this.runtimeStatus(serverId)
    const pending = new Set(this.db.select({ id: backupDeletions.backupId }).from(backupDeletions)
      .where(eq(backupDeletions.serverId, serverId)).all().map((row) => row.id))
    return {
      serverId,
      items: rows.slice(0, 500).map((row) => this.publicBackup(row, pending.has(row.id))),
      truncated: rows.length > 500,
      storageUsedBytes: storage.usedBytes,
      storageLimitBytes: settings.storageQuotaBytes,
      storageAvailableBytes: storage.availableBytes,
      quotaWarning: settings.storageQuotaBytes !== null && storage.usedBytes >= settings.storageQuotaBytes * 0.8,
      runtimeStatus,
      userExclusionsActive: this.getPolicy(serverId).exclusions.length > 0,
    }
  }

  async inventory(limit = 500, offset = 0, archived?: boolean) {
    const servers = this.db.select().from(localServers).all()
    const pending = new Set(this.db.select({ id: backupDeletions.backupId }).from(backupDeletions).all().map((row) => row.id))
    const scope = archived === undefined ? undefined : archived
      ? sql`${localServerBackups.serverId} IN (SELECT id FROM local_servers WHERE removed_at IS NOT NULL)`
      : sql`${localServerBackups.serverId} IN (SELECT id FROM local_servers WHERE removed_at IS NULL)`
    const rows = this.db.select().from(localServerBackups).where(scope).orderBy(desc(localServerBackups.createdAt), desc(localServerBackups.id)).limit(limit).offset(offset).all()
    return rows.flatMap((row) => {
      const server = servers.find((item) => item.id === row.serverId)
      return server ? [{ serverId: server.id, serverName: server.name, archived: server.removedAt !== null, backup: this.publicBackup(row, pending.has(row.id)) }] : []
    })
  }

  private acquireReader(id: string) {
    if (this.deleting.has(id) || this.db.select().from(backupDeletions).where(eq(backupDeletions.backupId, id)).get()) {
      throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'This backup has a pending deletion.')
    }
    this.readers.set(id, (this.readers.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = (this.readers.get(id) ?? 1) - 1
      if (count) this.readers.set(id, count)
      else this.readers.delete(id)
    }
  }

  async deleteBackup(serverId: string, backupId: string, actorUserId: string, confirmation: string) {
    validateBackupDeletion(serverId, backupId, confirmation)
    const server = this.serverRow(serverId)
    const existing = this.db.select().from(localServerBackups).where(and(eq(localServerBackups.id, backupId), eq(localServerBackups.serverId, serverId))).get()
    if (!existing) {
      const receipts = this.db.select({ detail: localServerEvents.detail }).from(localServerEvents)
        .where(and(eq(localServerEvents.serverId, serverId), eq(localServerEvents.action, 'server-backup-delete'))).all()
      if (receipts.some((receipt) => {
        try { return (JSON.parse(receipt.detail ?? '{}') as { backupId?: string }).backupId === backupId } catch { return false }
      })) return { backupId, deleted: true as const }
      throw new ServerBackupError('BACKUP_NOT_FOUND', 'The selected backup was not found for this server.')
    }
    if (this.deleting.has(backupId) || this.readers.has(backupId)) throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'This backup is currently in use.')
    this.deleting.add(backupId)
    try {
      const perform = async () => {
        if (this.readers.has(backupId)) throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'This backup is currently in use.')
        const reference = this.db.select().from(localServerBackupRestores)
          .where(sql`${localServerBackupRestores.backupId} = ${backupId} OR ${localServerBackupRestores.safetyBackupId} = ${backupId}`).get()
        const worldReference = this.db.select({ id: localServerWorldOperations.id }).from(localServerWorldOperations)
          .where(eq(localServerWorldOperations.safetyBackupId, backupId)).get()
        if (reference || worldReference || this.db.select({ id: worldTrash.id }).from(worldTrash).where(eq(worldTrash.safetyBackupId, backupId)).get()) throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'This backup is retained by a recovery record and cannot be deleted safely.')
        this.requireNoSoftwareReference(serverId, backupId)
        const at = new Date(this.now()).toISOString()
        this.db.insert(backupDeletions).values({ backupId, serverId, actorUserId, createdAt: at }).onConflictDoNothing().run()
        try { await this.hooks.deletionStep?.('intent'); await this.finishDeletion(backupId, serverId, actorUserId) }
        catch (error) {
          if (error instanceof ServerBackupError) throw error
          throw new ServerBackupError('BACKUP_DELETE_RECOVERY_REQUIRED', 'Deletion is pending recovery. Retry after checking private backup storage.')
        }
        return { backupId, deleted: true as const }
      }
      // A stopped-server operation also excludes restore and software replacement.
      return server.removedAt ? await perform() : await this.processes.withStoppedServerOperation(serverId, perform)
    } finally { this.deleting.delete(backupId) }
  }

  private requireNoSoftwareReference(serverId: string, backupId: string) {
    const event = this.db.select().from(localServerEvents)
      .where(and(eq(localServerEvents.serverId, serverId),
        sql`${localServerEvents.action} IN ('server-software-replaced', 'server-software-recovery-required', 'server-software-rolled-back')`))
      .orderBy(desc(localServerEvents.id)).limit(1).get()
    if (!event || event.action === 'server-software-rolled-back') return
    let detail: unknown
    try { detail = JSON.parse(event.detail ?? '{}') } catch {
      throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'The software rollback record needs review before deleting backups.')
    }
    if (typeof detail !== 'object' || detail === null || !('backupId' in detail) || detail.backupId === backupId) {
      throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'This backup is retained by a software rollback record.')
    }
  }

  async createSafety(serverId: string, actorUserId: string) {
    return this.processes.withStoppedServerOperation(serverId, async () => {
      const server = await this.safeServerDirectory(serverId)
      return this.createSnapshot(server, actorUserId, 'pre-restore', 'system')
    })
  }

  /** The caller must hold the stopped-server operation lock through verification and mutation. */
  async createWorldSafetyLocked(serverId: string, actorUserId: string, signal?: AbortSignal): Promise<string> {
    const server = await this.safeServerDirectory(serverId)
    const snapshot = await this.createSnapshot(server, actorUserId, 'pre-restore', 'system', { signal })
    return snapshot.id
  }

  async verifyRecoveryArchiveLocked(server:string,id:string){
    const row=this.backupRow(server,id)
    await this.verifyBackup(row,null)
  }
  async verifiedServerRemovalManifest(server:string,id:string){
    const row=this.backupRow(server,id)
    if(row.kind!=='pre-restore'||row.origin!=='system')throw new ServerBackupError('SAFETY_BACKUP_REQUIRED','A complete system safety snapshot is required.')
    const {manifest}=await this.verifyBackup(row,null)
    if(!manifest.userExclusions||manifest.userExclusions.length||manifest.excludedPathsTruncated||manifest.excludedCount!==manifest.excluded.length||manifest.excluded.some(e=>!(e.path==='.mmsmanager'||e.path.startsWith('.mmsmanager/'))))
      throw new ServerBackupError('SAFETY_BACKUP_INCOMPLETE','The snapshot omitted data outside the retained panel journal directory.')
    return manifest
  }

  async requireCoreDisjoint(serverId:string,backupId:string,jarName:string|null){
    const row=this.backupRow(serverId,backupId), {manifest}=await this.verifyBackup(row,null)
    const paths=new Set(['libraries','versions','server.jar','start.sh',...(jarName?[jarName]:[])].map(v=>v.toLowerCase()))
    const reserved=(p:string)=>paths.has(p.split('/')[0]!.toLowerCase())
    if((await this.worldCandidates(await this.safeServerDirectory(serverId))).some(reserved)||manifest.worldPaths.some(reserved)||manifest.entries.some(e=>reserved(e.path)&&/(?:^|\/)level\.dat(?:_old)?$/i.test(e.path)))
      throw new ServerBackupError('SOFTWARE_WORLD_OVERLAP','A registered or detected world overlaps a server core path.')
  }
  async verifyWorldSafetyLocked(serverId: string, backupId: string, worldPath: string): Promise<BackupManifest> {
    const row = this.backupRow(serverId, backupId)
    if (row.kind !== 'pre-restore' || row.origin !== 'system') throw new ServerBackupError('WORLD_SAFETY_INVALID', 'A system safety snapshot is required.')
    const { manifest } = await this.verifyBackup(row, null)
    const privateInternal = (entry: ExcludedEntry) => entry.reason === 'private-system-data' && entry.path.startsWith('.mmsmanager/')
    if (!Array.isArray(manifest.userExclusions) || manifest.userExclusions.length || manifest.excludedPathsTruncated
      || manifest.excludedCount !== manifest.excluded.length || manifest.excluded.some((entry) => !privateInternal(entry))
      || !manifest.worldPaths.includes(worldPath)) {
      throw new ServerBackupError('WORLD_SAFETY_INCOMPLETE', 'The safety snapshot must include the complete world and all server data except private panel storage, without user exclusions.')
    }
    return manifest
  }

  async policyPreview(serverId: string) {
    return this.processes.withStoppedServerOperation(serverId, async () => {
      const server = await this.safeServerDirectory(serverId)
      const settings = await this.getSettings()
      const policy = this.getPolicy(serverId)
      const scan = await this.scan(server, undefined, this.deadline(settings), settings, policy.exclusions)
      await this.assertDirectoriesUnchanged(server, scan.directories)
      return { entryCount: scan.entries.length, totalBytes: scan.totalBytes, excludedCount: scan.excludedCount,
        excluded: scan.excluded, truncated: scan.excludedCount > scan.excluded.length, rules: policy.exclusions,
        sample: scan.entries.slice(0, 100).map(({ path, kind, sizeBytes }) => ({ path, kind, sizeBytes })) }
    })
  }

  private async finishDeletion(backupId: string, serverId: string, actorUserId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(serverId)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(backupId)) throw new ServerBackupError('BACKUP_UNSAFE', 'Invalid deletion intent.')
    const row = this.backupRow(serverId, backupId)
    if (row.directoryName !== backupId) throw new ServerBackupError('BACKUP_UNSAFE', 'Invalid private backup directory.')
    const reference = this.db.select().from(localServerBackupRestores)
      .where(sql`${localServerBackupRestores.backupId} = ${backupId} OR ${localServerBackupRestores.safetyBackupId} = ${backupId}`).get()
    const worldReference = this.db.select({ id: localServerWorldOperations.id }).from(localServerWorldOperations)
      .where(eq(localServerWorldOperations.safetyBackupId, backupId)).get()
    if (reference || worldReference || this.db.select({ id: worldTrash.id }).from(worldTrash).where(eq(worldTrash.safetyBackupId, backupId)).get()) throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'A recovery record still references this backup.')
    this.requireNoSoftwareReference(serverId, backupId)
    const root = resolve(this.backupRoot)
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(root) !== root) throw new ServerBackupError('BACKUP_UNSAFE', 'Private backup root is unsafe.')
    const parent = join(root, serverId)
    const parentStat = await lstat(parent).catch((error) => isNodeError(error) && error.code === 'ENOENT' ? null : Promise.reject(error))
    if (!parentStat) throw new ServerBackupError('BACKUP_DELETE_RECOVERY_REQUIRED', 'The private backup parent is missing. Check the backup volume before retrying.')
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || parentStat.dev !== rootStat.dev
      || (parentStat.mode & 0o077) !== 0 || await realpath(parent) !== parent) throw new ServerBackupError('BACKUP_UNSAFE', 'Private backup parent is unsafe.')
    const original = join(parent, backupId)
    const quarantine = join(parent, `.${backupId}.deleting`)
    for (const server of this.db.select({ directory: localServers.directory }).from(localServers).all()) {
      const directory = resolve(server.directory)
      if ([original, quarantine].some((path) => directory === path || inside(directory, path) || inside(path, directory))) {
        throw new ServerBackupError('BACKUP_UNSAFE', 'Private backup storage overlaps a registered server directory.')
      }
    }
    const inspect = async (path: string) => {
      const stat = await lstat(path).catch((error) => isNodeError(error) && error.code === 'ENOENT' ? null : Promise.reject(error))
      if (!stat) return false
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== rootStat.dev || await realpath(path) !== path) throw new ServerBackupError('BACKUP_UNSAFE', 'Private backup directory is unsafe.')
      const dir = await opendir(path)
      for await (const entry of dir) {
        if (!['snapshot.mmsbackup', 'manifest.json'].includes(entry.name)) throw new ServerBackupError('BACKUP_UNSAFE', 'Unexpected file in private backup directory.')
        const file = await lstat(join(path, entry.name))
        if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.dev !== rootStat.dev) throw new ServerBackupError('BACKUP_UNSAFE', 'Unsafe file in private backup directory.')
      }
      return true
    }
    const hasOriginal = await inspect(original)
    const hasQuarantine = await inspect(quarantine)
    if (hasOriginal && hasQuarantine) throw new ServerBackupError('BACKUP_DELETE_CONFLICT', 'Both backup and quarantine directories exist. Local review is required.')
    if (hasOriginal) { await rename(original, quarantine); await this.syncDirectory(parent); await this.hooks.deletionStep?.('quarantine') }
    if (hasOriginal || hasQuarantine) {
      await inspect(quarantine)
      for (const name of ['snapshot.mmsbackup', 'manifest.json']) {
        await rm(join(quarantine, name), { force: true })
      }
      await rmdir(quarantine)
      await this.syncDirectory(parent)
    }
    await this.hooks.deletionStep?.('purged')
    this.db.transaction((tx) => {
      tx.delete(localServerBackups).where(and(eq(localServerBackups.id, backupId), eq(localServerBackups.serverId, serverId))).run()
      const actorExists = tx.select({ id: users.id }).from(users).where(eq(users.id, actorUserId)).get()
      tx.insert(localServerEvents).values({ serverId, actorUserId: actorExists?.id ?? null, action: 'server-backup-delete', outcome: 'success',
        occurredAt: new Date(this.now()).toISOString(), detail: JSON.stringify({ backupId, requestedBy: actorUserId, filesAbsentAtFinalization: !hasOriginal && !hasQuarantine }) }).run()
      tx.delete(backupDeletions).where(eq(backupDeletions.backupId, backupId)).run()
    })
  }

  getPolicy(serverId: string) {
    this.requireManaged(this.serverRow(serverId))
    const row = this.db.select().from(serverBackupPolicies).where(eq(serverBackupPolicies.serverId, serverId)).get()
    let exclusions: unknown = []
    try { exclusions = JSON.parse(row?.exclusionsJson ?? '[]') } catch { throw new ServerBackupError('BACKUP_POLICY_INVALID', 'The saved backup policy is invalid.') }
    if (!validBackupRules(exclusions)) throw new ServerBackupError('BACKUP_POLICY_INVALID', 'The saved backup policy is invalid.')
    return { skipUnchanged: row?.skipUnchanged ?? true, exclusions: [...exclusions].sort() }
  }

  async updatePolicy(serverId: string, actorUserId: string, input: { skipUnchanged: boolean; exclusions: string[] }) {
    this.requireManaged(this.serverRow(serverId))
    if (!validBackupRules(input.exclusions)) throw new ServerBackupError('BACKUP_POLICY_INVALID', 'Use unique, relative paths without traversal, wildcards or overlapping rules.')
    const server = await this.safeServerDirectory(serverId)
    for (const rule of input.exclusions) {
      let current = server.directory
      for (const part of rule.split('/')) {
        current = join(current, part)
        const stat = await lstat(current).catch((error) => isNodeError(error) && error.code === 'ENOENT' ? null : Promise.reject(error))
        if (!stat) break
        if (stat.isSymbolicLink() || stat.dev !== server.rootDevice || await realpath(current) !== current) {
          throw new ServerBackupError('BACKUP_POLICY_INVALID', 'Excluded paths must stay inside the managed server without links or mounts.')
        }
      }
    }
    const exclusionsJson = JSON.stringify([...input.exclusions].sort())
    this.db.transaction((tx) => {
      tx.insert(serverBackupPolicies).values({ serverId, skipUnchanged: input.skipUnchanged, exclusionsJson })
        .onConflictDoUpdate({ target: serverBackupPolicies.serverId, set: { skipUnchanged: input.skipUnchanged, exclusionsJson } }).run()
      tx.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-backup-policy-updated', outcome: 'success',
        occurredAt: new Date(this.now()).toISOString(), detail: JSON.stringify(input) }).run()
    })
    return this.getPolicy(serverId)
  }

  async settingsOverview() {
    const [settings, storage] = await Promise.all([this.getSettings(), this.storageMetrics()])
    return { ...settings, storageUsedBytes: storage.usedBytes, storageAvailableBytes: storage.availableBytes }
  }

  async updateSettings(input: BackupSettings) {
    const settings = backupSettingsSchema.parse(input)
    const updatedAt = new Date(this.now()).toISOString()
    this.db.insert(backupSettingsTable).values({ id: 1, ...settings, updatedAt })
      .onConflictDoUpdate({ target: backupSettingsTable.id, set: { ...settings, updatedAt } }).run()
    return this.settingsOverview()
  }

  async create(serverId: string, actorUserId: string | null, options: { signal?: AbortSignal; onArchiveProgress?: (bytes: number) => void; origin?: 'manual' | 'scheduled' } = {}) {
    return this.processes.withStoppedServerOperation(serverId, async () => {
      const server = await this.safeServerDirectory(serverId)
      return this.createSnapshot(server, actorUserId, 'manual', options.origin ?? 'manual', options)
    })
  }

  async preview(serverId: string, backupId: string, requireComplete=false,softwareScope=false) {
    const server = this.serverRow(serverId)
    this.requireManaged(server)
    const row = this.backupRow(serverId, backupId)
    const base = {
      backup: this.publicBackup(row),
      integrityValid: false,
      serverStopped: this.runtimeStatus(serverId) === 'stopped',
      canRestore: false,
      confirmationText: `RESTORE ${server.name}`,
      issue: null as string | null,
      entries: [] as { path: string; kind: 'file' | 'directory'; sizeBytes: number; sha256: string | null }[],
      entriesTruncated: false,
      excludedPaths: [] as ExcludedEntry[],
      excludedPathsTruncated: false,
    }
    try {
      const { manifest } = await this.verifyBackup(row, null)
      const status = this.runtimeStatus(serverId)
      const omitted=requireComplete && unsafeRestoreOmissions(manifest,softwareScope)
      return {
        ...base,
        integrityValid: true,
        serverStopped: status === 'stopped',
        canRestore: !omitted && status === 'stopped' && !this.hasUnresolvedRestore(serverId) && !manifest.userExclusions?.length,
        issue: omitted ? 'The snapshot omitted linked, private or unsafe data. Full restore is blocked.' : manifest.userExclusions?.length ? 'Full restore is blocked because this snapshot excludes user data.' : status === 'stopped' ? null : `Restore is available only while stopped. Current state: ${status}.`,
        entries: manifest.entries.slice(0, 100).map(({ path, kind, sizeBytes, sha256 }) => ({ path, kind, sizeBytes, sha256 })),
        entriesTruncated: manifest.entries.length > 100,
        excludedPaths: manifest.excluded.slice(0, 50),
        excludedPathsTruncated: manifest.excludedPathsTruncated || manifest.excluded.length > 50,
      }
    } catch (error) {
      const issue = error instanceof ServerBackupError && error.code.includes('CHECKSUM')
        ? 'The archive or manifest checksum does not match the completed backup ledger.'
        : 'The archive is missing, unsafe, or does not match its manifest. It cannot be restored.'
      return { ...base, issue }
    }
  }

  async openDownload(serverId: string, backupId: string) {
    this.requireManaged(this.serverRow(serverId))
    const row = this.backupRow(serverId, backupId)
    const release = this.acquireReader(row.id)
    try {
    const verified = await this.verifyBackup(row, null)
    const { archiveHandle, archiveStat } = await this.openVerifiedArchive(row)
    if (archiveStat.dev !== verified.archiveIdentity.dev || archiveStat.ino !== verified.archiveIdentity.ino || archiveStat.size !== verified.archiveIdentity.size
      || archiveStat.mtimeMs !== verified.archiveIdentity.mtimeMs || archiveStat.ctimeMs !== verified.archiveIdentity.ctimeMs) {
      await archiveHandle.close()
      throw new ServerBackupError('BACKUP_CHECKSUM_FAILED', 'The archive changed after verification and cannot be downloaded.')
    }
    return { backup: this.publicBackup(row), handle: archiveHandle, sizeBytes: archiveStat.size, release }
    } catch (error) { release(); throw error }
  }

  async hasWorldSnapshot(serverId: string, worldPath: string): Promise<boolean> {
    this.requireManaged(this.serverRow(serverId))
    if (!backupPath(worldPath)) return false
    const rows = this.db.select().from(localServerBackups)
      .where(eq(localServerBackups.serverId, serverId)).orderBy(desc(localServerBackups.createdAt)).limit(500).all()
    for (const row of rows) {
      if (Buffer.byteLength(row.worldPathsJson, 'utf8') > 512 * 1024) continue
      let paths: unknown
      try { paths = JSON.parse(row.worldPathsJson) } catch { continue }
      if (Array.isArray(paths) && paths.includes(worldPath) && await this.privateBackupFilesAvailable(row)) return true
    }
    return false
  }

  private async privateBackupFilesAvailable(row: BackupRow): Promise<boolean> {
    if (row.directoryName !== row.id || !/^[0-9a-f-]{36}$/.test(row.id) || !/^[0-9a-f-]{36}$/.test(row.serverId)) return false
    const backupRootStat = await lstat(this.backupRoot).catch(() => null)
    if (!backupRootStat?.isDirectory() || backupRootStat.isSymbolicLink() || await realpath(this.backupRoot).catch(() => '') !== resolve(this.backupRoot)) return false
    const parent = join(this.backupRoot, row.serverId)
    const directory = join(parent, row.directoryName)
    const parentStat = await lstat(parent).catch(() => null)
    const directoryStat = await lstat(directory).catch(() => null)
    if (!parentStat?.isDirectory() || parentStat.isSymbolicLink() || parentStat.dev !== backupRootStat.dev || (parentStat.mode & 0o077) !== 0 || await realpath(parent).catch(() => '') !== parent
      || !directoryStat?.isDirectory() || directoryStat.isSymbolicLink() || directoryStat.dev !== parentStat.dev || (directoryStat.mode & 0o077) !== 0 || await realpath(directory).catch(() => '') !== directory) return false
    const manifest = await lstat(join(directory, 'manifest.json')).catch(() => null)
    const archive = await lstat(join(directory, 'snapshot.mmsbackup')).catch(() => null)
    return Boolean(manifest?.isFile() && !manifest.isSymbolicLink() && manifest.nlink === 1 && (manifest.mode & 0o077) === 0 && manifest.size === row.manifestSizeBytes
      && archive?.isFile() && !archive.isSymbolicLink() && archive.nlink === 1 && (archive.mode & 0o077) === 0 && archive.size === row.archiveSizeBytes)
  }

  async restore(serverId: string, actorUserId: string, backupId: string, confirmation: string, onProgress?: (bytes:number)=>void, requireComplete = false) {
    return this.processes.withStoppedServerOperation(serverId, async () => {
      if (this.db.select({id:worldTrash.id}).from(worldTrash).where(and(eq(worldTrash.serverId,serverId),eq(worldTrash.phase,'available'))).get()) {
        throw new ServerBackupError('SERVER_WORLD_TRASH_NOT_EMPTY', 'Restore or permanently delete the worlds in trash before replacing the server directory.')
      }
      const settings = await this.getSettings()
      const operationDeadline = this.deadline(settings)
      const server = await this.safeServerDirectory(serverId)
      if (confirmation !== `RESTORE ${server.row.name}`) {
        throw new ServerBackupError('RESTORE_CONFIRMATION_FAILED', `Type RESTORE ${server.row.name} exactly to confirm replacement.`)
      }
      const selected = this.backupRow(serverId, backupId)
      const { manifest } = await this.verifyBackup(selected, null, operationDeadline)
      if (manifest.userExclusions?.length) throw new ServerBackupError('RESTORE_EXCLUSIONS_CONFLICT', 'Full restore is blocked because this snapshot excludes user data.')
      const safety = await this.createSnapshot(server, actorUserId, 'pre-restore', 'system', { settings, deadline: operationDeadline })
      const safetyManifest = (await this.verifyBackup(this.backupRow(serverId,safety.id),null,operationDeadline)).manifest
      if (requireComplete && (unsafeRestoreOmissions(safetyManifest) || unsafeRestoreOmissions(manifest))) {
        throw new ServerBackupError('RESTORE_SAFETY_INCOMPLETE','Remote restore requires complete game data; an excluded, linked or unsafe entry needs operator review.')
      }
      const restoreId = randomUUID()
      const stageName = `.mmsmanager-restore-${restoreId}.stage`
      const rollbackName = `.mmsmanager-restore-${restoreId}.rollback`
      const stagePath = join(this.servers.managedRoot, stageName)
      const rollbackPath = join(this.servers.managedRoot, rollbackName)
      const startedAt = new Date(this.now()).toISOString()
      const row: RestoreRow = {
        rootIdentity: server.rootDevice+':'+server.rootInode, originalIdentity: server.rootDevice+':'+server.serverInode, stagedIdentity: null,
        id: restoreId, serverId, backupId, safetyBackupId: safety.id, actorUserId, startedAt, completedAt: null,
        status: 'prepared', stagingName: stageName, rollbackName, errorCode: null,
      }
      this.db.insert(localServerBackupRestores).values(row).run()
      const move = (from:string,to:string,identity:string) => this.moveRestoreDirectory(server.root,row.rootIdentity!,from,to,identity)
      try {
        const extracted = await this.verifyBackup(selected, stagePath, operationDeadline, onProgress, async identity=>{
          this.db.update(localServerBackupRestores).set({stagedIdentity:identity}).where(eq(localServerBackupRestores.id,row.id)).run()
          row.stagedIdentity=identity
          await this.hooks.restorePhase?.('staging')
        })
        if (extracted.manifest.archiveSha256 !== manifest.archiveSha256) throw new ServerBackupError('BACKUP_CHECKSUM_FAILED', 'The selected archive changed before restore.')
        await this.assertSameServerDirectory(server)
        await this.ensureSiblingPathAvailable(rollbackPath)
        const stagedRoot = await lstat(stagePath)
        if (!stagedRoot.isDirectory() || stagedRoot.isSymbolicLink() || await realpath(stagePath) !== stagePath) throw new ServerBackupError('RESTORE_STAGE_UNSAFE', 'The restored server staging directory changed before installation.')
        if (!row.stagedIdentity || row.stagedIdentity !== stagedRoot.dev+':'+stagedRoot.ino) throw new ServerBackupError('RESTORE_STAGE_UNSAFE','Staging identity changed.')
        await this.verifyRestoreTree(server.root,row,stageName,row.stagedIdentity,manifest)
        await move(basename(server.directory),rollbackName,row.originalIdentity!)
        await this.hooks.restorePhase?.('parked')
        await this.hooks.beforeInstall?.()
        await move(stageName,basename(server.directory),row.stagedIdentity)
        await this.hooks.restorePhase?.('installed')
        await this.verifyRestoreTree(server.root,row,basename(server.directory),row.stagedIdentity,manifest)
        const completedAt = new Date(this.now()).toISOString()
        this.db.transaction((tx) => {
          tx.update(localServerRuntime).set({ restartRequired: false, updatedAt: completedAt }).where(eq(localServerRuntime.serverId, serverId)).run()
          tx.update(localServerBackupRestores).set({ status: 'completed', completedAt, errorCode: null }).where(eq(localServerBackupRestores.id, restoreId)).run()
          tx.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-backup-restore', outcome: 'success', occurredAt: completedAt, detail: JSON.stringify({ backupId, safetyBackupId: safety.id, restoreId, fileCount: manifest.fileCount, totalFileBytes: manifest.totalFileBytes }) }).run()
        })
        // Once the transaction commits an interruption must never return the previous game to service.
        let rollbackCleanupPending = false
        try {
          await this.hooks.restorePhase?.('committed')
          await this.finishCommittedRestore(row,safetyManifest)
        } catch { rollbackCleanupPending = true }
        return {
          ok: true as const, restoreId, backupId, safetyBackupId: safety.id, restoredFileCount: manifest.fileCount,
          restoredDirectoryCount: manifest.entryCount - manifest.fileCount, restoredBytes: manifest.totalFileBytes,
          completedAt, rollbackCleanupPending,
        }
      } catch (error) {
        let rollbackFailed = false
        const failureAt = new Date(this.now()).toISOString()
        try {
          await this.reconcileRestore(row)
          this.db.update(localServerBackupRestores).set({status:'rolled-back',completedAt:failureAt,errorCode:'RESTORE_FAILED'}).where(eq(localServerBackupRestores.id,row.id)).run()
        } catch {
          rollbackFailed=true
          this.db.update(localServerBackupRestores).set({status:'recovery-required',errorCode:'RESTORE_ROLLBACK_FAILED'}).where(eq(localServerBackupRestores.id,row.id)).run()
        }
        this.recordEvent(serverId, actorUserId, 'server-backup-restore', 'failure', { backupId, safetyBackupId: safety.id, restoreId, code: error instanceof ServerBackupError ? error.code : 'RESTORE_FAILED' }, failureAt)
        if (rollbackFailed) throw new ServerBackupError('RESTORE_ROLLBACK_FAILED', 'Restore failed and the original directory could not be put back. Server start is blocked until recovery is reviewed.')
        if (error instanceof ServerBackupError) throw error
        throw new ServerBackupError('RESTORE_FAILED', 'The snapshot could not be installed. The original server directory was restored.')
      }
    })
  }

  private async createSnapshot(server: { row: ServerRow; directory: string; root: string; rootDevice: number; rootInode: number; serverInode: number }, actorUserId: string | null, kind: BackupKind, origin: BackupOrigin, options: { signal?: AbortSignal; onArchiveProgress?: (bytes: number) => void; settings?: BackupSettings; deadline?: number } = {}) {
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => { release = resolveGate })
    const previous = this.snapshotQueue
    this.snapshotQueue = previous.then(() => gate, () => gate)
    await previous.catch(() => undefined)
    try { return await this.writeSnapshot(server, actorUserId, kind, origin, options) }
    finally { release() }
  }

  private async writeSnapshot(server: { row: ServerRow; directory: string; root: string; rootDevice: number; rootInode: number; serverInode: number }, actorUserId: string | null, kind: BackupKind, origin: BackupOrigin, options: { signal?: AbortSignal; onArchiveProgress?: (bytes: number) => void; settings?: BackupSettings; deadline?: number } = {}) {
    const settings = options.settings ?? await this.getSettings()
    const operationDeadline = options.deadline ?? this.deadline(settings)
    const manifestLimitBytes = Math.min(MAX_SUPPORTED_MANIFEST_BYTES, this.hooks.manifestLimitBytes ?? MAX_SUPPORTED_MANIFEST_BYTES)
    await this.assertSameServerDirectory(server)
    const policy = origin === 'system' ? { skipUnchanged: false, exclusions: [] as string[] } : this.getPolicy(server.row.id)
    const scan = await this.scan(server, options.signal, operationDeadline, settings, policy.exclusions)
    if (origin === 'scheduled' && policy.skipUnchanged) {
      const match = await this.findUnchanged(server, scan, policy.exclusions, options.signal, operationDeadline)
      if (match) throw new BackupUnchanged(match)
    }
    const worldCandidates = await this.worldCandidates(server)
    const exclusionsAreMapped = scan.excludedCount === scan.excluded.length && !scan.excluded.some((entry) => entry.reason === 'unsafe-path')
    const worldPaths = [...worldCandidates].filter((path) => scan.directories.has(path) && exclusionsAreMapped
      && !scan.excluded.some((entry) => entry.path === path || entry.path.startsWith(`${path}/`))).sort()
    const estimate = ARCHIVE_MAGIC.byteLength + ENTRY_HEADER_BYTES + 12 + ARCHIVE_END.byteLength
      + scan.entries.reduce((total, entry) => total + ENTRY_HEADER_BYTES + Buffer.byteLength(entry.path, 'utf8') + entry.sizeBytes + (entry.kind === 'file' ? 32 : 0), 0)
    if (!Number.isSafeInteger(estimate) || estimate > settings.maxArchiveBytes) throw new ServerBackupError('BACKUP_ARCHIVE_LIMIT', 'This server snapshot exceeds the configured maximum archive size.')
    const id = randomUUID()
    const createdAt = new Date(this.now()).toISOString()
    const fileCountEstimate = scan.entries.filter((entry) => entry.kind === 'file').length
    const manifestBase = JSON.stringify({
      version: 1, backupId: id, serverId: server.row.id, kind, createdAt, archiveSizeBytes: estimate, archiveSha256: '0'.repeat(64),
      entryCount: scan.entries.length, fileCount: fileCountEstimate, totalFileBytes: scan.totalBytes, excludedCount: scan.excludedCount,
      excluded: scan.excluded, excludedPathsTruncated: scan.excludedCount > scan.excluded.length, worldPaths, userExclusions: policy.exclusions, entries: [],
    })
    let manifestSizeEstimate = Buffer.byteLength(manifestBase, 'utf8')
    for (const [index, entry] of scan.entries.entries()) {
      const metadata: ManifestEntry = { path: entry.path, kind: entry.kind, sizeBytes: entry.sizeBytes, mode: safeMode(entry.mode), modifiedAtMs: Math.trunc(entry.modifiedAtMs), sha256: entry.kind === 'file' ? '0'.repeat(64) : null }
      manifestSizeEstimate += Buffer.byteLength(JSON.stringify(metadata), 'utf8') + (index === 0 ? 0 : 1)
    }
    if (!Number.isSafeInteger(manifestSizeEstimate) || manifestSizeEstimate > manifestLimitBytes) throw new ServerBackupError('BACKUP_MANIFEST_LIMIT', 'The backup manifest exceeds the supported safe metadata size.')
    const operationSizeEstimate = estimate + manifestSizeEstimate
    const usedBytes = this.db.select({ value: sql<number>`coalesce(sum(${localServerBackups.archiveSizeBytes} + ${localServerBackups.manifestSizeBytes}), 0)` }).from(localServerBackups).get()?.value ?? 0
    if (settings.storageQuotaBytes !== null && usedBytes + operationSizeEstimate > settings.storageQuotaBytes) throw new ServerBackupError('BACKUP_QUOTA_EXCEEDED', 'The configured private backup storage quota would be exceeded. Existing snapshots were not removed.')
    let availableBytes: number
    try {
      const free = this.hooks.availableBytes ? null : await statfs(this.backupRoot)
      availableBytes = this.hooks.availableBytes ? await this.hooks.availableBytes(this.backupRoot) : Number(free!.bavail) * Number(free!.bsize)
    } catch {
      throw new ServerBackupError('BACKUP_SPACE_UNAVAILABLE', 'Free space could not be verified, so the backup was not started.')
    }
    if (!Number.isFinite(availableBytes) || availableBytes < 0) throw new ServerBackupError('BACKUP_SPACE_UNAVAILABLE', 'Free space could not be verified, so the backup was not started.')
    if (Number.isFinite(availableBytes) && availableBytes < operationSizeEstimate + 32 * 1024 * 1024) throw new ServerBackupError('BACKUP_DISK_SPACE', 'There is not enough free space for this snapshot plus a safety margin.')
    const parent = join(this.backupRoot, server.row.id)
    await this.ensurePrivateDirectory(parent, this.backupRoot)
    const stageDirectoryName = `.${id}.staging`
    const stageDirectory = join(parent, stageDirectoryName)
    const finalDirectory = join(parent, id)
    await mkdir(stageDirectory, { mode: 0o700 })
    let archiveHandle: FileHandle | null = null
    try {
      archiveHandle = await open(join(stageDirectory, 'snapshot.mmsbackup'), 'wx', 0o600)
      const archiveHash = createHash('sha256')
      let writtenBytes = 0
      const append = async (bytes: Buffer) => {
        if (options.signal?.aborted) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup was interrupted before atomic completion.')
        if (this.timeNow() > operationDeadline) throw new ServerBackupError('BACKUP_TIMEOUT', 'The backup exceeded the configured operation time limit.')
        if (writtenBytes + bytes.byteLength > settings.maxArchiveBytes) throw new ServerBackupError('BACKUP_ARCHIVE_LIMIT', 'The archive exceeded the configured maximum size while streaming.')
        await writeAll(archiveHandle!, bytes)
        archiveHash.update(bytes)
        writtenBytes += bytes.byteLength
        options.onArchiveProgress?.(writtenBytes)
      }
      await append(ARCHIVE_MAGIC)
      const manifestEntries: ManifestEntry[] = []
      let totalFileBytes = 0
      let fileCount = 0
      for (const entry of scan.entries) {
        if (options.signal?.aborted) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup was interrupted before atomic completion.')
        const metadata: ManifestEntry = { path: entry.path, kind: entry.kind, sizeBytes: entry.sizeBytes, mode: safeMode(entry.mode), modifiedAtMs: Math.trunc(entry.modifiedAtMs), sha256: null }
        await append(entryHeader(metadata))
        if (entry.kind === 'file') {
          const filePath = join(server.directory, ...entry.path.split('/'))
          await this.assertParentIdentity(server, dirname(entry.path) === '.' ? '' : dirname(entry.path).split(sep).join('/'), scan.directories)
          let input: FileHandle | null = null
          try {
            input = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
            const before = await input.stat()
            if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1 || before.dev !== entry.dev || before.ino !== entry.ino || before.size !== entry.sizeBytes || Math.trunc(before.mtimeMs) !== entry.modifiedAtMs || before.ctimeMs !== entry.ctimeMs) {
              throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', `The server file changed during snapshot: ${entry.path}`)
            }
            const fileHash = createHash('sha256')
            let offset = 0
            while (offset < entry.sizeBytes) {
              const length = Math.min(IO_CHUNK_BYTES, entry.sizeBytes - offset)
              const buffer = Buffer.allocUnsafe(length)
              const read = await input.read(buffer, 0, length, offset)
              if (read.bytesRead <= 0) throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', `The server file ended while being copied: ${entry.path}`)
              const chunk = buffer.subarray(0, read.bytesRead)
              fileHash.update(chunk)
              await append(chunk)
              offset += read.bytesRead
            }
            const after = await input.stat()
            if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
              throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', `The server file changed while its snapshot was being copied: ${entry.path}`)
            }
            const digest = fileHash.digest('hex')
            const digestBytes = Buffer.from(digest, 'hex')
            await append(digestBytes)
            metadata.sha256 = digest
            totalFileBytes += entry.sizeBytes
            fileCount += 1
          } finally { await input?.close() }
        }
        manifestEntries.push(metadata)
      }
      const footer = Buffer.alloc(ENTRY_HEADER_BYTES + 12 + ARCHIVE_END.byteLength)
      footer[0] = 0
      footer.writeUInt32BE(0, 1)
      footer.writeUInt32BE(0, 5)
      footer.writeBigInt64BE(0n, 9)
      footer.writeBigUInt64BE(0n, 17)
      footer.writeUInt32BE(manifestEntries.length, ENTRY_HEADER_BYTES)
      footer.writeBigUInt64BE(BigInt(totalFileBytes), ENTRY_HEADER_BYTES + 4)
      ARCHIVE_END.copy(footer, ENTRY_HEADER_BYTES + 12)
      await append(footer)
      if (options.signal?.aborted) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup was interrupted before atomic completion.')
      await archiveHandle.sync()
      const archiveSizeBytes = (await archiveHandle.stat()).size
      const archiveSha256 = archiveHash.digest('hex')
      await archiveHandle.close()
      archiveHandle = null
      await this.assertDirectoriesUnchanged(server, scan.directories)
      const manifest: BackupManifest = {
        version: 1, backupId: id, serverId: server.row.id, kind, createdAt, archiveSizeBytes, archiveSha256, worldPaths,
        entryCount: manifestEntries.length, fileCount, totalFileBytes, excludedCount: scan.excludedCount,
        excluded: scan.excluded, excludedPathsTruncated: scan.excludedCount > scan.excluded.length, userExclusions: policy.exclusions, entries: manifestEntries,
      }
      const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
      if (manifestBytes.byteLength > manifestLimitBytes) throw new ServerBackupError('BACKUP_MANIFEST_LIMIT', 'The backup manifest exceeded the supported safe metadata size.')
      if (manifestBytes.byteLength !== manifestSizeEstimate) throw new ServerBackupError('BACKUP_MANIFEST_MISMATCH', 'The final manifest size differed from its bounded preflight estimate.')
      const manifestHandle = await open(join(stageDirectory, 'manifest.json'), 'wx', 0o600)
      try { await writeAll(manifestHandle, manifestBytes); await manifestHandle.sync() } finally { await manifestHandle.close() }
      await this.syncDirectory(stageDirectory)
      await this.ensureSiblingPathAvailable(finalDirectory)
      await rename(stageDirectory, finalDirectory)
      await this.syncDirectory(parent)
      const row = {
        id, serverId: server.row.id, actorUserId, kind, origin, directoryName: id, createdAt, archiveSizeBytes, manifestSizeBytes: manifestBytes.byteLength, worldPathsJson: JSON.stringify(worldPaths),
        archiveSha256, manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        entryCount: manifest.entryCount, fileCount, totalFileBytes, excludedCount: scan.excludedCount,
      }
      try {
        this.db.transaction((tx) => {
          tx.insert(localServerBackups).values(row).run()
          tx.insert(localServerEvents).values({
            serverId: server.row.id, actorUserId, action: origin === 'scheduled' ? 'server-backup-scheduled' : kind === 'manual' ? 'server-backup-create' : 'server-backup-safety-copy', outcome: 'success', occurredAt: createdAt,
            detail: JSON.stringify({ backupId: id, kind, origin, archiveSizeBytes, entryCount: manifest.entryCount, fileCount, totalFileBytes, excludedCount: scan.excludedCount }),
          }).run()
        })
      } catch (error) {
        try { await this.removeOwnedTree(finalDirectory, parent) }
        catch {
          throw new ServerBackupError('BACKUP_CLEANUP_FAILED', 'The backup files were completed but the inventory transaction failed, and the private archive folder could not be safely removed. It is not listed as a completed backup and needs local review.')
        }
        throw error
      }
      return this.publicBackup(row)
    } catch (error) {
      await archiveHandle?.close().catch(() => undefined)
      let cleanupError: unknown = null
      try { await this.removeOwnedTree(stageDirectory, parent) } catch (failure) { cleanupError = failure }
      this.recordEvent(server.row.id, actorUserId, origin === 'scheduled' ? 'server-backup-scheduled' : kind === 'manual' ? 'server-backup-create' : 'server-backup-safety-copy', 'failure', { kind, origin, code: error instanceof ServerBackupError ? error.code : 'BACKUP_FAILED' }, new Date(this.now()).toISOString())
      if (cleanupError) throw new ServerBackupError('BACKUP_CLEANUP_FAILED', `The backup did not complete, and its private staging directory could not be safely removed. It was not added to the backup inventory. ${cleanupError instanceof Error ? cleanupError.message : ''}`)
      if (error instanceof ServerBackupError) throw error
      if (isNodeError(error) && error.code === 'ENOSPC') throw new ServerBackupError('BACKUP_DISK_SPACE', 'The backup storage ran out of free space while writing the snapshot.')
      throw new ServerBackupError('BACKUP_FAILED', 'The snapshot was not completed. No backup was added to the inventory.')
    }
  }

  private async worldCandidates(server: { row: ServerRow; directory: string }): Promise<string[]> {
    const candidates = new Set<string>()
    let levelName = 'world'
    const propertiesPath = join(server.directory, 'server.properties')
    const propertiesStat = await lstat(propertiesPath).catch(() => null)
    if (propertiesStat?.isFile() && !propertiesStat.isSymbolicLink() && propertiesStat.nlink === 1 && propertiesStat.size <= 65_536) {
      let handle: FileHandle | null = null
      try {
        handle = await open(propertiesPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        const opened = await handle.stat()
        if (opened.isFile() && opened.dev === propertiesStat.dev && opened.ino === propertiesStat.ino && opened.nlink === 1 && opened.size <= 65_536) {
          const bytes = await handle.readFile()
          if (bytes.byteLength <= 65_536) {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
            levelName = parseJavaProperties(text).get('level-name') || 'world'
          }
        }
      } catch { /* A missing or invalid properties file keeps Minecraft's default world candidate. */ }
      finally { await handle?.close().catch(() => undefined) }
    }
    const add = (path: string) => { if (candidates.size < 100 && backupPath(path)) candidates.add(path) }
    add(levelName)
    if (!levelName.includes('/')) { add(`${levelName}_nether`); add(`${levelName}_the_end`) }
    try {
      const registered: unknown = JSON.parse(server.row.worldFolders)
      if (Array.isArray(registered)) for (const path of registered) if (typeof path === 'string') add(path)
    } catch { /* Invalid registry metadata contributes no additional world paths. */ }
    return [...candidates]
  }

  private async findUnchanged(server: { directory: string }, scan: Awaited<ReturnType<ServerBackupService['scan']>>, rules: string[], signal: AbortSignal | undefined, deadline: number): Promise<string | null> {
    const rows = this.db.select().from(localServerBackups).where(eq(localServerBackups.serverId,
      this.serverIdForDirectory(server.directory))).orderBy(desc(localServerBackups.createdAt)).limit(50).all()
    const sorted = [...scan.entries].sort((a, b) => a.path.localeCompare(b.path))
    for (const row of rows) {
      if (signal?.aborted || this.timeNow() > deadline) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup comparison was interrupted.')
      let manifest: BackupManifest
      try { manifest = (await this.verifyBackup(row, null, deadline)).manifest } catch { continue }
      if (JSON.stringify(manifest.userExclusions ?? []) !== JSON.stringify(rules)) continue
      if (row.entryCount !== sorted.length || row.totalFileBytes !== scan.totalBytes) return null
      const old = [...manifest.entries].sort((a, b) => a.path.localeCompare(b.path))
      if (sorted.some((entry, index) => {
        const previous = old[index]!
        return entry.path !== previous.path || entry.kind !== previous.kind || entry.sizeBytes !== previous.sizeBytes || safeMode(entry.mode) !== previous.mode || entry.modifiedAtMs !== previous.modifiedAtMs
      })) return null
      let equal = true
      for (let index = 0; index < sorted.length; index++) {
        const entry = sorted[index]!
        if (signal?.aborted || this.timeNow() > deadline) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup comparison was interrupted.')
        if (entry.kind !== 'file') continue
        await this.assertParentIdentity(server, dirname(entry.path) === '.' ? '' : dirname(entry.path).split(sep).join('/'), scan.directories)
        const handle = await open(join(server.directory, ...entry.path.split('/')), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const before = await handle.stat()
          if (!before.isFile() || before.nlink !== 1 || before.dev !== entry.dev || before.ino !== entry.ino || before.size !== entry.sizeBytes || before.ctimeMs !== entry.ctimeMs) throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A file changed during comparison.')
          const hash = createHash('sha256')
          let offset = 0
          while (offset < entry.sizeBytes) {
            if (signal?.aborted || this.timeNow() > deadline) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup comparison was interrupted.')
            const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, entry.sizeBytes - offset))
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
            if (!bytesRead) throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A file ended during comparison.')
            hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead
          }
          const after = await handle.stat()
          if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A file changed during comparison.')
          if (hash.digest('hex') !== old[index]!.sha256) { equal = false; break }
        } finally { await handle.close() }
      }
      if (!equal) return null
      if (equal) {
        await this.hooks.afterComparison?.()
        for (const entry of sorted) {
          if (signal?.aborted || this.timeNow() > deadline) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup comparison was interrupted.')
          if (entry.kind !== 'file') continue
          await this.assertParentIdentity(server, dirname(entry.path) === '.' ? '' : dirname(entry.path).split(sep).join('/'), scan.directories)
          const current = await lstat(join(server.directory, ...entry.path.split('/')))
          if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.dev !== entry.dev
            || current.ino !== entry.ino || current.size !== entry.sizeBytes || current.ctimeMs !== entry.ctimeMs
            || Math.trunc(current.mtimeMs) !== entry.modifiedAtMs) {
            throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A file changed before the backup comparison completed.')
          }
        }
        await this.assertDirectoriesUnchanged(server, scan.directories)
        return row.id
      }
    }
    return null
  }

  private serverIdForDirectory(directory: string): string {
    const row = this.db.select({ id: localServers.id }).from(localServers).where(and(eq(localServers.directory, directory), sql`${localServers.removedAt} IS NULL`)).get()
    if (!row) throw new ServerBackupError('SERVER_NOT_FOUND', 'The registered server was not found.')
    return row.id
  }

  private async scan(server: { row: ServerRow; directory: string; rootDevice: number }, signal: AbortSignal | undefined, deadline: number, settings: BackupSettings, rules: string[] = []) {
    const entries: ScannedEntry[] = []
    const directories = new Map<string, DirectoryIdentity>()
    const excluded: ExcludedEntry[] = []
    let excludedCount = 0
    let totalBytes = 0
    const noteExcluded = (path: string, reason: ExclusionReason) => {
      excludedCount += 1
      if (excluded.length < 1000) excluded.push({ path: backupPath(path) ? path : '[unsafe filename]', reason })
    }
    const visit = async (absolute: string, relativePath: string, depth: number): Promise<void> => {
      if (signal?.aborted) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup was interrupted while scanning the server folder.')
      if (this.timeNow() > deadline) throw new ServerBackupError('BACKUP_TIMEOUT', 'The backup exceeded the configured operation time limit while scanning.')
      if (depth > 64) throw new ServerBackupError('BACKUP_DEPTH_LIMIT', 'The server folder exceeds the 64-level safe nesting limit.')
      const before = await lstat(absolute)
      const canonical = await realpath(absolute).catch(() => '')
      if (!before.isDirectory() || before.isSymbolicLink() || before.dev !== server.rootDevice || canonical !== absolute) {
        throw new ServerBackupError('SERVER_DIRECTORY_UNSAFE', 'A server directory changed, crossed a mount, or resolved outside its managed root during backup.')
      }
      const identity: DirectoryIdentity = { path: relativePath, dev: before.dev, ino: before.ino, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs }
      directories.set(relativePath, identity)
      let directoryHandle
      try { directoryHandle = await opendir(absolute, { bufferSize: 32 }) }
      catch { throw new ServerBackupError('BACKUP_READ_FAILED', `The server directory could not be enumerated${relativePath ? `: ${relativePath}` : ''}.`) }
      try {
        const opened = await lstat(absolute)
        if (!opened.isDirectory() || opened.isSymbolicLink() || opened.dev !== before.dev || opened.ino !== before.ino || await realpath(absolute).catch(() => '') !== canonical) {
          throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A server directory identity changed during backup.')
        }
        for await (const dirent of directoryHandle) {
          if (signal?.aborted) throw new ServerBackupError('BACKUP_INTERRUPTED', 'The backup was interrupted while scanning the server folder.')
          if (this.timeNow() > deadline) throw new ServerBackupError('BACKUP_TIMEOUT', 'The backup exceeded the configured operation time limit while scanning.')
          if (entries.length + excludedCount >= settings.maxEntries) throw new ServerBackupError('BACKUP_ENTRY_LIMIT', 'The server folder exceeds the configured file and folder limit.')
          const name = dirent.name
          const childRelative = relativePath ? `${relativePath}/${name}` : name
          const skip = backupPath(childRelative) ? exclusion(childRelative) : 'unsafe-path'
          if (skip) { noteExcluded(childRelative, skip); continue }
          if (rules.includes(childRelative)) { noteExcluded(childRelative, 'user-rule'); continue }
          const parentNow = await lstat(absolute)
          if (!parentNow.isDirectory() || parentNow.isSymbolicLink() || parentNow.dev !== identity.dev || parentNow.ino !== identity.ino || await realpath(absolute).catch(() => '') !== canonical) {
            throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A server directory identity changed during backup.')
          }
          const child = join(absolute, name)
          const stat = await lstat(child).catch((error) => {
            if (isNodeError(error) && error.code === 'ENOENT') throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', `A server entry disappeared during backup: ${childRelative}`)
            throw error
          })
          if (stat.isSymbolicLink()) { noteExcluded(childRelative, 'symlink'); continue }
          if (stat.dev !== server.rootDevice) { noteExcluded(childRelative, 'nested-mount'); continue }
          if (stat.isDirectory()) {
            const canonicalChild = await realpath(child).catch(() => '')
            if (!inside(server.directory, canonicalChild)) { noteExcluded(childRelative, 'symlink'); continue }
            entries.push({ path: childRelative, kind: 'directory', sizeBytes: 0, mode: safeMode(stat.mode), modifiedAtMs: Math.trunc(stat.mtimeMs), sha256: null, dev: stat.dev, ino: stat.ino, nlink: stat.nlink, ctimeMs: stat.ctimeMs })
            await visit(child, childRelative, depth + 1)
          } else if (stat.isFile()) {
            if (stat.nlink > 1) { noteExcluded(childRelative, 'hardlink'); continue }
            if (!Number.isSafeInteger(stat.size) || stat.size < 0 || totalBytes > settings.maxArchiveBytes - stat.size) throw new ServerBackupError('BACKUP_ARCHIVE_LIMIT', 'The server content exceeds the configured maximum archive size.')
            totalBytes += stat.size
            entries.push({ path: childRelative, kind: 'file', sizeBytes: stat.size, mode: safeMode(stat.mode), modifiedAtMs: Math.trunc(stat.mtimeMs), sha256: null, dev: stat.dev, ino: stat.ino, nlink: stat.nlink, ctimeMs: stat.ctimeMs })
          } else noteExcluded(childRelative, 'special-file')
        }
      } finally { await directoryHandle.close().catch(() => undefined) }
    }
    await visit(server.directory, '', 0)
    return { entries, directories, excluded, excludedCount, totalBytes }
  }

  private async verifyBackup(row: BackupRow, extractRoot: string | null, deadline?: number, onProgress?: (bytes:number)=>void, onStage?: (identity:string)=>Promise<void>) {
    const release = this.acquireReader(row.id)
    try { return await this.verifyBackupContents(row, extractRoot, deadline, onProgress, onStage) }
    finally { release() }
  }

  private async verifyBackupContents(row: BackupRow, extractRoot: string | null, deadline?: number, onProgress?: (bytes:number)=>void, onStage?: (identity:string)=>Promise<void>) {
    const operationDeadline = deadline ?? this.deadline(await this.getSettings())
    const { archiveHandle, archiveStat, manifest } = await this.openVerifiedArchive(row)
    try {
      let position = 0
      const archiveHash = createHash('sha256')
      const readAndHash = async (at: number, count: number) => {
        const bytes = await readExact(archiveHandle, at, count)
        archiveHash.update(bytes)
        return bytes
      }
      const magic = await readAndHash(position, ARCHIVE_MAGIC.byteLength)
      position += magic.byteLength
      if (!magic.equals(ARCHIVE_MAGIC)) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive format header is invalid.')
      if (extractRoot) {
        await mkdir(extractRoot, { recursive: false, mode: 0o700 })
        const stageStat = await lstat(extractRoot)
        if (!stageStat.isDirectory() || stageStat.isSymbolicLink() || await realpath(extractRoot) !== extractRoot) throw new ServerBackupError('RESTORE_STAGE_UNSAFE', 'The restore staging directory is linked or unavailable.')
        await onStage?.(stageStat.dev+':'+stageStat.ino)
        await chmod(extractRoot, 0o700)
      }
      const seen = new Set<string>()
      const extractedDirectories: { path: string; mode: number; modifiedAtMs: number }[] = []
      let recordIndex = 0
      let totalFileBytes = 0
      let fileCount = 0
      let footerSeen = false
      while (position < archiveStat.size) {
        if (this.timeNow() > operationDeadline) throw new ServerBackupError('BACKUP_TIMEOUT', 'The backup operation exceeded its configured time limit during verification or restore.')
        const header = await readAndHash(position, ENTRY_HEADER_BYTES)
        position += ENTRY_HEADER_BYTES
        const kindCode = header[0]
        const pathLength = header.readUInt32BE(1)
        const mode = header.readUInt32BE(5)
        const modifiedAtBig = header.readBigInt64BE(9)
        const sizeBig = header.readBigUInt64BE(17)
        if (kindCode === 0) {
          if (pathLength !== 0 || mode !== 0 || modifiedAtBig !== 0n || sizeBig !== 0n) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive terminator is malformed.')
          const footer = await readAndHash(position, 12 + ARCHIVE_END.byteLength)
          position += footer.byteLength
          const footerCount = footer.readUInt32BE(0)
          const footerBytes = asSafeInteger(footer.readBigUInt64BE(4))
          if (footerCount !== recordIndex || footerBytes !== totalFileBytes || !footer.subarray(12).equals(ARCHIVE_END) || position !== archiveStat.size) {
            throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive footer or total size is invalid.')
          }
          footerSeen = true
          break
        }
        if (kindCode !== 1 && kindCode !== 2) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive contains an unknown entry type.')
        if (pathLength < 1 || pathLength > MAX_PATH_BYTES) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive contains an unsafe path length.')
        const pathBytes = await readAndHash(position, pathLength)
        position += pathLength
        const entryPath = new TextDecoder('utf-8', { fatal: true }).decode(pathBytes)
        if (!backupPath(entryPath) || seen.has(entryPath) || exclusion(entryPath)) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive contains an unsafe or duplicate path.')
        seen.add(entryPath)
        const sizeBytes = asSafeInteger(sizeBig)
        const modifiedAtMs = Number(modifiedAtBig)
        if (sizeBytes === null || sizeBytes > MAX_SUPPORTED_ARCHIVE_BYTES || !Number.isSafeInteger(modifiedAtMs) || safeMode(mode) !== mode) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive entry metadata is outside supported bounds.')
        const entryKind = kindCode === 1 ? 'file' : 'directory'
        const manifestEntry = manifest.entries[recordIndex]
        if (!manifestEntry || manifestEntry.path !== entryPath || manifestEntry.kind !== entryKind || manifestEntry.sizeBytes !== sizeBytes || manifestEntry.mode !== mode || manifestEntry.modifiedAtMs !== modifiedAtMs) {
          throw new ServerBackupError('BACKUP_MANIFEST_MISMATCH', 'An archive record does not match its private manifest.')
        }
        const parent = dirname(entryPath) === '.' ? '' : dirname(entryPath).split(sep).join('/')
        if (parent && !seen.has(parent)) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'The archive contains an entry before its parent directory.')
        let output: FileHandle | null = null
        if (extractRoot) {
          const outputPath = join(extractRoot, ...entryPath.split('/'))
          if (!inside(extractRoot, resolve(outputPath))) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'An archive path escaped its restore staging directory.')
          if (entryKind === 'directory') {
            await mkdir(outputPath, { mode: 0o700 })
          } else {
            const parentPath = dirname(outputPath)
            const parentStat = await lstat(parentPath)
            if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'An archive file parent is missing or unsafe.')
            output = await open(outputPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
          }
        }
        const entryHash = createHash('sha256')
        if (entryKind === 'directory') {
          if (sizeBytes !== 0 || manifestEntry.sha256 !== null) throw new ServerBackupError('BACKUP_ARCHIVE_INVALID', 'A directory record contains file content metadata.')
          if (extractRoot) extractedDirectories.push({ path: join(extractRoot, ...entryPath.split('/')), mode, modifiedAtMs })
        } else {
          let consumed = 0
          try {
            while (consumed < sizeBytes) {
              if (this.timeNow() > operationDeadline) throw new ServerBackupError('BACKUP_TIMEOUT', 'The backup operation exceeded its configured time limit during verification or restore.')
              const length = Math.min(IO_CHUNK_BYTES, sizeBytes - consumed)
              const buffer = await readExact(archiveHandle, position, length)
              position += buffer.byteLength
              consumed += buffer.byteLength
              entryHash.update(buffer)
              archiveHash.update(buffer)
              if (output) { await writeAll(output, buffer); onProgress?.(totalFileBytes+consumed) }
            }
            const digestBytes = await readAndHash(position, 32)
            position += 32
            const digest = entryHash.digest('hex')
            if (digestBytes.toString('hex') !== digest || manifestEntry.sha256 !== digest) throw new ServerBackupError('BACKUP_CHECKSUM_FAILED', `The stored file checksum does not match: ${entryPath}`)
            if (output) {
              await output.sync()
              await output.close()
              output = null
              const outputPath = join(extractRoot!, ...entryPath.split('/'))
              await chmod(outputPath, safeMode(mode))
              const modifiedAt = new Date(modifiedAtMs)
              await utimes(outputPath, modifiedAt, modifiedAt)
            }
            totalFileBytes += sizeBytes
            fileCount += 1
          } finally { await output?.close().catch(() => undefined) }
        }
        recordIndex += 1
      }
      if (!footerSeen || recordIndex !== manifest.entryCount || fileCount !== manifest.fileCount || totalFileBytes !== manifest.totalFileBytes) {
        throw new ServerBackupError('BACKUP_MANIFEST_MISMATCH', 'The archive entry totals do not match the private manifest.')
      }
      const computedArchiveSha256 = archiveHash.digest('hex')
      if (computedArchiveSha256 !== row.archiveSha256 || computedArchiveSha256 !== manifest.archiveSha256) throw new ServerBackupError('BACKUP_CHECKSUM_FAILED', 'The archive SHA-256 checksum does not match the backup ledger.')
      const finalArchiveStat = await archiveHandle.stat()
      if (finalArchiveStat.dev !== archiveStat.dev || finalArchiveStat.ino !== archiveStat.ino || finalArchiveStat.size !== archiveStat.size
        || finalArchiveStat.mtimeMs !== archiveStat.mtimeMs || finalArchiveStat.ctimeMs !== archiveStat.ctimeMs) throw new ServerBackupError('BACKUP_CHECKSUM_FAILED', 'The archive changed during checksum verification.')
      if (extractRoot) {
        for (const directory of extractedDirectories.reverse()) {
          await chmod(directory.path, safeMode(directory.mode))
          const modifiedAt = new Date(directory.modifiedAtMs)
          await utimes(directory.path, modifiedAt, modifiedAt)
          await this.syncDirectory(directory.path)
        }
        await this.syncDirectory(extractRoot)
      }
      return { manifest, archiveIdentity: finalArchiveStat }
    } finally { await archiveHandle.close() }
  }

  private async openVerifiedArchive(row: BackupRow) {
    if (row.directoryName !== row.id || !/^[0-9a-f-]{36}$/.test(row.id)) throw new ServerBackupError('BACKUP_UNSAFE', 'The backup ledger contains an unsafe private directory name.')
    const parent = join(this.backupRoot, row.serverId)
    const directory = join(parent, row.directoryName)
    const parentStat = await lstat(parent).catch(() => null)
    const directoryStat = await lstat(directory).catch(() => null)
      if (!parentStat?.isDirectory() || parentStat.isSymbolicLink() || (parentStat.mode & 0o077) !== 0 || await realpath(parent).catch(() => '') !== parent
      || !directoryStat?.isDirectory() || directoryStat.isSymbolicLink() || (directoryStat.mode & 0o077) !== 0 || await realpath(directory).catch(() => '') !== directory) {
      throw new ServerBackupError('BACKUP_UNAVAILABLE', 'The private backup directory is missing or unsafe.')
    }
    const manifestPath = join(directory, 'manifest.json')
    let manifestHandle: FileHandle | null = null
    let archiveHandle: FileHandle | null = null
    try {
      manifestHandle = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const manifestStat = await manifestHandle.stat()
      if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.nlink > 1 || (manifestStat.mode & 0o077) !== 0 || manifestStat.size < 2 || manifestStat.size > MAX_SUPPORTED_MANIFEST_BYTES) {
        throw new ServerBackupError('BACKUP_UNSAFE', 'The private backup manifest is not a bounded regular file.')
      }
      const manifestBytes = await manifestHandle.readFile()
      const manifestHash = createHash('sha256').update(manifestBytes).digest('hex')
      if (manifestHash !== row.manifestSha256) throw new ServerBackupError('BACKUP_CHECKSUM_FAILED', 'The private backup manifest failed its SHA-256 check.')
      let raw: unknown
      try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) }
      catch { throw new ServerBackupError('BACKUP_MANIFEST_INVALID', 'The private backup manifest is not valid UTF-8 JSON.') }
      if (!manifestShape(raw) || raw.backupId !== row.id || raw.serverId !== row.serverId || raw.kind !== row.kind
        || raw.createdAt !== row.createdAt || raw.archiveSha256 !== row.archiveSha256 || raw.archiveSizeBytes !== row.archiveSizeBytes
        || manifestStat.size !== row.manifestSizeBytes || JSON.stringify(raw.worldPaths) !== row.worldPathsJson
        || raw.entryCount !== row.entryCount || raw.fileCount !== row.fileCount || raw.totalFileBytes !== row.totalFileBytes || raw.excludedCount !== row.excludedCount) {
        throw new ServerBackupError('BACKUP_MANIFEST_MISMATCH', 'The manifest metadata does not match the private backup ledger.')
      }
      await manifestHandle.close()
      manifestHandle = null
      archiveHandle = await open(join(directory, 'snapshot.mmsbackup'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const archiveStat = await archiveHandle.stat()
      if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.nlink > 1 || (archiveStat.mode & 0o077) !== 0 || archiveStat.size !== row.archiveSizeBytes || archiveStat.size > MAX_SUPPORTED_ARCHIVE_BYTES) {
        throw new ServerBackupError('BACKUP_UNSAFE', 'The private archive is not a safe regular file matching its ledger size.')
      }
      return { archiveHandle, archiveStat, manifest: raw }
    } catch (error) {
      await manifestHandle?.close().catch(() => undefined)
      await archiveHandle?.close().catch(() => undefined)
      throw error
    }
  }

  private async safeServerDirectory(serverId: string): Promise<{ row: ServerRow; directory: string; root: string; rootDevice: number; rootInode: number; serverInode: number }> {
    const row = this.serverRow(serverId)
    this.requireManaged(row)
    const root = resolve(this.servers.managedRoot)
    const rootStat = await lstat(root).catch(() => null)
    if (!rootStat?.isDirectory() || rootStat.isSymbolicLink() || await realpath(root).catch(() => '') !== root) {
      throw new ServerBackupError('SERVER_DIRECTORY_UNSAFE', 'The configured managed server root is missing or unsafe.')
    }
    const directory = resolve(row.directory)
    if (dirname(directory) !== root || basename(directory).startsWith('.mmsmanager-restore-')) throw new ServerBackupError('SERVER_DIRECTORY_UNSAFE', 'Only a direct managed server folder can be backed up.')
    const stat = await lstat(directory).catch(() => null)
    if (!stat?.isDirectory() || stat.isSymbolicLink() || stat.dev !== rootStat.dev || await realpath(directory).catch(() => '') !== directory || !inside(root, directory)
      || this.backupRoot === directory || inside(directory, this.backupRoot)) {
      throw new ServerBackupError('SERVER_DIRECTORY_UNSAFE', 'The managed server folder is missing, linked, mounted separately or outside its registered root.')
    }
    return { row, directory, root, rootDevice: stat.dev, rootInode: rootStat.ino, serverInode: stat.ino }
  }

  private async assertSameServerDirectory(server: { row: ServerRow; directory: string; root: string; rootDevice: number; rootInode: number; serverInode: number }) {
    const rootStat = await lstat(server.root)
    const current = await lstat(server.directory)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== server.rootDevice || rootStat.ino !== server.rootInode
      || !current.isDirectory() || current.isSymbolicLink() || current.dev !== server.rootDevice || current.ino !== server.serverInode
      || dirname(await realpath(server.directory)) !== server.root || await realpath(server.root) !== server.root) {
      throw new ServerBackupError('SERVER_DIRECTORY_UNSAFE', 'The managed server path changed before restore could replace it.')
    }
  }

  private async assertParentIdentity(server: { directory: string }, parentRelative: string, directories: Map<string, DirectoryIdentity>) {
    const key = parentRelative
    const identity = directories.get(key)
    if (!identity) throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A server file parent was not part of the validated inventory.')
    const parent = join(server.directory, ...(key ? key.split('/') : []))
    const current = await lstat(parent)
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino || await realpath(parent).catch(() => '') !== parent) {
      throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A server file parent changed during backup.')
    }
  }

  private async assertDirectoriesUnchanged(server: { directory: string }, directories: Map<string, DirectoryIdentity>) {
    for (const identity of directories.values()) {
      const path = join(server.directory, ...(identity.path ? identity.path.split('/') : []))
      const current = await lstat(path)
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino || current.mtimeMs !== identity.mtimeMs || current.ctimeMs !== identity.ctimeMs || await realpath(path).catch(() => '') !== path) {
        throw new ServerBackupError('SERVER_CHANGED_DURING_BACKUP', 'A server directory changed while the archive was being written.')
      }
    }
  }

  private async ensurePrivateDirectory(directory: string, parent: string) {
    if (dirname(directory) !== parent) throw new ServerBackupError('BACKUP_DIRECTORY_UNSAFE', 'A private backup path escaped its storage root.')
    try { await mkdir(directory, { mode: 0o700 }) }
    catch (error) { if (!isNodeError(error) || error.code !== 'EEXIST') throw error }
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) throw new ServerBackupError('BACKUP_DIRECTORY_UNSAFE', 'A private backup folder is not a real directory.')
    await chmod(directory, 0o700)
  }

  private async ensureSiblingPathAvailable(path: string) {
    const existing = await lstat(path).catch((error) => isNodeError(error) && error.code === 'ENOENT' ? null : Promise.reject(error))
    if (existing) throw new ServerBackupError('RESTORE_PATH_CONFLICT', 'A private staging or rollback path already exists; no existing files were overwritten.')
  }

  private async removeOwnedTree(path: string, parent: string): Promise<void> {
    const root = resolve(parent)
    const candidate = resolve(path)
    const parentStat = await lstat(root)
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || await realpath(root) !== root || !inside(root, candidate)) {
      throw new ServerBackupError('BACKUP_CLEANUP_REJECTED', 'Refusing cleanup outside a verified private operation root.')
    }
    await this.removeTreeWithin(candidate, root, parentStat.dev)
  }

  private async removeTreeWithin(path: string, root: string, rootDevice: number): Promise<void> {
    if (!inside(root, path)) throw new ServerBackupError('BACKUP_CLEANUP_REJECTED', 'A cleanup path escaped its private operation root.')
    const before = await lstat(path).catch((error) => isNodeError(error) && error.code === 'ENOENT' ? null : Promise.reject(error))
    if (!before) return
    if (before.isSymbolicLink() || !before.isDirectory()) { await rm(path); return }
    if (before.dev !== rootDevice || await realpath(path).catch(() => '') !== path) throw new ServerBackupError('BACKUP_CLEANUP_REJECTED', 'Refusing to recurse into a mount or linked cleanup directory.')
    const handle = await opendir(path, { bufferSize: 32 })
    try {
      for await (const entry of handle) await this.removeTreeWithin(join(path, entry.name), root, rootDevice)
    } finally { await handle.close().catch(() => undefined) }
    const after = await lstat(path)
    if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino) throw new ServerBackupError('BACKUP_CLEANUP_REJECTED', 'A private cleanup directory changed during removal.')
    await rmdir(path)
  }

  private async syncDirectory(path: string) {
    let handle: FileHandle | null = null
    try { handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0)); await handle.sync() }
    catch { /* Directory fsync is not supported on every local filesystem. */ }
    finally { await handle?.close().catch(() => undefined) }
  }

  private async recoverBackupStages(): Promise<void> {
    const root = resolve(this.backupRoot)
    const rootStat = await lstat(root)
    const rootHandle = await opendir(root, { bufferSize: 32 })
    let serverDirectories = 0
    try {
      for await (const entry of rootHandle) {
        if (++serverDirectories > 10_000) break
        if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue
        const parent = join(root, entry.name)
        const parentStat = await lstat(parent).catch(() => null)
        if (!parentStat?.isDirectory() || parentStat.isSymbolicLink() || parentStat.dev !== rootStat.dev || (parentStat.mode & 0o077) !== 0 || await realpath(parent).catch(() => '') !== parent) continue
        let handle
        try { handle = await opendir(parent, { bufferSize: 32 }) }
        catch { continue }
        let backupDirectories = 0
        try {
          for await (const backupEntry of handle) {
            if (++backupDirectories > 10_000) break
            if (!backupEntry.isDirectory() || !/^\.[0-9a-f-]{36}\.staging$/.test(backupEntry.name)) continue
            const candidate = join(parent, backupEntry.name)
            const candidateStat = await lstat(candidate).catch(() => null)
            if (!candidateStat?.isDirectory() || candidateStat.isSymbolicLink() || (candidateStat.mode & 0o077) !== 0 || await realpath(candidate).catch(() => '') !== candidate) continue
            await this.removeOwnedTree(candidate, parent)
          }
        } finally { await handle.close().catch(() => undefined) }
      }
    } finally { await rootHandle.close().catch(() => undefined) }
  }

  private restoreLocations(row:RestoreRow) {
    const server = this.serverRow(row.serverId), root = resolve(this.servers.managedRoot)
    this.requireManaged(server)
    if (!row.originalIdentity || !row.rootIdentity || dirname(resolve(server.directory)) !== root ||
        !/^[0-9a-f-]{36}$/.test(row.id) || row.stagingName !== '.mmsmanager-restore-'+row.id+'.stage' ||
        row.rollbackName !== '.mmsmanager-restore-'+row.id+'.rollback' || basename(server.directory).startsWith('.mmsmanager-')) {
      throw new ServerBackupError('RESTORE_RECOVERY_REQUIRED','Operation identities cannot be verified; preserved all directories for operator review.')
    }
    return {root, live:basename(server.directory)}
  }
  private restoreIdentity(root:string,row:RestoreRow,name:string) {
    return fsop<string>('identity',{dir:root,rootIdentity:row.rootIdentity,name})
  }
  private moveRestoreDirectory(dir:string,rootIdentity:string,name:string,toName:string,identity:string) {
    return fsop('move',{dir,rootIdentity,name,identity,toDir:dir,toRootIdentity:rootIdentity,toName})
  }
  private verifyRestoreTree(root:string,row:RestoreRow,name:string,identity:string,m:BackupManifest) {
    return fsop('check',{dir:root,rootIdentity:row.rootIdentity,name,identity,entries:[{path:'',kind:'directory'},...m.entries]})
  }
  private async finishCommittedRestore(row:RestoreRow,knownManifest?:BackupManifest) {
    const {root}=this.restoreLocations(row)
    const observed=await this.restoreIdentity(root,row,row.rollbackName)
    if (!observed) return
    if (observed !== row.originalIdentity) throw new ServerBackupError('RESTORE_RECOVERY_REQUIRED','Unexpected rollback tree was preserved.')
    const m=knownManifest ?? (await this.verifyBackup(this.backupRow(row.serverId,row.safetyBackupId),null)).manifest
    if (m.excludedCount) {
      // Credentials and other excluded data must not be silently erased. Keep the whole
      // operator-only local tree instead of recursively deleting any unarchived bytes.
      await this.moveRestoreDirectory(root,row.rootIdentity!,row.rollbackName,row.rollbackName+'.retained',observed)
      return
    }
    await fsop('backup-clean',{dir:root,rootIdentity:row.rootIdentity,name:row.rollbackName,identity:observed,
      operation:row.id,entries:[{path:'',kind:'directory'},...m.entries]})
  }
  private async reconcileRestore(row:RestoreRow) {
    const {root,live}=this.restoreLocations(row)
    const id=(name:string)=>this.restoreIdentity(root,row,name)
    const move=(a:string,b:string,identity:string)=>this.moveRestoreDirectory(root,row.rootIdentity!,a,b,identity)
    let target=await id(live),stage=await id(row.stagingName)
    const rollback=await id(row.rollbackName)
    if ((stage && stage !== row.stagedIdentity) || (rollback && rollback !== row.originalIdentity)) throw Error('unowned restore directory')
    if (rollback) {
      if (target) {
        if (target!==row.stagedIdentity || stage) throw Error('ambiguous restore target')
        const selected=(await this.verifyBackup(this.backupRow(row.serverId,row.backupId),null)).manifest
        await this.verifyRestoreTree(root,row,live,target,selected)
        await move(live,row.stagingName,target)
        stage=target
      }
      await move(row.rollbackName,live,rollback)
      target=await id(live)
    }
    if (target!==row.originalIdentity) throw Error('original not identified')
    if (stage) {
      // A torn extract or an unrecognized change can carry unique bytes. Never delete
      // it on restart unless its contents match the selected, reverified archive.
      const m=(await this.verifyBackup(this.backupRow(row.serverId,row.backupId),null)).manifest
      try { await this.verifyRestoreTree(root,row,row.stagingName,stage,m) }
      catch { await move(row.stagingName,row.stagingName+'.retained',stage); return }
      await fsop('backup-clean',{dir:root,rootIdentity:row.rootIdentity,name:row.stagingName,identity:stage,
        operation:row.id,entries:[{path:'',kind:'directory'},...m.entries]})
    }
  }

  private async recoverInterruptedRestores(): Promise<void> {
    const pending = this.db.select().from(localServerBackupRestores)
      .where(sql`${localServerBackupRestores.status} IN ('prepared', 'recovery-required')`).all()
    for (const row of pending) {
      try {
        await this.processes.withStoppedServerOperation(row.serverId, async () => {
          await this.reconcileRestore(row)
          this.db.update(localServerBackupRestores).set({ status: 'rolled-back', completedAt: new Date(this.now()).toISOString(), errorCode: 'API_RESTARTED_DURING_RESTORE' }).where(eq(localServerBackupRestores.id, row.id)).run()
          this.recordEvent(row.serverId, row.actorUserId, 'server-backup-restore-recovery', 'success', { restoreId: row.id, outcome: 'rolled-back' }, new Date(this.now()).toISOString())
        }, true)
      } catch {
        this.db.update(localServerBackupRestores).set({ status: 'recovery-required', errorCode: 'RESTORE_RECOVERY_REQUIRED' }).where(eq(localServerBackupRestores.id, row.id)).run()
        this.recordEvent(row.serverId, row.actorUserId, 'server-backup-restore-recovery', 'failure', { restoreId: row.id }, new Date(this.now()).toISOString())
      }
    }
    const completed = this.db.select().from(localServerBackupRestores)
      .where(eq(localServerBackupRestores.status, 'completed')).all()
    for (const row of completed) {
      if (!row.originalIdentity) continue // Old ledgers cannot prove ownership of leftovers.
      await this.finishCommittedRestore(row).catch(() => undefined)
    }
  }

  private recordEvent(serverId: string, actorUserId: string | null, action: string, outcome: 'success' | 'failure', detail: Record<string, unknown>, occurredAt: string) {
    this.db.insert(localServerEvents).values({ serverId, actorUserId, action, outcome, occurredAt, detail: JSON.stringify(detail) }).run()
  }

  private async getSettings(): Promise<BackupSettings> {
    const row = this.db.select().from(backupSettingsTable).where(eq(backupSettingsTable.id, 1)).get()
    if (!row) return DEFAULT_BACKUP_SETTINGS
    return backupSettingsSchema.parse({
      maxArchiveBytes: row.maxArchiveBytes,
      storageQuotaBytes: row.storageQuotaBytes,
      maxEntries: row.maxEntries,
      maxDurationMinutes: row.maxDurationMinutes,
    })
  }

  private deadline(settings: BackupSettings): number {
    return this.timeNow() + settings.maxDurationMinutes * 60_000
  }

  private timeNow(): number { return this.hooks.operationClock?.() ?? Date.now() }

  private async storageMetrics(): Promise<{ usedBytes: number; availableBytes: number | null }> {
    const usedBytes = this.db.select({ value: sql<number>`coalesce(sum(${localServerBackups.archiveSizeBytes} + ${localServerBackups.manifestSizeBytes}), 0)` })
      .from(localServerBackups).get()?.value ?? 0
    try {
      const free = await statfs(this.backupRoot)
      const available = Number(free.bavail) * Number(free.bsize)
      return { usedBytes, availableBytes: Number.isSafeInteger(available) && available >= 0 ? available : null }
    } catch { return { usedBytes, availableBytes: null } }
  }

  private backupRow(serverId: string, backupId: string): BackupRow {
    const row = this.db.select().from(localServerBackups).where(and(eq(localServerBackups.serverId, serverId), eq(localServerBackups.id, backupId))).get()
    if (!row) throw new ServerBackupError('BACKUP_NOT_FOUND', 'The selected backup was not found for this server.')
    return row
  }
  private serverRow(serverId: string): ServerRow {
    const row = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    if (!row) throw new ServerBackupError('SERVER_NOT_FOUND', 'The registered server was not found.')
    return row
  }
  private requireManaged(server: ServerRow) {
    if (server.source !== 'created' || !server.managed) throw new ServerBackupError('SERVER_NOT_PANEL_MANAGED', 'Imported folders are read only. Backups are available only for servers created by MMSManager.')
  }
  private runtimeStatus(serverId: string): 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'error' | 'external/unmanaged' | 'unavailable' {
    const server = this.db.select({ source: localServers.source, managed: localServers.managed }).from(localServers).where(eq(localServers.id, serverId)).get()
    if (!server || server.source !== 'created' || !server.managed) return 'external/unmanaged'
    return this.db.select({ status: localServerRuntime.status }).from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()?.status ?? 'stopped'
  }
  private hasUnresolvedRestore(serverId: string) {
    return Boolean(this.db.select({ id: localServerBackupRestores.id }).from(localServerBackupRestores)
      .where(and(eq(localServerBackupRestores.serverId, serverId), sql`${localServerBackupRestores.status} IN ('prepared', 'recovery-required')`)).get())
  }
  private publicBackup(row: Pick<BackupRow, 'id' | 'serverId' | 'kind' | 'origin' | 'createdAt' | 'archiveSizeBytes' | 'manifestSizeBytes' | 'archiveSha256' | 'manifestSha256' | 'entryCount' | 'fileCount' | 'totalFileBytes' | 'excludedCount'>, deletionPending = false) {
    return {
      id: row.id, serverId: row.serverId, kind: row.kind, origin: row.origin, createdAt: row.createdAt, archiveSizeBytes: row.archiveSizeBytes, manifestSizeBytes: row.manifestSizeBytes,
      archiveSha256: row.archiveSha256, manifestSha256: row.manifestSha256, entryCount: row.entryCount, fileCount: row.fileCount,
      totalFileBytes: row.totalFileBytes, excludedCount: row.excludedCount, deletionPending,
    }
  }
}
