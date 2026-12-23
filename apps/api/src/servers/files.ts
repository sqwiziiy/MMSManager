import {browseNodeInventory,protectedNodeView,metadataState} from './node-inventory.js'
import { explicitState } from '../auth/delegation.js'
import {memberTextPath} from '@mmsmanager/shared/file-link'
import { createHash, randomUUID } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { inspectFileEntry, remoteFileScope, chmod, link, lstat, mkdir, open, opendir, rename, rm, rmdir, unlink } from './scoped-filesystem.js'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { ZipArchive } from 'archiver'
import { desc, eq, isNull, and, sql } from 'drizzle-orm'
import type { AppDatabase } from '../db/client.js'
import { localServerAutomationJobs, localServerEvents, localServerFileRecoveries, localServerFileTrash, localServerRuntime, localServers, serverInstallOperations, users } from '../db/schema.js'
import { ServerAccessService } from '../auth/server-access.js'
import { fileOperationId, decideScopedFileAccess, ServerFileAccessService, type FileAccessContext } from '../auth/file-access.js'
import { classifyFilePath, decideFileOperation, type FileActor, type FileOperation } from './file-policy.js'
import type { ServerFileEntry, ServerFileList, ServerFileRead, ServerFileRecovery, ServerFileTrash } from '@mmsmanager/shared'
import type { ServerRegistry } from './registry.js'
import type { ServerProcessManager } from './processes.js'
import { longestMountForPath, parseLinuxMountInfo } from '../machine/storage-volumes.js'
import { FILE_LIMIT_HARD_CAPS, type FileLimits } from '@mmsmanager/shared'
import { FileLimitsService } from './file-limits.js'

export const MAX_SERVER_FILE_UPLOAD_BYTES = 64 * 1024 * 1024
export const MAX_SERVER_FILE_UPLOAD_BATCH_BYTES = 256 * 1024 * 1024
export const MAX_SERVER_FILE_UPLOAD_COUNT = 100
export const MAX_SERVER_FILE_UPLOAD_DIRECTORY_COUNT = 200
export const MAX_SERVER_FILE_UPLOAD_PATH_DEPTH = 16
export const MAX_SERVER_FILE_UPLOAD_MANIFEST_BYTES = 64 * 1024
export const MAX_SERVER_FILE_DOWNLOAD_BYTES = 16 * 1024 * 1024
export const MAX_SERVER_FILE_TEXT_BYTES = 512 * 1024
export const MAX_SERVER_EXPORT_ENTRIES = 100_000
export const MAX_SERVER_EXPORT_BYTES = 256 * 1024 * 1024 * 1024
export const MAX_CONCURRENT_SERVER_EXPORTS = 2
const MAX_SERVER_EXPORT_DEPTH = 16
const MAX_DIRECTORY_ENTRIES = 500
const TEXT_EXTENSIONS = new Set(['.txt', '.log', '.md', '.json', '.yaml', '.yml', '.toml', '.xml', '.csv', '.cfg', '.ini', '.conf'])
const WORLD_NAMES = new Set(['world', 'world_nether', 'world_the_end'])

export type ServerFileUploadManifest = { files: string[]; directories: string[] }
export type ServerFileUploadPart = { relativePath: string; stream: AsyncIterable<Buffer | string>; truncated: () => boolean }

export class ServerFilesError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

// Scan every sibling before admitting names: a truncated list cannot prove that
// an unseen name does not collide. Bound work before materializing any complete directory.
export async function* boundedFileEntries(path: string, maximum = 20_000): AsyncGenerator<Dirent> {
  const directory = await opendir(path)
  let visited = 0
  for await (const entry of directory) {
    if (++visited > maximum) throw new ServerFilesError('FILE_TREE_LIMIT', 'This directory exceeds the file manager scan limit.')
    yield entry
  }
}

function fsError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && 'code' in error }
function sha256(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex') }
function portableName(value: string): string { return value.normalize('NFKC').toLowerCase() }
function containsPathControl(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return code <= 31 || code === 127
  })
}
function containsDisallowedTextControl(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127
  })
}
function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
function safeParts(path: string, allowRoot = false): string[] {
  if (typeof path !== 'string' || path.length > 2048 || path.includes('\\') || path.includes('\0') || path.startsWith('/')) {
    throw new ServerFilesError('FILE_PATH_REJECTED', 'Use a relative path inside this managed server.')
  }
  if (!path && allowRoot) return []
  const parts = path.split('/')
  if (!parts.length || parts.length > MAX_SERVER_FILE_UPLOAD_PATH_DEPTH || parts.some((part) => {
    const portable = portableName(part)
    return !part || part === '.' || part === '..' || part.length > 255 || portable.includes('/') || portable.includes('\\') || portable.includes(':') || containsPathControl(part) || /[. ]$/.test(portable) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/.test(portable)
  })) {
    throw new ServerFilesError('FILE_PATH_REJECTED', 'The server-relative path contains an invalid segment.')
  }
  if (parts.some((part) => portableName(part) === '.mmsmanager')) {
    throw new ServerFilesError('FILE_PATH_PROTECTED', 'MMSManager private operation files are not exposed in the file browser.')
  }
  if (parts.some((part) => /^\.mms-file-[0-9a-f-]+\.tmp$/i.test(part.normalize('NFKC')))) throw new ServerFilesError('FILE_PATH_PROTECTED', 'Temporary file-manager paths are reserved for safe writes.')
  return parts
}
function entryState(parts: string[], stat: Awaited<ReturnType<typeof lstat>>, isDirectory: boolean, context: FileAccessContext, limits: FileLimits): Pick<ServerFileEntry, 'contentState' | 'reason' | 'canRead' | 'canDownload' | 'canEdit' | 'canRename' | 'canTrash'> {
  const decide = (operation: FileOperation) => decideScopedFileAccess(context, parts, operation)
  const executableFile = !isDirectory && (Number(stat.mode) & 0o111) !== 0
  const unsafe = stat.isSymbolicLink() || (!stat.isFile() && !isDirectory) || (!isDirectory && stat.nlink > 1)
  if (unsafe) return { contentState: 'unsafe', reason: 'Links and special files are not followed.', canRead: false, canDownload: false, canEdit: false, canRename: false, canTrash: false }
  const edit = decide('edit')
  const move = decide('move')
  const trash = decide('trash')
  const readable = !isDirectory && decide('read').allowed
  const large = !isDirectory && stat.size > limits.textBytes
  const reason = executableFile ? 'Executable files cannot be changed through the file manager.' : isDirectory ? move.reason : edit.reason ?? move.reason
  const kind = classifyFilePath(parts, context.worlds)
  const restrictedClass = kind !== 'ordinary' && kind !== 'world-config'
  return {
    contentState: executableFile || (!edit.allowed && restrictedClass) ? 'protected' : large ? 'oversized' : isDirectory || !edit.allowed ? 'read-only' : 'editable',
    reason: reason ?? (large ? 'This file exceeds the configured text limit.' : null),
    canRead: readable,
    canDownload: !isDirectory && decide('download').allowed && stat.size <= limits.downloadBytes,
    canEdit: !isDirectory && edit.allowed && !large && !executableFile,
    canRename: move.allowed && !executableFile,
    canTrash: trash.allowed && !executableFile,
  }
}

type SafeFile = { absolute: string; stat: Awaited<ReturnType<typeof lstat>>; bytes?: Buffer }
type ServerExportEntry = { relativePath: string; absolutePath: string; stat: Awaited<ReturnType<typeof lstat>>; directory: boolean }

export type ServerExportStream = {
  stream: ZipArchive
  fileName: string
  cancel: () => void
}

export class ServerFileService {
  private readonly recoveryRoot: string
  private readonly fileAccess: ServerFileAccessService
  private readonly limits: FileLimitsService
  private readonly mutations = new Set<string>()
  private activeExports = 0

  constructor(
    private readonly db: AppDatabase,
    private readonly servers: ServerRegistry,
    private readonly processes: ServerProcessManager,
    private readonly now: () => number = Date.now,
    private readonly readMountInfo: () => Promise<string> = () => readFile('/proc/self/mountinfo', 'utf8'),
  ) {
    this.recoveryRoot = join(servers.dataDirectory, 'server-file-recoveries')
    this.fileAccess = new ServerFileAccessService(db, now, servers.managedRoot)
    this.limits = new FileLimitsService(db, now)
  }

  async list(serverId: string, path = '', actorUserId: string, inventoryVersion?: 2): Promise<ServerFileList> {
    const actor = this.fileActor(serverId, actorUserId, 'list')
    const root = await this.serverRoot(serverId)
    const parts = safeParts(path, true)
    let context = this.fileAccess.context(serverId, actorUserId)
    const limits = this.limits.get()
    const adminInventory = inventoryVersion === 2 && remoteFileScope() && actorUserId==='runtime-service' && actor==='administrator'
    const browse = (c: FileAccessContext) => adminInventory && browseNodeInventory(c, parts)
    if (!browse(context)) this.check(serverId, parts, 'list', actorUserId)
    const rowView = (child: string[], directory: boolean) => {
      if (!adminInventory || decideScopedFileAccess(context,child,'list').allowed) return undefined
      return protectedNodeView(context,child,directory)
    }
    const directory = await this.resolveExisting(root, parts, 'directory')
    const handles: Dirent[] = []
    for await (const item of boundedFileEntries(directory.absolute)) handles.push(item)
    const nameCounts = new Map<string, number>()
    for (const entry of handles) nameCounts.set(portableName(entry.name), (nameCounts.get(portableName(entry.name)) ?? 0) + 1)
    let policyTruncated = false
    const visible = handles.filter((entry) => inspectFileEntry(() => {
      try {
        if (nameCounts.get(portableName(entry.name)) !== 1) return false
        const child = safeParts([...parts, entry.name].join('/'))
        return Boolean(rowView(child,entry.isDirectory())) || decideScopedFileAccess(context, child, 'list').allowed
          && (entry.isDirectory() || actor === 'administrator' || decideScopedFileAccess(context, child, 'read').allowed || decideScopedFileAccess(context, child, 'download').allowed)
      } catch (e) { if ((e as NodeJS.ErrnoException).code==='FILE_TREE_LIMIT') policyTruncated=true; return false }
    }))
    const items: ServerFileEntry[] = []
    const entryStats = new Map<string, Awaited<ReturnType<typeof lstat>>>()
    const mounts = parseLinuxMountInfo(await this.readMountInfo().catch(() => ''))
    const rootMount = longestMountForPath(root, mounts)
    if (!rootMount) throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Filesystem boundaries could not be verified.')
    for (const entry of visible) {
      if (items.length >= MAX_DIRECTORY_ENTRIES) break
      let stat: Awaited<ReturnType<typeof lstat>>
      try { stat = await lstat(join(directory.absolute, entry.name)) } catch { continue }
      if ((actor === 'member' || remoteFileScope()) && (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())
        || (stat.isFile() && stat.nlink !== 1) || stat.dev !== directory.stat.dev
        || longestMountForPath(join(directory.absolute, entry.name), mounts)?.mountPoint !== rootMount.mountPoint)) continue
      if (actor === 'member' && stat.isFile() && !await this.memberFileSafe(join(directory.absolute, entry.name), stat, entry.name)) continue
      const childParts = [...parts, entry.name]
      entryStats.set(childParts.join('/'), stat)
      const isDirectory = stat.isDirectory() && !stat.isSymbolicLink()
      const state = inspectFileEntry(() => {
        const view = rowView(childParts,isDirectory)
        return view ? metadataState(view) : entryState(childParts,stat,isDirectory,context,limits)
      })
      const kind: ServerFileEntry['kind'] = stat.isSymbolicLink() ? 'symlink' : isDirectory ? 'folder' : stat.isFile() ? 'file' : 'unsupported'
      items.push({
        name: entry.name,
        path: childParts.join('/'),
        kind,
        sizeBytes: stat.isFile() && !stat.isSymbolicLink() ? Number(stat.size) : null,
        modifiedAt: stat.isSymbolicLink() ? null : stat.mtime.toISOString(),
        ...state,
      })
    }
    items.sort((left, right) => Number(right.kind === 'folder') - Number(left.kind === 'folder') || left.name.localeCompare(right.name))
    const breadcrumbs: ServerFileList['breadcrumbs'] = []
    let built = ''
    for (const name of parts) {
      built = built ? `${built}/${name}` : name
      breadcrumbs.push({ name, path: built })
    }
    const trashCount = this.db.select({ id: localServerFileTrash.id }).from(localServerFileTrash)
      .where(and(eq(localServerFileTrash.serverId, serverId), isNull(localServerFileTrash.restoredAt))).all().length
    context = this.fileAccess.context(serverId, actorUserId)
    if (context.actor !== actor) throw new ServerFilesError('FILE_CONFLICT', 'The account role changed. Reload the folder.')
    const currentLimits = this.limits.get()
    if (!browse(context) && !decideScopedFileAccess(context, parts, 'list').allowed) throw new ServerFilesError('FILE_PROTECTED', 'Folder access is no longer granted.')
    const filtered = items.filter((entry) => inspectFileEntry(() => {
      const child = entry.path.split('/')
      return Boolean(rowView(child,entry.kind==='folder')) || decideScopedFileAccess(context, child, 'list').allowed
        && (entry.kind === 'folder' || context.actor === 'administrator' || decideScopedFileAccess(context, child, 'read').allowed || decideScopedFileAccess(context, child, 'download').allowed)
    })).map((entry) => inspectFileEntry(() => {
      const child=entry.path.split('/'), folder=entry.kind==='folder', view=rowView(child,folder)
      return {...entry,...(view ? metadataState(view) : entryState(child,entryStats.get(entry.path)!,folder,context,currentLimits))}
    }))
    const create = decideScopedFileAccess(context, [...parts, 'new-item'], 'create')
    const upload = decideScopedFileAccess(context, [...parts, 'new-item'], 'upload')
    return { ...(adminInventory && {inventoryVersion:2 as const}), serverId, path: parts.join('/'), breadcrumbs, entries: filtered, truncated: policyTruncated || visible.length > MAX_DIRECTORY_ENTRIES,
      trashCount: context.actor === 'administrator' ? trashCount : 0, canCreate: create.allowed, canUpload: upload.allowed, mutationReason: create.reason ?? upload.reason, limits: currentLimits }
  }

  async read(serverId: string, path: string, actorUserId: string): Promise<ServerFileRead> {
    const actor = this.fileActor(serverId, actorUserId, 'read')
    const root = await this.serverRoot(serverId)
    const parts = safeParts(path)
    this.check(serverId, parts, 'read', actorUserId)
    const maxBytes = this.limits.get().textBytes
    const file = await this.openRegular(root, parts, maxBytes)
    this.check(serverId, parts, 'read', actorUserId)
    if (this.fileActor(serverId, actorUserId, 'read') !== actor) throw new ServerFilesError('FILE_CONFLICT', 'The account role changed. Reload the file.')
    if (actor === 'member') {
      const safe = file.bytes ? memberFileKind(parts.at(-1)!, file.bytes.subarray(0, 8)) : await this.memberFileSafe(file.absolute, file.stat, parts.at(-1)!)
      if (!safe || (Number(file.stat.mode) & 0o111) !== 0) throw new ServerFilesError('FILE_PROTECTED', 'This file type is available only to Administrators.')
      this.check(serverId, parts, 'read', actorUserId)
    }
    const base = { path: parts.join('/'), sizeBytes: Number(file.stat.size), modifiedAt: file.stat.mtime.toISOString() }
    if (file.stat.size > Math.min(maxBytes, this.limits.get().textBytes)) return { ...base, sha256: null, text: null, contentState: 'oversized', reason: 'This file exceeds the configured text limit.' }
    const bytes = file.bytes!
    const decoded = decodeText(bytes)
    if (decoded === null) return { ...base, sha256: null, text: null, contentState: 'binary', reason: 'This file does not contain valid UTF-8 text.' }
    const edit = decideScopedFileAccess(this.fileAccess.context(serverId, actorUserId), parts, 'edit')
    const textReason = textEditReason(decoded)
    const reason = (Number(file.stat.mode) & 0o111) !== 0 ? 'Executable files cannot be changed through the file manager.' : edit.reason ?? textReason
    return { ...base, sha256: sha256(bytes), text: decoded, contentState: reason ? 'read-only' : 'editable', reason }
  }

  async download(serverId: string, path: string, actorUserId: string): Promise<{ name: string; sizeBytes: number; stream: Readable; cancel: () => void }> {
    const actor = this.fileActor(serverId, actorUserId, 'download')
    const parts = safeParts(path)
    this.check(serverId, parts, 'download', actorUserId)
    const { release } = this.processes.acquireServerFileOperation(serverId)
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      const root = await this.serverRoot(serverId)
      const file = await this.resolveExisting(root, parts, 'file')
      if (file.stat.nlink !== 1) throw new ServerFilesError('FILE_UNSAFE', 'Hard-linked files are not opened.')
      if (file.stat.size > this.limits.get().downloadBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'This file exceeds the configured download limit.')
      this.check(serverId, parts, 'download', actorUserId)
      handle = await open(file.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
        throw new ServerFilesError('FILE_UNSAFE', 'The file could not be opened without following links.')
      })
      const opened = await handle.stat()
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== file.stat.dev || opened.ino !== file.stat.ino
        || opened.size !== file.stat.size || opened.mtimeMs !== file.stat.mtimeMs || opened.ctimeMs !== file.stat.ctimeMs) {
        throw new ServerFilesError('FILE_CONFLICT', 'The file changed while it was being opened.')
      }
      if (actor === 'member') {
        const header = Buffer.alloc(8)
        const { bytesRead } = await handle.read(header, 0, header.length, 0)
        if ((Number(opened.mode) & 0o111) !== 0 || !memberFileKind(parts.at(-1)!, header.subarray(0, bytesRead))) {
          throw new ServerFilesError('FILE_PROTECTED', 'This file type is available only to Administrators.')
        }
      }
      this.check(serverId, parts, 'download', actorUserId)
      if (opened.size > this.limits.get().downloadBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'This file exceeds the configured download limit.')
      const descriptor = handle
      let cleanupPromise: Promise<void> | undefined
      const cleanup = () => cleanupPromise ??= descriptor.close().catch(() => undefined).finally(release)
      const validate = () => {
        if (this.fileActor(serverId, actorUserId, 'download') !== actor) throw new ServerFilesError('FILE_CONFLICT', 'The account role changed during download.')
        this.check(serverId, parts, 'download', actorUserId)
        if (opened.size > this.limits.get().downloadBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'This file exceeds the configured download limit.')
      }
      const verifyIdentity = async () => {
        const [current, resolved] = await Promise.all([descriptor.stat(), this.resolveExisting(root, parts, 'file')])
        if (current.nlink !== 1 || current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size
          || current.mtimeMs !== opened.mtimeMs || current.ctimeMs !== opened.ctimeMs
          || resolved.stat.dev !== opened.dev || resolved.stat.ino !== opened.ino) {
          throw new ServerFilesError('FILE_CONFLICT', 'The file changed during the download.')
        }
      }
      const chunks = async function* () {
        try {
          let position = 0
          while (position < opened.size) {
            validate()
            const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, opened.size - position))
            const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, position)
            if (!bytesRead) throw new ServerFilesError('FILE_CONFLICT', 'The file changed during the download.')
            position += bytesRead
            if (position === opened.size) await verifyIdentity()
            validate()
            yield buffer.subarray(0, bytesRead)
          }
          if (opened.size === 0) await verifyIdentity()
          validate()
        } finally {
          await cleanup()
        }
      }
      const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: 64 * 1024 })
      const timeout = setTimeout(() => stream.destroy(new ServerFilesError('FILE_DOWNLOAD_TIMEOUT', 'The download exceeded its time limit.')), 10 * 60_000)
      timeout.unref()
      stream.on('error', () => { /* the response or caller handles stream errors */ })
      stream.once('close', () => {
        clearTimeout(timeout)
        void cleanup()
      })
      return { name: parts.at(-1)!, sizeBytes: opened.size, stream, cancel: () => stream.destroy() }
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined)
      release()
      throw error
    }
  }

  async exportZip(serverId: string, actorUserId: string): Promise<ServerExportStream> {
    if (this.fileActor(serverId, actorUserId, 'download') !== 'administrator') throw new ServerFilesError('FILE_PROTECTED', 'Server archives require an Administrator.')
    if (this.activeExports >= MAX_CONCURRENT_SERVER_EXPORTS) throw new ServerFilesError('SERVER_EXPORT_BUSY', 'Another server archive is already being prepared.')
    this.activeExports += 1
    let release: (() => void) | null = null
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      release?.()
      this.activeExports = Math.max(0, this.activeExports - 1)
    }

    try {
      release = await this.processes.acquireStoppedServerOperation(serverId)
      const root = await this.serverRoot(serverId)
      const server = this.db.select({ name: localServers.name }).from(localServers).where(eq(localServers.id, serverId)).get()
      if (!server) throw new ServerFilesError('SERVER_NOT_FOUND', 'The registered server was not found.')
      const runtime = this.db.select({ status: localServerRuntime.status }).from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
      if (runtime?.status !== 'stopped') throw new ServerFilesError('SERVER_NOT_STOPPED', 'A full server archive is available only while the server is stopped.')
      const activeAutomation = this.db.select({ id: localServerAutomationJobs.id }).from(localServerAutomationJobs)
        .where(and(eq(localServerAutomationJobs.serverId, serverId), eq(localServerAutomationJobs.status, 'running'))).get()
      if (activeAutomation) throw new ServerFilesError('SERVER_EXPORT_BUSY', 'A scheduled backup is currently running for this server.')
      const activeInstall = this.db.select({ id: serverInstallOperations.id }).from(serverInstallOperations)
        .where(and(eq(serverInstallOperations.serverId, serverId), sql`${serverInstallOperations.status} IN ('pending', 'downloading', 'validating')`)).get()
      if (activeInstall) throw new ServerFilesError('SERVER_EXPORT_BUSY', 'A server installation operation is still active.')

      const mountInfo = await this.readMountInfo().catch(() => '')
      const mounts = parseLinuxMountInfo(mountInfo)
      const rootMount = longestMountForPath(root, mounts)
      if (!rootMount) throw new ServerFilesError('SERVER_EXPORT_MOUNT_UNAVAILABLE', 'The managed server storage mount could not be verified.')
      const entries: ServerExportEntry[] = []
      let totalBytes = 0
      let excludedEntries = 0
      let visited = 0
      const rootStat = await lstat(root)

      const worlds = this.worldFolders(serverId)
      // openat-style traversal via Linux procfs: names come from a pinned verified
      // directory, and the next directory is opened relative to the same descriptor.
      const scan = async (directory: string, openPath: string, prefix: string, depth: number, expected: ServerExportEntry['stat']): Promise<void> => {
        const handle = await open(openPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const pinned = '/proc/self/fd/' + handle.fd
          const verify = async () => {
            const st = await handle.stat()
            if (!st.isDirectory() || st.dev !== expected.dev || st.ino !== expected.ino || st.ctimeMs !== expected.ctimeMs)
              throw new ServerFilesError('SERVER_EXPORT_CHANGED', 'The server folder changed during the scan.')
          }
          await verify()
          const children = await opendir(pinned)
          for await (const child of children) {
            if (depth > MAX_SERVER_EXPORT_DEPTH) throw new ServerFilesError('SERVER_EXPORT_LIMIT', 'The server folder exceeds the maximum archive depth.')
            if (++visited > MAX_SERVER_EXPORT_ENTRIES) throw new ServerFilesError('SERVER_EXPORT_LIMIT', 'The server folder exceeds the archive traversal limit.')
            const relativePath = prefix ? `${prefix}/${child.name}` : child.name
            let parts: string[]
            try { parts = safeParts(relativePath) } catch (error) {
              if (error instanceof ServerFilesError && error.code === 'FILE_PATH_PROTECTED') { excludedEntries += 1; continue }
              throw new ServerFilesError('SERVER_EXPORT_UNSAFE_PATH', 'A server folder item has a path that cannot be safely archived.')
            }
            if (!decideFileOperation(parts, 'read', 'administrator', worlds).allowed) { excludedEntries += 1; continue }
            const absolutePath = join(directory, child.name)
            const childPath = join(pinned, child.name)
            const stat = await lstat(childPath).catch(() => null)
            if (!stat) throw new ServerFilesError('SERVER_EXPORT_CHANGED', 'The server folder changed while its archive was being prepared.')
            const mount = longestMountForPath(absolutePath, mounts)
            if (!mount || mount.mountPoint !== rootMount.mountPoint || stat.dev !== rootStat.dev || stat.isSymbolicLink()) { excludedEntries += 1; continue }
            const isDirectory = stat.isDirectory()
            const isRegularFile = stat.isFile() && stat.nlink === 1
            if (!isDirectory && !isRegularFile) { excludedEntries += 1; continue }
            entries.push({ relativePath: parts.join('/'), absolutePath, stat, directory: isDirectory })
            if (isRegularFile) {
              totalBytes += stat.size
              if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_SERVER_EXPORT_BYTES) throw new ServerFilesError('SERVER_EXPORT_TOO_LARGE', 'The server folder exceeds the 256 GiB archive limit.')
            } else await scan(absolutePath, childPath, parts.join('/'), depth + 1, stat)
          }
          await verify()
        } finally { await handle.close() }
      }
      await scan(root, root, '', 1, rootStat)

      const archive = new ZipArchive({ forceZip64: true, zlib: { level: 0 } })
      const safeName = server.name.normalize('NFKC').replace(/[^\p{L}\p{N}._ -]+/gu, '-').replace(/^\.+|\.+$/g, '').trim().slice(0, 48) || 'server'
      const fileName = `${safeName}-${serverId.slice(0, 8)}.zip`
      let next = 0
      let stopped = false
      let activeSource: Readable | undefined
      const stop = (error?: Error) => {
        if (stopped) return
        stopped = true
        activeSource?.destroy()
        archive.abort()
        archive.destroy(error)
      }
      archive.on('error', () => stop())
      archive.on('close', () => { stopped = true; activeSource?.destroy(); finish() })
      archive.on('end', finish)
      const changed = () => new ServerFilesError('SERVER_EXPORT_CHANGED', 'A server file changed while its archive was being read.')
      // Archiver immediately pipes appended streams. Append only after the previous entry
      // completes, otherwise all files start reading even if the HTTP client is paused.
      const appendNext = () => {
        if (stopped) return
        activeSource = undefined
        const entry = entries[next++]
        if (!entry) {
          void archive.finalize().catch(() => stop(new ServerFilesError('SERVER_EXPORT_FAILED', 'The server archive could not be completed.')))
          return
        }
        if (entry.directory) {
          archive.append(Buffer.alloc(0), { name: `${entry.relativePath}/`, type: 'directory', date: entry.stat.mtime, mode: Number(entry.stat.mode) })
          return
        }
        const source = Readable.from((async function* () {
          const canonical = await realpath(entry.absolutePath).catch(() => '')
          if (!canonical || !within(root, canonical) || canonical !== entry.absolutePath) throw changed()
          const handle = await open(entry.absolutePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
          try {
            const check = async () => {
              const st = await handle.stat()
              if (!st.isFile() || st.dev !== entry.stat.dev || st.ino !== entry.stat.ino || st.nlink !== 1 || st.size !== entry.stat.size
                || st.mtimeMs !== entry.stat.mtimeMs || st.ctimeMs !== entry.stat.ctimeMs) throw changed()
            }
            await check()
            const size = Number(entry.stat.size) // already bounded by the export preflight
            for (let pos = 0; pos < size;) {
              const bytes = Buffer.allocUnsafe(Math.min(64 * 1024, size - pos))
              const { bytesRead } = await handle.read(bytes, 0, bytes.length, pos)
              if (!bytesRead) throw changed()
              pos += bytesRead
              yield bytes.subarray(0, bytesRead)
            }
            await check()
          } finally { await handle.close().catch(() => undefined) }
        })(), { objectMode: false, highWaterMark: 64 * 1024 })
        activeSource = source
        source.once('error', () => stop(changed()))
        archive.append(source, { name: entry.relativePath, date: entry.stat.mtime, mode: Number(entry.stat.mode), store: true })
      }
      archive.on('entry', appendNext)

      this.audit(serverId, actorUserId, 'server-export-created', { fileCount: entries.filter((entry) => !entry.directory).length, entryCount: entries.length, excludedCount: excludedEntries, totalBytes })
      const cancel = () => stop()
      setImmediate(appendNext)
      return { stream: archive, fileName, cancel }
    } catch (error) {
      finish()
      if (error instanceof ServerFilesError) throw error
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('SERVER_')) {
        throw new ServerFilesError(error.code, error.message)
      }
      throw new ServerFilesError('SERVER_EXPORT_FAILED', 'The server archive could not be prepared.')
    }
  }

  /** Admission before remote staging. Publication repeats authorization, identity, quota
   * and no-overwrite checks inside the shared mutation lock. */
  async checkUpload(serverId: string, actorUserId: string, path: string, size: number): Promise<void> {
    const parts = safeParts(path)
    this.fileActor(serverId, actorUserId, 'upload')
    this.check(serverId, parts, 'upload', actorUserId)
    if (!Number.isSafeInteger(size) || size < 0 || size > this.limits.get().uploadBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'This file exceeds the configured upload limit.')
    const parent = await this.resolveExisting(await this.serverRoot(serverId), parts.slice(0, -1), 'directory')
    await this.assertNoPortableAlias(parent.absolute, parts.at(-1)!)
    if (await pathExists(join(parent.absolute, parts.at(-1)!))) throw new ServerFilesError('FILE_ALREADY_EXISTS', 'The destination already exists.')
  }

  async upload(serverId: string, actorUserId: string, directoryPath: string, name: string, stream: AsyncIterable<Buffer | string>, truncated: () => boolean): Promise<ServerFileList> {
    return this.uploadBatch(serverId, actorUserId, directoryPath, { files: [name], directories: [] }, (async function* () {
      yield { relativePath: name, stream, truncated }
    })())
  }

  async uploadBatch(
    serverId: string,
    actorUserId: string,
    directoryPath: string,
    manifest: ServerFileUploadManifest,
    uploads: AsyncIterable<ServerFileUploadPart>,
  ): Promise<ServerFileList> {
    return this.withMutation(serverId, async () => {
      const root = await this.serverRoot(serverId)
      const baseParts = safeParts(directoryPath, true)
      this.fileActor(serverId, actorUserId, 'upload')
      this.check(serverId, baseParts, 'list', actorUserId)
      const base = await this.resolveExisting(root, baseParts, 'directory')
      if (!Array.isArray(manifest.files) || !Array.isArray(manifest.directories)
        || manifest.files.length > MAX_SERVER_FILE_UPLOAD_COUNT
        || manifest.directories.length > MAX_SERVER_FILE_UPLOAD_DIRECTORY_COUNT
        || manifest.files.some((path) => typeof path !== 'string')
        || manifest.directories.some((path) => typeof path !== 'string')) {
        throw new ServerFilesError('FILE_BATCH_LIMIT', 'The upload exceeds the file or folder count limit.')
      }
      if (manifest.files.length === 0 && manifest.directories.length === 0) throw new ServerFilesError('FILE_BATCH_EMPTY', 'Choose at least one file or folder.')

      const fileParts = manifest.files.map((path) => safeParts(path))
      const requestedDirectoryParts = manifest.directories.map((path) => safeParts(path))
      const filePaths = fileParts.map((parts) => parts.join('/'))
      const directoryPaths = new Map<string, string[]>()
      const portablePath = (value: string) => portableName(value)
      const portableDirectories = new Map<string, string>()
      const fileKeys = new Set<string>()
      for (const parts of [...fileParts, ...requestedDirectoryParts]) {
        if (baseParts.length + parts.length > MAX_SERVER_FILE_UPLOAD_PATH_DEPTH) throw new ServerFilesError('FILE_PATH_REJECTED', 'The upload folder hierarchy is deeper than the allowed limit.')
      }
      for (const parts of requestedDirectoryParts) {
        for (let depth = 1; depth <= parts.length; depth += 1) {
          const path = parts.slice(0, depth).join('/')
          const key = portablePath(path)
          const previous = portableDirectories.get(key)
          if (previous && previous !== path) throw new ServerFilesError('FILE_NAME_COLLISION', 'Folder names in this upload collide after Unicode or case normalization.')
          portableDirectories.set(key, path)
          directoryPaths.set(path, parts.slice(0, depth))
        }
      }
      for (const parts of fileParts) {
        const path = parts.join('/')
        const key = portablePath(path)
        if (fileKeys.has(key)) throw new ServerFilesError('FILE_NAME_COLLISION', `Two uploaded files use the same path: ${path}.`)
        if (portableDirectories.has(key)) throw new ServerFilesError('FILE_NAME_COLLISION', `A file and folder use the same path: ${path}.`)
        fileKeys.add(key)
        for (let depth = 1; depth < parts.length; depth += 1) {
          const folderPath = parts.slice(0, depth).join('/')
          const folderKey = portablePath(folderPath)
          const previous = portableDirectories.get(folderKey)
          if (previous && previous !== folderPath) throw new ServerFilesError('FILE_NAME_COLLISION', `Folder paths collide after Unicode or case normalization: ${folderPath}.`)
          portableDirectories.set(folderKey, folderPath)
          directoryPaths.set(folderPath, parts.slice(0, depth))
        }
      }
      for (const key of fileKeys) {
        if (portableDirectories.has(key)) throw new ServerFilesError('FILE_NAME_COLLISION', 'A file and folder use the same path after Unicode or case normalization.')
      }
      if (directoryPaths.size > MAX_SERVER_FILE_UPLOAD_DIRECTORY_COUNT) throw new ServerFilesError('FILE_BATCH_LIMIT', 'The upload exceeds the folder count limit.')
      for (const path of directoryPaths.keys()) {
        this.check(serverId, [...baseParts, ...directoryPaths.get(path)!], 'upload', actorUserId)
      }
      for (let index = 0; index < fileParts.length; index += 1) {
        this.check(serverId, [...baseParts, ...fileParts[index]!], 'upload', actorUserId)
      }

      let mountInfo: string
      try { mountInfo = await this.readMountInfo() }
      catch { throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Uploads are unavailable because filesystem boundaries could not be verified.') }
      const mounts = parseLinuxMountInfo(mountInfo)
      const rootMount = longestMountForPath(root, mounts)
      if (!rootMount) throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Uploads are unavailable because filesystem boundaries could not be verified.')
      const assertMount = async (parts: string[]) => {
        let currentInfo: string
        try { currentInfo = await this.readMountInfo() }
        catch { throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Uploads are unavailable because filesystem boundaries could not be verified.') }
        const currentMounts = parseLinuxMountInfo(currentInfo)
        const currentRootMount = longestMountForPath(root, currentMounts)
        const targetMount = longestMountForPath(join(root, ...parts), currentMounts)
        if (!currentRootMount || !targetMount) throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Uploads are unavailable because filesystem boundaries could not be verified.')
        if (targetMount.mountPoint !== currentRootMount.mountPoint) throw new ServerFilesError('FILE_MOUNT_REJECTED', 'Uploads cannot cross a nested filesystem boundary.')
      }
      await assertMount(baseParts)

      const createdDirectories: string[][] = []
      const directoryStats = new Map<string, Awaited<ReturnType<typeof lstat>>>([['', base.stat]])
      const staged: { relativePath: string; absolutePath: string; temporaryPath: string; parentParts: string[]; parentStat: Awaited<ReturnType<typeof lstat>>; sizeBytes: number; tempStat?: Awaited<ReturnType<typeof lstat>> }[] = []
      const published: { absolutePath: string; dev: number; ino: number }[] = []
      let totalBytes = 0
      let committed = false
      let currentPath: string | null = null
      let currentUploadStream: AsyncIterable<Buffer | string> | null = null
      const cleanupDirectories = async () => {
        for (const parts of [...createdDirectories].reverse()) {
          try { await rmdir(join(root, ...parts)) } catch { /* only empty directories created by this batch are removed */ }
        }
      }
      try {
        for (const [relativePath, parts] of [...directoryPaths.entries()].sort((a, b) => a[1].length - b[1].length)) {
          const fullParts = [...baseParts, ...parts]
          currentPath = relativePath
          await assertMount(fullParts)
          const absolutePath = join(root, ...fullParts)
          let stat: Awaited<ReturnType<typeof lstat>> | null = null
          try { stat = (await this.resolveExisting(root, fullParts, 'directory')).stat }
          catch (error) {
            if (!(error instanceof ServerFilesError) || error.code !== 'FILE_NOT_FOUND') throw error
          }
          if (stat) {
            directoryStats.set(relativePath, stat)
            continue
          }
          const parentParts = fullParts.slice(0, -1)
          const parentPath = parts.slice(0, -1).join('/')
          const parentStat = directoryStats.get(parentPath)
          if (!parentStat) throw new ServerFilesError('FILE_NOT_DIRECTORY', `The parent folder for “${relativePath}” is unavailable.`)
          await this.assertSameDirectory(root, parentParts, parentStat)
          this.check(serverId, fullParts, 'upload', actorUserId)
          await this.assertNoPortableAlias(join(root, ...parentParts), fullParts.at(-1)!)
          await assertMount(fullParts)
          let madeDirectory = false
          try { await mkdir(absolutePath, { mode: 0o700 }); madeDirectory = true }
          catch (error) { if (!(fsError(error) && error.code === 'EEXIST')) throw error }
          if (madeDirectory) createdDirectories.push(fullParts)
          const created = await lstat(absolutePath)
          const canonical = await realpath(absolutePath)
          if (!created.isDirectory() || created.isSymbolicLink() || created.dev !== parentStat.dev || !within(root, canonical)) throw new ServerFilesError('FILE_UNSAFE', `The upload folder “${relativePath}” is not a safe managed directory.`)
          await assertMount(fullParts)
          directoryStats.set(relativePath, created)
        }

        for (const parts of fileParts) {
          const relativePath = parts.join('/')
          const fullParts = [...baseParts, ...parts]
          currentPath = relativePath
          await assertMount(fullParts)
          const parent = await this.resolveExisting(root, fullParts.slice(0, -1), 'directory')
          await this.assertNoPortableAlias(parent.absolute, fullParts.at(-1)!)
          if (await pathExists(join(root, ...fullParts))) throw new ServerFilesError('FILE_ALREADY_EXISTS', `“${relativePath}” already exists. Files are never overwritten.`)
        }

        let index = 0
        for await (const upload of uploads) {
          if (index >= fileParts.length) throw new ServerFilesError('FILE_BATCH_MISMATCH', 'The uploaded file list does not match its manifest.')
          const parts = fileParts[index]!
          const relativePath = filePaths[index]!
          currentPath = relativePath
          currentUploadStream = upload.stream
          const actualParts = safeParts(upload.relativePath)
          if (actualParts.join('/') !== relativePath) throw new ServerFilesError('FILE_BATCH_MISMATCH', `The selected file “${relativePath}” did not match the upload manifest.`)
          const extension = extname(parts.at(-1) ?? '').toLowerCase()
          const parentParts = [...baseParts, ...parts.slice(0, -1)]
          const parentRelative = parts.slice(0, -1).join('/')
          const parentStat = directoryStats.get(parentRelative)
          if (!parentStat) throw new ServerFilesError('FILE_NOT_DIRECTORY', `The parent folder for “${relativePath}” is unavailable.`)
          await this.assertSameDirectory(root, parentParts, parentStat)
          await assertMount(parentParts)
          const parentAbsolute = join(root, ...parentParts)
          const target = join(parentAbsolute, parts.at(-1)!)
          const temporary = join(parentAbsolute, `.mms-file-${randomUUID()}.tmp`)
          const handle = await open(temporary, 'wx', 0o600)
          const record: (typeof staged)[number] = { relativePath, absolutePath: target, temporaryPath: temporary, parentParts, parentStat, sizeBytes: 0 }
          staged.push(record)
          let fileBytes = 0
          const worldConfig = classifyFilePath([...baseParts, ...parts], this.worldFolders(serverId)) === 'world-config'
          const textBuffer = isTextExtension(extension) || !extension || worldConfig ? Buffer.allocUnsafe(this.limits.get().textBytes) : null
          let header = Buffer.alloc(0)
          try {
            for await (const value of upload.stream) {
              const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
              fileBytes += chunk.byteLength
              totalBytes += chunk.byteLength
              if (header.length < 8) header = Buffer.concat([header, chunk.subarray(0, 8 - header.length)])
              if (hasExecutableHeader(header)) throw new ServerFilesError('FILE_CONTENT_REJECTED', `“${relativePath}” has an executable or archive signature. Use the dedicated workflow.`)
              const limits = this.limits.get()
              if (fileBytes > limits.uploadBytes) throw new ServerFilesError('FILE_TOO_LARGE', `“${relativePath}” exceeds the configured per-file upload limit.`)
              if (totalBytes > limits.batchBytes) throw new ServerFilesError('FILE_BATCH_LIMIT', 'The upload exceeds the configured batch limit.')
              if (textBuffer) {
                if (fileBytes > Math.min(limits.textBytes, textBuffer.length)) throw new ServerFilesError('FILE_CONTENT_REJECTED', `Text file “${relativePath}” exceeds the configured text limit.`)
                chunk.copy(textBuffer, fileBytes - chunk.length)
              }
              let offset = 0
              while (offset < chunk.byteLength) {
                const result = await handle.write(chunk, offset, chunk.byteLength - offset)
                if (result.bytesWritten <= 0) throw new ServerFilesError('FILE_WRITE_FAILED', `The file “${relativePath}” could not be staged completely.`)
                offset += result.bytesWritten
              }
            }
            if (upload.truncated()) throw new ServerFilesError('FILE_TOO_LARGE', `“${relativePath}” exceeds the upload limit.`)
            if (textBuffer) {
              const decoded = decodeText(textBuffer.subarray(0, fileBytes))
              if (decoded === null || textEditReason(decoded)) throw new ServerFilesError('FILE_CONTENT_REJECTED', `Text file “${relativePath}” must contain safe UTF-8 text.`)
            }
            await handle.sync()
          } catch (error) {
            try { for await (const chunk of upload.stream) void chunk } catch { /* interrupted upload stream */ }
            throw error
          } finally { await handle.close() }
          record.sizeBytes = fileBytes
          record.tempStat = await lstat(temporary)
          if (!record.tempStat.isFile() || record.tempStat.isSymbolicLink() || record.tempStat.nlink !== 1) throw new ServerFilesError('FILE_UNSAFE', `The staged file “${relativePath}” is not a regular unlinked file.`)
          currentUploadStream = null
          index += 1
        }
        if (index !== fileParts.length) throw new ServerFilesError('FILE_BATCH_MISMATCH', 'The uploaded file list does not match its manifest.')

        for (const record of staged) {
          currentPath = record.relativePath
          const limits = this.limits.get()
          if (record.sizeBytes > limits.uploadBytes || totalBytes > limits.batchBytes
            || ((isTextExtension(extname(record.relativePath).toLowerCase()) || !extname(record.relativePath)
              || classifyFilePath([...baseParts, ...safeParts(record.relativePath)], this.worldFolders(serverId)) === 'world-config') && record.sizeBytes > limits.textBytes)) {
            throw new ServerFilesError('FILE_TOO_LARGE', 'The upload exceeds the current configured limits.')
          }
          await assertMount(record.parentParts)
          await this.assertSameDirectory(root, record.parentParts, record.parentStat)
          this.check(serverId, [...record.parentParts, record.absolutePath.slice(record.absolutePath.lastIndexOf(sep) + 1)], 'upload', actorUserId)
          try { await link(record.temporaryPath, record.absolutePath) }
          catch (error) {
            if (fsError(error) && error.code === 'EEXIST') throw new ServerFilesError('FILE_ALREADY_EXISTS', `“${record.relativePath}” already exists. Files are never overwritten.`)
            throw error
          }
          const targetStat = await lstat(record.absolutePath)
          if (!record.tempStat || targetStat.dev !== record.tempStat.dev || targetStat.ino !== record.tempStat.ino || targetStat.nlink !== 2) throw new ServerFilesError('FILE_CONFLICT', `The destination for “${record.relativePath}” changed during upload.`)
          published.push({ absolutePath: record.absolutePath, dev: targetStat.dev, ino: targetStat.ino })
        }

        for (const record of staged) await unlink(record.temporaryPath)

        this.audit(serverId, actorUserId, 'server-file-batch-uploaded', {
          directory: baseParts.join('/'), fileCount: staged.length, directoryCount: directoryPaths.size, totalBytes,
        })
        const inventory = await this.list(serverId, baseParts.join('/'), actorUserId)
        committed = true
        return inventory
      } catch (error) {
        if (currentUploadStream) {
          try { for await (const chunk of currentUploadStream) void chunk } catch { /* interrupted upload stream */ }
          currentUploadStream = null
        }
        if (currentPath && error instanceof ServerFilesError && !error.message.includes(currentPath)) {
          throw new ServerFilesError(error.code, `Upload failed for “${currentPath}”: ${error.message}`)
        }
        if (currentPath && !(error instanceof ServerFilesError)) throw new ServerFilesError('FILE_UPLOAD_FAILED', `Upload failed for “${currentPath}”. No incomplete files were published.`)
        throw error
      } finally {
        if (!committed) {
          for (const item of [...published].reverse()) {
            try {
              const current = await lstat(item.absolutePath)
              if (current.isFile() && !current.isSymbolicLink() && current.dev === item.dev && current.ino === item.ino) await unlink(item.absolutePath)
            } catch { /* leave a changed destination untouched */ }
          }
        }
        for (const record of staged) await rm(record.temporaryPath, { force: true }).catch(() => undefined)
        if (!committed) await cleanupDirectories()
      }
    })
  }

  async create(serverId: string, actorUserId: string, path: string, kind: 'file' | 'folder', text = ''): Promise<ServerFileList> {
    return this.withMutation(serverId, async () => {
      const root = await this.serverRoot(serverId)
      const parts = safeParts(path)
      this.fileActor(serverId, actorUserId, 'create')
      this.check(serverId, parts, 'create', actorUserId)
      const parentParts = parts.slice(0, -1)
      const parent = await this.resolveExisting(root, parentParts, 'directory')
      const target = join(parent.absolute, parts.at(-1)!)
      await this.assertNoPortableAlias(parent.absolute, parts.at(-1)!)
      if (await pathExists(target)) throw new ServerFilesError('FILE_ALREADY_EXISTS', 'A file or folder with that name already exists.')
      await this.assertSameDirectory(root, parentParts, parent.stat)
      this.check(serverId, parts, 'create', actorUserId)
      if (kind === 'folder') await mkdir(target, { mode: 0o700 })
      else {
        const extension = extname(parts.at(-1)!).toLowerCase()
        if (extension && !isTextExtension(extension)) throw new ServerFilesError('FILE_TYPE_REJECTED', 'New files must use a supported text extension or have no extension.')
        if (Buffer.byteLength(text, 'utf8') > this.limits.get().textBytes) throw new ServerFilesError('FILE_CONTENT_REJECTED', 'New text files must be within the configured text limit.')
        const bytes = Buffer.from(text, 'utf8')
        if (bytes.byteLength > this.limits.get().textBytes || decodeText(bytes) === null || textEditReason(text)) throw new ServerFilesError('FILE_CONTENT_REJECTED', 'New text files must be valid UTF-8 within the configured text limit.')
        const temporary = join(parent.absolute, `.mms-file-${randomUUID()}.tmp`)
        const staged = await writeExclusiveFile(temporary, bytes, 0o600)
        try {
          await this.assertSameDirectory(root, parentParts, parent.stat)
          this.check(serverId, parts, 'create', actorUserId)
          const current = await lstat(temporary)
          if (!current.isFile() || current.dev !== staged.dev || current.ino !== staged.ino || current.nlink !== 1) throw new ServerFilesError('FILE_CONFLICT', 'The staged file changed before creation.')
          try { await link(temporary, target) }
          catch (error) {
            if (fsError(error) && error.code === 'EEXIST') throw new ServerFilesError('FILE_ALREADY_EXISTS', 'A file or folder with that name already exists.')
            throw error
          }
          const published = await lstat(target)
          if (!published.isFile() || published.dev !== staged.dev || published.ino !== staged.ino || published.nlink !== 2) {
            throw new ServerFilesError('FILE_CONFLICT', 'The created file did not preserve the staged identity.')
          }
        } finally { await removeSameFile(temporary, staged) }
      }
      this.audit(serverId, actorUserId, kind === 'folder' ? 'server-folder-created' : 'server-file-created', { path: parts.join('/') })
      return this.list(serverId, parentParts.join('/'), actorUserId)
    })
  }

  async move(serverId: string, actorUserId: string, sourcePath: string, destinationDirectory: string): Promise<ServerFileList> {
    const sourceParts = safeParts(sourcePath)
    const destinationParts = [...safeParts(destinationDirectory, true), sourceParts.at(-1)!]
    return this.moveParts(serverId, actorUserId, sourceParts, destinationParts, 'server-file-moved')
  }

  async rename(serverId: string, actorUserId: string, path: string, newName: string): Promise<ServerFileList> {
    const sourceParts = safeParts(path)
    const nameParts = safeParts(newName)
    if (nameParts.length !== 1) throw new ServerFilesError('FILE_PATH_REJECTED', 'A new name must be a single file or folder name.')
    const destinationParts = [...sourceParts.slice(0, -1), nameParts[0]!]
    return this.moveParts(serverId, actorUserId, sourceParts, destinationParts, 'server-file-renamed')
  }

  private async moveParts(serverId: string, actorUserId: string, sourceParts: string[], destinationParts: string[], action: 'server-file-moved' | 'server-file-renamed'): Promise<ServerFileList> {
    return this.withMutation(serverId, async () => {
      const root = await this.serverRoot(serverId)
      if (sourceParts.join('/') === destinationParts.join('/')) throw new ServerFilesError('FILE_PATH_REJECTED', 'Choose a different destination path.')
      this.fileActor(serverId, actorUserId, 'move')
      const operation = action === 'server-file-renamed' ? 'rename' : 'move'
      for (const parts of [sourceParts, destinationParts]) this.check(serverId, parts, operation, actorUserId)
      const source = await this.resolveExisting(root, sourceParts, 'any')
      if (source.stat.isSymbolicLink() || (!source.stat.isDirectory() && !source.stat.isFile()) || (source.stat.isFile() && source.stat.nlink > 1)) throw new ServerFilesError('FILE_UNSAFE', 'Symbolic links, special files and hard-linked files cannot be moved.')
      if (source.stat.isDirectory()) await this.assertTreeSafe(root, source.absolute, sourceParts, serverId, actorUserId, operation, destinationParts)
      else await this.assertMutableFile(source.absolute, source.stat)
      const destinationParentParts = destinationParts.slice(0, -1)
      const destinationParent = await this.resolveExisting(root, destinationParentParts, 'directory')
      const destination = join(destinationParent.absolute, destinationParts.at(-1)!)
      await this.assertNoPortableAlias(destinationParent.absolute, destinationParts.at(-1)!)
      if (await pathExists(destination)) throw new ServerFilesError('FILE_ALREADY_EXISTS', 'The destination already exists. Files are never overwritten.')
      if (source.stat.isDirectory() && destination.startsWith(source.absolute + sep)) throw new ServerFilesError('FILE_PATH_REJECTED', 'A folder cannot be moved into itself.')
      await this.assertSameDirectory(root, destinationParentParts, destinationParent.stat)
      const sourceParent = await this.resolveExisting(root, sourceParts.slice(0, -1), 'directory')
      await this.assertSameDirectory(root, sourceParts.slice(0, -1), sourceParent.stat)
      for (const parts of [sourceParts, destinationParts]) this.check(serverId, parts, operation, actorUserId)
      if (source.stat.isDirectory()) await this.assertTreeSafe(root, source.absolute, sourceParts, serverId, actorUserId, operation, destinationParts)
      this.check(serverId, sourceParts, operation, actorUserId)
      this.check(serverId, destinationParts, operation, actorUserId)
      await this.moveNoReplace(source.absolute, destination, source.stat)
      this.audit(serverId, actorUserId, action, { from: sourceParts.join('/'), to: destinationParts.join('/') })
      return this.list(serverId, sourceParts.slice(0, -1).join('/'), actorUserId)
    })
  }

  async trash(serverId: string, actorUserId: string, path: string): Promise<{ item: ServerFileTrash; inventory: ServerFileList }> {
    return this.withMutation(serverId, async () => {
      const root = await this.serverRoot(serverId)
      const parts = safeParts(path)
      this.fileActor(serverId, actorUserId, 'trash')
      this.check(serverId, parts, 'trash', actorUserId)
      const source = await this.resolveExisting(root, parts, 'any')
      if (source.stat.isSymbolicLink() || (!source.stat.isDirectory() && !source.stat.isFile()) || (source.stat.isFile() && source.stat.nlink > 1)) throw new ServerFilesError('FILE_UNSAFE', 'Symbolic links, special files and hard-linked files cannot be moved to trash.')
      if (source.stat.isDirectory()) await this.assertTreeSafe(root, source.absolute, parts, serverId, actorUserId, 'trash')
      else await this.assertMutableFile(source.absolute, source.stat)
      const parentParts = parts.slice(0, -1)
      const parent = await this.resolveExisting(root, parentParts, 'directory')
      const trashId = randomUUID()
      const trashDirectory = await this.ensureTrashDirectory(root)
      const stored = join(trashDirectory, trashId)
      await this.assertSameDirectory(root, parentParts, parent.stat)
      this.check(serverId, parts, 'trash', actorUserId)
      if (source.stat.isDirectory()) await this.assertTreeSafe(root, source.absolute, parts, serverId, actorUserId, 'trash')
      this.check(serverId, parts, 'trash', actorUserId)
      await this.moveNoReplace(source.absolute, stored, source.stat)
      const deletedAt = new Date(this.now()).toISOString()
      const kind = source.stat.isDirectory() ? 'folder' : 'file'
      const sizeBytes = kind === 'file' ? Number(source.stat.size) : null
      try {
        this.db.insert(localServerFileTrash).values({ id: trashId, serverId, actorUserId, name: parts.at(-1)!, originalPath: parts.join('/'), storedName: trashId, kind, sizeBytes, deletedAt, restoredAt: null }).run()
        this.audit(serverId, actorUserId, 'server-file-trashed', { path: parts.join('/'), kind })
      } catch (error) {
        try { await this.moveNoReplace(stored, source.absolute, await lstat(stored)) } catch { throw new ServerFilesError('FILE_ROLLBACK_FAILED', 'The trash ledger failed and the original path could not be restored automatically.') }
        throw error
      }
      return { item: { id: trashId, name: parts.at(-1)!, originalPath: parts.join('/'), kind, sizeBytes, deletedAt }, inventory: await this.list(serverId, parentParts.join('/'), actorUserId) }
    })
  }

  listTrash(serverId: string, actorUserId: string): ServerFileTrash[] {
    if (this.fileActor(serverId, actorUserId, 'restore') !== 'administrator') throw new ServerFilesError('FILE_PROTECTED', 'Trash requires an Administrator.')
    return this.db.select({ id: localServerFileTrash.id, name: localServerFileTrash.name, originalPath: localServerFileTrash.originalPath, kind: localServerFileTrash.kind, sizeBytes: localServerFileTrash.sizeBytes, deletedAt: localServerFileTrash.deletedAt })
      .from(localServerFileTrash).where(and(eq(localServerFileTrash.serverId, serverId), isNull(localServerFileTrash.restoredAt)))
      .orderBy(desc(localServerFileTrash.deletedAt)).limit(500).all()
  }

  async restoreTrash(serverId: string, actorUserId: string, id: string): Promise<ServerFileList> {
    return this.withMutation(serverId, async () => {
      const root = await this.serverRoot(serverId)
      const record = this.db.select().from(localServerFileTrash).where(and(eq(localServerFileTrash.serverId, serverId), eq(localServerFileTrash.id, id), isNull(localServerFileTrash.restoredAt))).get()
      if (!record) throw new ServerFilesError('FILE_TRASH_NOT_FOUND', 'The recoverable file item was not found.')
      const parts = safeParts(record.originalPath)
      this.fileActor(serverId, actorUserId, 'restore')
      this.check(serverId, parts, 'restore', actorUserId)
      if (record.storedName !== record.id) throw new ServerFilesError('FILE_TRASH_UNAVAILABLE', 'The recoverable copy has an unsafe name.')
      const parentParts = parts.slice(0, -1)
      const parent = await this.resolveExisting(root, parentParts, 'directory')
      const trashDirectory = await this.ensureTrashDirectory(root)
      const stored = join(trashDirectory, record.storedName)
      const storedStat = await lstat(stored).catch(() => null)
      if (!storedStat || storedStat.isSymbolicLink() || (!storedStat.isFile() && !storedStat.isDirectory())) throw new ServerFilesError('FILE_TRASH_UNAVAILABLE', 'The recoverable copy is missing or unsafe.')
      if (storedStat.isFile() && storedStat.nlink !== 1) throw new ServerFilesError('FILE_TRASH_UNAVAILABLE', 'The recoverable copy is linked.')
      if (storedStat.isDirectory()) await this.assertTreeSafe(root, stored, parts, serverId, actorUserId, 'restore')
      else await this.assertMutableFile(stored, storedStat)
      const destination = join(parent.absolute, parts.at(-1)!)
      await this.assertNoPortableAlias(parent.absolute, parts.at(-1)!)
      if (await pathExists(destination)) throw new ServerFilesError('FILE_ALREADY_EXISTS', 'The original path is occupied. Rename or move the current item before restoring.')
      await this.assertSameDirectory(root, parentParts, parent.stat)
      this.check(serverId, parts, 'restore', actorUserId)
      if (storedStat.isDirectory()) await this.assertTreeSafe(root, stored, parts, serverId, actorUserId, 'restore')
      this.check(serverId, parts, 'restore', actorUserId)
      await this.moveNoReplace(stored, destination, storedStat)
      const restoredAt = new Date(this.now()).toISOString()
      try {
        this.db.update(localServerFileTrash).set({ restoredAt }).where(and(eq(localServerFileTrash.id, id), eq(localServerFileTrash.serverId, serverId))).run()
        this.audit(serverId, actorUserId, 'server-file-restored', { path: parts.join('/') })
      } catch (error) {
        try { await this.moveNoReplace(destination, stored, await lstat(destination)) } catch { throw new ServerFilesError('FILE_ROLLBACK_FAILED', 'The restore ledger failed and the item could not be returned to trash automatically.') }
        throw error
      }
      return this.list(serverId, parentParts.join('/'), actorUserId)
    })
  }

  async writeText(serverId: string, actorUserId: string, path: string, text: string, expectedSha256: string, scope?:'member-text'): Promise<ServerFileRead> {
    if (Buffer.byteLength(text, 'utf8') > this.limits.get().textBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'Text editing is limited by the configured text limit.')
    return this.withMutation(serverId, () => this.replaceText(serverId, actorUserId, path, Buffer.from(text, 'utf8'), expectedSha256,scope), true)
  }

  async listRecoveries(serverId: string, path: string, actorUserId: string): Promise<ServerFileRecovery[]> {
    this.fileActor(serverId, actorUserId, 'edit')
    this.check(serverId, safeParts(path), 'edit', actorUserId)
    const normalized = safeParts(path).join('/')
    await this.serverRoot(serverId)
    return this.db.select({ id: localServerFileRecoveries.id, path: localServerFileRecoveries.originalPath, sizeBytes: localServerFileRecoveries.sizeBytes, sha256: localServerFileRecoveries.sha256, createdAt: localServerFileRecoveries.createdAt })
      .from(localServerFileRecoveries).where(and(eq(localServerFileRecoveries.serverId, serverId), eq(localServerFileRecoveries.originalPath, normalized)))
      .orderBy(desc(localServerFileRecoveries.createdAt)).limit(100).all()
  }

  async restoreRecovery(serverId: string, actorUserId: string, id: string, expectedCurrentSha256: string): Promise<ServerFileRead> {
    return this.withMutation(serverId, async () => {
      this.fileActor(serverId, actorUserId, 'edit')
      await this.serverRoot(serverId)
      const row = this.db.select().from(localServerFileRecoveries).where(and(eq(localServerFileRecoveries.serverId, serverId), eq(localServerFileRecoveries.id, id))).get()
      if (!row) throw new ServerFilesError('FILE_RECOVERY_NOT_FOUND', 'The private recovery copy was not found.')
      this.check(serverId, safeParts(row.originalPath), 'edit', actorUserId)
      if (row.fileName !== `${row.id}.bin`) throw new ServerFilesError('FILE_RECOVERY_UNSAFE', 'The private recovery ledger contains an unsafe filename.')
      const filePath = join(this.recoveryRoot, serverId, row.fileName)
      const backup = await readPrivateFile(filePath, FILE_LIMIT_HARD_CAPS.textBytes)
      if (sha256(backup.bytes) !== row.sha256) throw new ServerFilesError('FILE_RECOVERY_CHECKSUM_FAILED', 'The private recovery copy checksum does not match its ledger.')
      return this.replaceText(serverId, actorUserId, row.originalPath, backup.bytes, expectedCurrentSha256)
    }, true)
  }

  private async replaceText(serverId: string, actorUserId: string, path: string, nextBytes: Buffer, expectedSha256: string,scope?:'member-text'): Promise<ServerFileRead> {
    const root = await this.serverRoot(serverId)
    const parts = safeParts(path)
    this.fileActor(serverId, actorUserId, 'edit')
    this.check(serverId, parts, 'edit', actorUserId)
    const nextText = decodeText(nextBytes)
    const maxBytes = this.limits.get().textBytes
    if (nextBytes.byteLength > maxBytes || nextText === null || textEditReason(nextText)) throw new ServerFilesError('FILE_CONTENT_REJECTED', 'Only valid UTF-8 text within the configured limit can be saved.')
    const current = await this.openRegular(root, parts, maxBytes)
    if(scope==='member-text'&&(!memberTextPath.safeParse(parts.join('/')).success||(Number(current.stat.mode)&0o7111)!==0))throw new ServerFilesError('FILE_ACCESS_FORBIDDEN','Only existing non-executable shared text files can be edited.')
    if (current.stat.size > maxBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'Text editing is limited by the configured text limit.')
    await this.assertMutableFile(current.absolute, current.stat)
    const oldBytes = current.bytes!
    const currentHash = sha256(oldBytes)
    if (currentHash !== expectedSha256) throw new ServerFilesError('FILE_CONFLICT', 'The file changed since it was opened. Reload it before saving.')
    const oldText = decodeText(oldBytes)
    if (oldText === null) throw new ServerFilesError('FILE_BINARY', 'This file does not contain valid UTF-8 text.')
    if (textEditReason(oldText)) throw new ServerFilesError('FILE_CONTENT_REJECTED', textEditReason(oldText)!)
    nextBytes = Buffer.from(preserveNewlines(oldText, nextText!), 'utf8')
    if (nextBytes.byteLength > maxBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'Text editing is limited by the configured text limit.')
    const recoveryId = randomUUID()
    const createdAt = new Date(this.now()).toISOString()
    const recoveryDirectory = join(this.recoveryRoot, serverId)
    await this.ensurePrivateDirectory(recoveryDirectory, this.recoveryRoot)
    const recoveryFileName = `${recoveryId}.bin`
    await writePrivateFile(join(recoveryDirectory, recoveryFileName), oldBytes)
    this.db.insert(localServerFileRecoveries).values({ id: recoveryId, serverId, actorUserId, originalPath: parts.join('/'), fileName: recoveryFileName, sha256: currentHash, sizeBytes: oldBytes.byteLength, createdAt }).run()
    const newHash = sha256(nextBytes)
    let replacementStarted = false
    try {
      replacementStarted = true
      await this.atomicReplace(root, parts, nextBytes, Number(current.stat.mode) & 0o666, currentHash, current.stat, () => {
        this.check(serverId, parts, 'edit', actorUserId)
        if (Math.max(nextBytes.byteLength, Number(current.stat.size)) > this.limits.get().textBytes) throw new ServerFilesError('FILE_TOO_LARGE', 'The file exceeds the current configured text limit.')
      })
      const persisted = await this.openRegular(root, parts, FILE_LIMIT_HARD_CAPS.textBytes)
      if (sha256(persisted.bytes!) !== newHash) throw new ServerFilesError('FILE_VERIFY_FAILED', 'The saved text did not match its expected checksum.')
      this.audit(serverId, actorUserId, 'server-file-edited', { path: parts.join('/'), recoveryId, sha256: newHash })
    } catch (error) {
      if (replacementStarted) {
        try {
          const currentFile = await this.openRegular(root, parts, FILE_LIMIT_HARD_CAPS.textBytes)
          if (!currentFile.bytes) throw new ServerFilesError('FILE_ROLLBACK_FAILED', 'The file changed to an oversized state during recovery.')
          const currentHashAfterFailure = sha256(currentFile.bytes)
          if (currentHashAfterFailure === newHash) await this.atomicReplace(root, parts, oldBytes, Number(current.stat.mode) & 0o666, newHash, currentFile.stat)
          else if (currentHashAfterFailure !== currentHash) throw new ServerFilesError('FILE_ROLLBACK_FAILED', 'Saving failed after another writer changed the file. The private recovery copy is available.')
        } catch { throw new ServerFilesError('FILE_ROLLBACK_FAILED', 'Saving failed and the original file could not be restored automatically. A private recovery copy is available.') }
      }
      throw error
    }
    return this.read(serverId, parts.join('/'), actorUserId)
  }

  private async atomicReplace(root: string, parts: string[], bytes: Buffer, mode: number, expectedHash: string, expectedStat: Awaited<ReturnType<typeof lstat>>, authorize?: () => void): Promise<void> {
    const existing = await this.resolveExisting(root, parts, 'file')
    if (existing.stat.nlink > 1) throw new ServerFilesError('FILE_UNSAFE', 'Hard-linked files are never replaced.')
    if (existing.stat.dev !== expectedStat.dev || existing.stat.ino !== expectedStat.ino) throw new ServerFilesError('FILE_CONFLICT', 'The file identity changed before it could be saved.')
    const latest = await this.openRegular(root, parts, FILE_LIMIT_HARD_CAPS.textBytes)
    if (latest.stat.dev !== expectedStat.dev || latest.stat.ino !== expectedStat.ino || latest.stat.mode!==expectedStat.mode || sha256(latest.bytes!) !== expectedHash) throw new ServerFilesError('FILE_CONFLICT', 'The file changed before it could be saved.')
    const parentParts = parts.slice(0, -1)
    const parent = await this.resolveExisting(root, parentParts, 'directory')
    const temporary = join(parent.absolute, `.mms-file-${randomUUID()}.tmp`)
    const staged = await writeExclusiveFile(temporary, bytes, (mode & 0o666) || 0o600)
    try {
      const finalRead = await this.openRegular(root, parts, FILE_LIMIT_HARD_CAPS.textBytes)
      if (!finalRead.bytes || finalRead.stat.dev !== expectedStat.dev || finalRead.stat.ino !== expectedStat.ino || finalRead.stat.mode !== expectedStat.mode || sha256(finalRead.bytes) !== expectedHash) throw new ServerFilesError('FILE_CONFLICT', 'The file changed while the replacement was staged.')
      const before = await lstat(existing.absolute)
      if (!before.isFile() || before.isSymbolicLink() || before.dev !== existing.stat.dev || before.ino !== existing.stat.ino) throw new ServerFilesError('FILE_CONFLICT', 'The file identity changed before it could be saved.')
      await this.assertSameDirectory(root, parentParts, parent.stat)
      const currentStage = await lstat(temporary)
      if (!currentStage.isFile() || currentStage.dev !== staged.dev || currentStage.ino !== staged.ino || currentStage.nlink !== 1) throw new ServerFilesError('FILE_CONFLICT', 'The staged file changed before replacement.')
      authorize?.()
      await rename(temporary, existing.absolute)
      const directoryHandle = await open(parent.absolute, constants.O_RDONLY)
      try { await directoryHandle.sync() } finally { await directoryHandle.close() }
    } finally { await removeSameFile(temporary, staged) }
  }

  private async openRegular(root: string, parts: string[], maxBytes: number): Promise<SafeFile> {
    const file = await this.resolveExisting(root, parts, 'file')
    if (file.stat.nlink > 1) throw new ServerFilesError('FILE_UNSAFE', 'Hard-linked files are not opened.')
    if (file.stat.size > maxBytes) return { absolute: file.absolute, stat: file.stat }
    let handle
    try { handle = await open(file.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) }
    catch { throw new ServerFilesError('FILE_UNSAFE', 'The file could not be opened without following links.') }
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.dev !== file.stat.dev || opened.ino !== file.stat.ino || opened.nlink > 1) throw new ServerFilesError('FILE_CONFLICT', 'The file changed while it was being opened.')
      if (opened.size > maxBytes) return { absolute: file.absolute, stat: opened }
      const bytes = await readBoundedHandle(handle, maxBytes)
      const after = await handle.stat()
      if (after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || bytes.length !== opened.size) {
        throw new ServerFilesError('FILE_CONFLICT', 'The file changed while it was being read.')
      }
      return { absolute: file.absolute, stat: after, bytes }
    } finally { await handle.close() }
  }

  private async memberFileSafe(path: string, stat: Awaited<ReturnType<typeof lstat>>, name: string): Promise<boolean> {
    if ((Number(stat.mode) & 0o111) !== 0) return false
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null)
    if (!handle) return false
    try {
      const current = await handle.stat()
      if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino) return false
      const header = Buffer.alloc(8)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      return memberFileKind(name, header.subarray(0, bytesRead))
    } finally { await handle.close() }
  }

  private async resolveExisting(root: string, parts: string[], expected: 'file' | 'directory' | 'any'): Promise<SafeFile> {
    const absolute = join(root, ...parts)
    if (!within(root, absolute)) throw new ServerFilesError('FILE_PATH_REJECTED', 'The path leaves the managed server directory.')
    let current = root
    const rootStat = await lstat(root)
    const mounts = parseLinuxMountInfo(await this.readMountInfo().catch(() => ''))
    const rootMount = longestMountForPath(root, mounts)
    if (!rootMount) throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Filesystem boundaries could not be verified.')
    let stat = rootStat
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ServerFilesError('SERVER_DIRECTORY_UNSAFE', 'The managed server directory is unavailable or unsafe.')
    for (let index = 0; index < parts.length; index += 1) {
      await this.assertNoPortableAlias(current, parts[index]!)
      current = join(current, parts[index]!)
      try { stat = await lstat(current) } catch (error) {
        if (fsError(error) && error.code === 'ENOENT') throw new ServerFilesError('FILE_NOT_FOUND', 'The requested file or folder was not found.')
        throw error
      }
      if (stat.isSymbolicLink()) throw new ServerFilesError('FILE_UNSAFE', 'Symbolic links are not followed by the file manager.')
      if (stat.dev !== rootStat.dev || longestMountForPath(current, mounts)?.mountPoint !== rootMount.mountPoint) throw new ServerFilesError('FILE_UNSAFE', 'Mounted folders are not traversed.')
      if (index < parts.length - 1 && !stat.isDirectory()) throw new ServerFilesError('FILE_NOT_DIRECTORY', 'A parent path segment is not a directory.')
    }
    if (expected === 'file' && !stat.isFile()) throw new ServerFilesError('FILE_NOT_REGULAR', 'The requested path is not a regular file.')
    if (expected === 'directory' && !stat.isDirectory()) throw new ServerFilesError('FILE_NOT_DIRECTORY', 'The requested path is not a directory.')
    if (parts.length) {
      const canonicalParent = await realpath(dirname(absolute))
      if (!within(root, canonicalParent)) throw new ServerFilesError('FILE_PATH_REJECTED', 'The path resolves outside the managed server directory.')
    }
    return { absolute, stat }
  }

  private async assertSameDirectory(root: string, parts: string[], originalStat: Awaited<ReturnType<typeof lstat>>): Promise<void> {
    const current = await this.resolveExisting(root, parts, 'directory')
    if (current.stat.dev !== originalStat.dev || current.stat.ino !== originalStat.ino) throw new ServerFilesError('FILE_CONFLICT', 'The parent folder changed during the operation.')
  }

  private async moveNoReplace(source: string, destination: string, expectedSource: Awaited<ReturnType<typeof lstat>>): Promise<void> {
    if (expectedSource.isDirectory()) {
      try { await mkdir(destination, { mode: 0o700 }) }
      catch (error) {
        if (fsError(error) && error.code === 'EEXIST') throw new ServerFilesError('FILE_ALREADY_EXISTS', 'The destination already exists. Files are never overwritten.')
        throw error
      }
      const reservation = await lstat(destination)
      try {
        const current = await lstat(source)
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== expectedSource.dev || current.ino !== expectedSource.ino) throw new ServerFilesError('FILE_CONFLICT', 'The source folder changed during the move.')
        const target = await lstat(destination)
        if (!target.isDirectory() || target.dev !== reservation.dev || target.ino !== reservation.ino) throw new ServerFilesError('FILE_CONFLICT', 'The destination changed during the move.')
        await rename(source, destination)
      } catch (error) {
        const target = await lstat(destination).catch(() => null)
        if (target?.dev === reservation.dev && target.ino === reservation.ino) await rm(destination, { recursive: false, force: true })
        throw error
      }
      return
    }
    try {
      const current = await lstat(source)
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== expectedSource.dev || current.ino !== expectedSource.ino || current.nlink > 1) throw new ServerFilesError('FILE_CONFLICT', 'The source file changed during the move.')
      await link(source, destination)
      const moved = await lstat(destination)
      if (!moved.isFile() || moved.isSymbolicLink() || moved.dev !== expectedSource.dev || moved.ino !== expectedSource.ino) {
        await unlink(destination)
        throw new ServerFilesError('FILE_CONFLICT', 'The destination file did not preserve the source identity.')
      }
      try { await unlink(source) } catch (error) { await unlink(destination).catch(() => undefined); throw error }
    } catch (error) {
      if (fsError(error) && error.code === 'EEXIST') throw new ServerFilesError('FILE_ALREADY_EXISTS', 'The destination already exists. Files are never overwritten.')
      throw error
    }
  }

  private async serverRoot(serverId: string): Promise<string> {
    const server = this.db.select().from(localServers).where(and(eq(localServers.id, serverId), isNull(localServers.removedAt))).get()
    if (!server) throw new ServerFilesError('SERVER_NOT_FOUND', 'The registered server was not found.')
    if (server.source !== 'created' || !server.managed) throw new ServerFilesError('SERVER_NOT_PANEL_MANAGED', 'Imported folders remain read only in the server file manager.')
    const root = await realpath(this.servers.managedRoot)
    const directory = resolve(server.directory)
    if (dirname(directory) !== root || await realpath(directory).catch(() => '') !== directory) throw new ServerFilesError('SERVER_DIRECTORY_REJECTED', 'This server is not a safe direct child of the managed root.')
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ServerFilesError('SERVER_DIRECTORY_UNSAFE', 'The managed server folder is not a real directory.')
    return directory
  }

  private worldFolders(serverId: string): Set<string> {
    const row = this.db.select({ worldFolders: localServers.worldFolders }).from(localServers).where(eq(localServers.id, serverId)).get()
    const names = new Set(WORLD_NAMES)
    try {
      const values: unknown = JSON.parse(row?.worldFolders ?? '[]')
      if (Array.isArray(values)) {
        for (const value of values) {
          if (typeof value === 'string' && value.length <= 255 && !/[\\/:]/.test(portableName(value)) && !containsPathControl(value) && value !== '.' && value !== '..') names.add(portableName(value))
        }
      }
    } catch { /* malformed old registry metadata cannot broaden writable access past defaults */ }
    return names
  }

  private fileActor(serverId: string, userId: string, operation: FileOperation): FileActor {
    if(remoteFileScope() && userId==='runtime-service') return this.fileAccess.context(serverId,userId).actor
    const account = this.db.select({ role: users.role, enabled: users.enabled }).from(users).where(eq(users.id, userId)).get()
    if (!account?.enabled) throw new ServerFilesError('FILE_PROTECTED', 'File access is unavailable.')
    const permissions = new ServerAccessService(this.db).permissions(serverId, userId)
    const v2=account.role==='member'?explicitState(this.db,'local',serverId,userId):undefined
    if(v2){
      const op=fileOperationId[operation]
      if(!op||!v2.permissions.includes('server.view')||!v2.permissions.includes(op))throw new ServerFilesError('FILE_PROTECTED','This file operation is not granted.')
      return 'member'
    }
    const viewing = ['list', 'read', 'download'].includes(operation)
    if (!permissions.viewServer || !permissions.viewFiles || (!viewing && !permissions.manageFiles)) {
      throw new ServerFilesError('FILE_PROTECTED', 'This file operation is not granted.')
    }
    return account.role
  }

  private check(serverId: string, parts: string[], operation: FileOperation, actorUserId: string): void {
    const decision = decideScopedFileAccess(this.fileAccess.context(serverId, actorUserId), parts, operation)
    if (!decision.allowed) throw new ServerFilesError('FILE_PROTECTED', decision.reason ?? 'This file operation is protected.')
  }

  private async assertNoPortableAlias(parent: string, name: string): Promise<void> {
    const requested = portableName(name)
    for await (const entry of boundedFileEntries(parent)) {
      if (entry.name !== name && portableName(entry.name) === requested)
        throw new ServerFilesError('FILE_NAME_COLLISION', 'A file or folder with a case- or Unicode-equivalent name already exists.')
    }
  }

  private async ensurePrivateDirectory(path: string, root: string): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(root) !== resolve(root)) throw new ServerFilesError('PRIVATE_DIRECTORY_UNSAFE', 'The private recovery root is not a safe directory.')
    const canonicalRoot = await realpath(root)
    const canonicalPath = resolve(path)
    if (!within(canonicalRoot, canonicalPath)) throw new ServerFilesError('PRIVATE_DIRECTORY_UNSAFE', 'The private storage location leaves its allowed root.')
    const segments = relative(canonicalRoot, canonicalPath).split(sep).filter(Boolean)
    let current = canonicalRoot
    for (const segment of segments) {
      current = join(current, segment)
      try { await mkdir(current, { mode: 0o700 }) } catch (error) { if (!fsError(error) || error.code !== 'EEXIST') throw error }
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(current) !== current) throw new ServerFilesError('PRIVATE_DIRECTORY_UNSAFE', 'The private recovery location is not a safe directory.')
      await chmod(current, 0o700)
    }
  }

  private async ensureTrashDirectory(serverRoot: string): Promise<string> {
    let current = serverRoot
    for (const segment of ['.mmsmanager', 'trash', 'file-manager']) {
      current = join(current, segment)
      try { await mkdir(current, { mode: 0o700 }) } catch (error) { if (!fsError(error) || error.code !== 'EEXIST') throw error }
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(current) !== current || !within(serverRoot, current)) throw new ServerFilesError('PRIVATE_DIRECTORY_UNSAFE', 'The managed trash location is not a safe directory.')
      await chmod(current, 0o700)
    }
    return current
  }

  private async assertMutableFile(path: string, stat: Awaited<ReturnType<typeof lstat>>): Promise<void> {
    if (!stat.isFile() || stat.nlink !== 1 || (Number(stat.mode) & 0o111) !== 0) {
      throw new ServerFilesError('FILE_PROTECTED', 'Executable or linked files cannot be changed through the file manager.')
    }
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const current = await handle.stat()
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1 || (Number(current.mode) & 0o111) !== 0) {
        throw new ServerFilesError('FILE_CONFLICT', 'The file changed during the operation.')
      }
      const header = Buffer.alloc(8)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      if (hasExecutableHeader(header.subarray(0, bytesRead))) throw new ServerFilesError('FILE_PROTECTED', 'Executable or archive files cannot be changed through the file manager.')
    } finally { await handle.close() }
  }

  private async assertTreeSafe(root: string, directory: string, parts: string[], serverId: string, actorUserId: string, operation: 'move' | 'rename' | 'trash' | 'restore', destination?: string[]): Promise<void> {
    let inspected = 0
    const rootDevice = (await lstat(root)).dev
    const rootMount = longestMountForPath(root, parseLinuxMountInfo(await this.readMountInfo()))
    if (!rootMount) throw new ServerFilesError('FILE_MOUNT_CHECK_UNAVAILABLE', 'Filesystem boundaries could not be verified.')
    const visit = async (current: string, pathParts: string[], depth: number): Promise<void> => {
      if (depth > 32) throw new ServerFilesError('FILE_TREE_LIMIT', 'Folder operations are limited to 32 nested levels.')
      for await (const entry of boundedFileEntries(current)) {
        if (++inspected > 20_000) throw new ServerFilesError('FILE_TREE_LIMIT', 'Folder operations are limited to 20,000 entries.')
        const childParts = safeParts([...pathParts, entry.name].join('/'))
        this.check(serverId, childParts, operation, actorUserId)
        if (destination) this.check(serverId, [...destination, ...childParts.slice(parts.length)], operation, actorUserId)
        const child = join(current, entry.name)
        const stat = await lstat(child)
        const mount = longestMountForPath(child, parseLinuxMountInfo(await this.readMountInfo()))
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink > 1) || stat.dev !== rootDevice || mount?.mountPoint !== rootMount.mountPoint) {
          throw new ServerFilesError('FILE_UNSAFE', 'Folder operations do not follow symbolic links, special files, hard links or mounted filesystems.')
        }
        if (stat.isDirectory()) await visit(child, childParts, depth + 1)
        else await this.assertMutableFile(child, stat)
      }
    }
    await visit(directory, parts, 0)
  }

  private async withMutation<T>(serverId: string, operation: () => Promise<T>, allowRunning = false): Promise<T> {
    if (this.mutations.has(serverId)) throw new ServerFilesError('SERVER_FILE_BUSY', 'Another file operation is already in progress.')
    this.mutations.add(serverId)
    try {
      return allowRunning && !remoteFileScope()
        ? await this.processes.withServerFileMutation(serverId, operation)
        : await this.processes.withStoppedServerOperation(serverId, operation)
    }
    catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('SERVER_')) throw new ServerFilesError(error.code, error.message)
      throw error
    } finally { this.mutations.delete(serverId) }
  }

  private audit(serverId: string, actorUserId: string, action: string, details: Record<string, string | number>): void {
    const occurredAt = new Date(this.now()).toISOString()
    this.db.insert(localServerEvents).values({ serverId, actorUserId, action, outcome: 'success', occurredAt, detail: JSON.stringify(details) }).run()
    const runtime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    if (runtime?.status === 'running') this.db.update(localServerRuntime).set({ restartRequired: true, updatedAt: occurredAt }).where(eq(localServerRuntime.serverId, serverId)).run()
  }
}

function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return containsDisallowedTextControl(text) ? null : text
  } catch { return null }
}

async function readBoundedHandle(handle: Awaited<ReturnType<typeof open>>, maxBytes: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maxBytes + 1)
  let total = 0
  while (total <= maxBytes) {
    const { bytesRead } = await handle.read(buffer, total, Math.min(64 * 1024, maxBytes + 1 - total))
    if (!bytesRead) return buffer.subarray(0, total)
    total += bytesRead
  }
  throw new ServerFilesError('FILE_TOO_LARGE', 'The file exceeded its bounded read limit.')
}

function hasExecutableHeader(bytes: Buffer): boolean {
  const magic = bytes.subarray(0, 4).toString('hex')
  return bytes.subarray(0, 2).equals(Buffer.from('#!')) || bytes.subarray(0, 2).equals(Buffer.from('MZ'))
    || ['7f454c46', '0061736d', '504b0304', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'].includes(magic)
}

function memberFileKind(name: string, header: Buffer): boolean {
  const extension = extname(name).toLowerCase()
  if (hasExecutableHeader(header) || header.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) && header.subarray(3, 5).equals(Buffer.from('#!'))) return false
  if (!extension || isTextExtension(extension)) return !header.includes(0)
  const hex = header.toString('hex')
  return (extension === '.png' && hex.startsWith('89504e470d0a1a0a'))
    || (['.jpg', '.jpeg'].includes(extension) && hex.startsWith('ffd8ff'))
    || (extension === '.gif' && (hex.startsWith('474946383761') || hex.startsWith('474946383961')))
}

function isTextExtension(extension: string): boolean {
  return TEXT_EXTENSIONS.has(extension) || ['.properties', '.snbt', '.json5', '.conf', '.config'].includes(extension)
}

function newlineKinds(text: string): Set<string> {
  return new Set(text.match(/\r\n|\r|\n/g) ?? [])
}

function textEditReason(text: string): string | null {
  if (text.replace(/^\uFEFF/, '').startsWith('#!')) return 'Executable scripts cannot be edited through the file manager.'
  if (newlineKinds(text).size > 1) return 'Files with mixed line endings are read only to preserve their format.'
  return null
}

function preserveNewlines(original: string, next: string): string {
  const style = [...newlineKinds(original)][0]
  const text = original.startsWith('\uFEFF') && !next.startsWith('\uFEFF') ? `\uFEFF${next}` : next
  return style ? text.replace(/\r\n|\r|\n/g, style) : text
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) { if (fsError(error) && error.code === 'ENOENT') return false; throw error }
}

async function writePrivateFile(path: string, bytes: Buffer): Promise<void> {
  await writeExclusiveFile(path, bytes, 0o600)
}

async function writeExclusiveFile(path: string, bytes: Buffer, mode: number): Promise<Awaited<ReturnType<typeof lstat>>> {
  const handle = await open(path, 'wx', mode)
  let stat: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    try {
      stat = await handle.stat()
      await handle.writeFile(bytes)
      await handle.sync()
    } finally { await handle.close() }
    return stat
  } catch (error) {
    if (stat) await removeSameFile(path, stat)
    throw error
  }
}

async function removeSameFile(path: string, expected: Awaited<ReturnType<typeof lstat>>): Promise<void> {
  try {
    const current = await lstat(path)
    if (current.isFile() && current.dev === expected.dev && current.ino === expected.ino) await unlink(path)
  } catch { /* leave missing or changed paths untouched */ }
}

async function readPrivateFile(path: string, maxBytes: number): Promise<{ bytes: Buffer }> {
  if (await realpath(dirname(path)).catch(() => '') !== resolve(dirname(path))) throw new ServerFilesError('FILE_RECOVERY_UNSAFE', 'The private recovery directory is unsafe.')
  const stat = await lstat(path).catch(() => null)
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > maxBytes) throw new ServerFilesError('FILE_RECOVERY_UNSAFE', 'The private recovery copy is missing, linked, or too large.')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new ServerFilesError('FILE_RECOVERY_UNSAFE', 'The private recovery copy changed while it was opened.')
    const bytes = await readBoundedHandle(handle, maxBytes)
    const after = await handle.stat()
    if (after.nlink !== 1 || after.size !== opened.size || bytes.length !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new ServerFilesError('FILE_RECOVERY_UNSAFE', 'The private recovery copy changed while being read.')
    return { bytes }
  } finally { await handle.close() }
}
