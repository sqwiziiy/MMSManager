import { allowsLocalActor } from '../auth/delegation.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, readFile, realpath, rename, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import type { AppDatabase } from '../db/client.js'
import { localServerEvents, localServerRuntime, localServerWorldOperations, localServers, users } from '../db/schema.js'
import { ServerFileAccessService } from '../auth/file-access.js'
import { longestMountForPath, parseLinuxMountInfo } from '../machine/storage-volumes.js'
import type { ServerBackupService } from './backups.js'
import type { ServerProcessManager } from './processes.js'
import type { ServerRegistry } from './registry.js'

export class WorldOperationError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

type OperationRow = typeof localServerWorldOperations.$inferSelect
type SafetyManifest = Awaited<ReturnType<ServerBackupService['verifyWorldSafetyLocked']>>
type WorldHooks = { afterSnapshot?: () => void | Promise<void>; afterPrepared?: () => void | Promise<void>; afterMove?: () => void | Promise<void> }
const validSource = (name: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)
  && !['mods', 'plugins', 'config', 'libraries', 'versions', 'datapacks', 'kubejs', 'scripts', 'crafttweaker', 'serverconfig'].includes(name.toLowerCase())
const validDestination = (name: string) => /^world(?:[-_][A-Za-z0-9][A-Za-z0-9_-]{0,47})?$/i.test(name)
export function validateWorldRename(source: string, destination: string, confirmation: string): void {
  if (!validSource(source) || !validDestination(destination) || source.toLowerCase() === destination.toLowerCase()) {
    throw new WorldOperationError('WORLD_PATH_UNSAFE', 'Choose a top-level world and a new name starting with world- or world_.')
  }
  if (confirmation !== `RENAME ${source} TO ${destination}`) throw new WorldOperationError('WORLD_CONFIRMATION_REQUIRED', 'The exact world rename confirmation is required.')
}
const same = (stat: Awaited<ReturnType<typeof lstat>> | null, row: Pick<OperationRow, 'sourceDevice' | 'sourceInode'>) =>
  Boolean(stat?.isDirectory() && !stat.isSymbolicLink() && String(stat.dev) === row.sourceDevice && String(stat.ino) === row.sourceInode)
const absent = async (path: string) => {
  try { return await lstat(path) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}

/** Only top-level world directory renames are supported. Trash and restore remain blocked. */
export class ServerWorldOperations {
  private readonly access: ServerFileAccessService
  constructor(
    private readonly db: AppDatabase, private readonly servers: ServerRegistry,
    private readonly processes: ServerProcessManager, private readonly backups: ServerBackupService,
    private readonly now: () => number = Date.now, private readonly hooks: WorldHooks = {},
  ) { this.access = new ServerFileAccessService(db, now, servers.managedRoot) }

  private authorize(serverId: string, actorId: string) {
    const user = this.db.select({ role: users.role, enabled: users.enabled }).from(users).where(eq(users.id, actorId)).get()
    const server = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    const runtime = this.db.select({ status: localServerRuntime.status }).from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    if (!user?.enabled || !allowsLocalActor(this.db,serverId,actorId,'worlds.manage')) throw new WorldOperationError('WORLD_FORBIDDEN', 'World changes require an Administrator.')
    if (!server || server.removedAt || server.source !== 'created' || !server.managed || runtime?.status !== 'stopped') {
      throw new WorldOperationError('WORLD_NOT_STOPPED', 'A confirmed stopped managed server is required.')
    }
    return server
  }

  private async directory(serverId: string): Promise<string> {
    const server = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    const root = await realpath(this.servers.managedRoot)
    if (!server || server.source !== 'created' || !server.managed || server.removedAt
      || dirname(resolve(server.directory)) !== root || await realpath(server.directory).catch(() => '') !== resolve(server.directory)) {
      throw new WorldOperationError('WORLD_PATH_UNSAFE', 'The managed server directory could not be verified.')
    }
    return resolve(server.directory)
  }

  async prepare(): Promise<void> {
    const rows = this.db.select().from(localServerWorldOperations)
      .where(sql`${localServerWorldOperations.status} IN ('prepared', 'recovery-required')`).all()
    for (const row of rows) {
      let release: (() => void) | undefined
      try {
        release = await this.processes.acquireStoppedServerOperation(row.serverId, false, true)
        await this.rollback(row)
      } catch {
        this.db.update(localServerWorldOperations).set({ status: 'recovery-required' }).where(eq(localServerWorldOperations.id, row.id)).run()
      } finally { release?.() }
    }
  }

  async renameWorld(serverId: string, actorId: string, source: string, destination: string, confirmation: string, signal?: AbortSignal) {
    validateWorldRename(source, destination, confirmation)
    this.authorize(serverId, actorId)
    const release = await this.processes.acquireStoppedServerOperation(serverId)
    let prepared: OperationRow | undefined
    let verifiedManifest: SafetyManifest | undefined
    const cancelled = () => { if (signal?.aborted) throw new WorldOperationError('WORLD_CANCELLED', 'The world operation was cancelled.') }
    try {
      cancelled()
      const server = this.authorize(serverId, actorId)
      const directory = await this.directory(serverId)
      const directoryIdentity = await lstat(directory)
      const worlds = this.access.context(serverId, actorId).worlds
      if (!worlds.has(source.toLowerCase())) throw new WorldOperationError('WORLD_NOT_FOUND', 'Choose a registered world folder.')
      await this.assertDestination(directory, source, destination)
      const original = await lstat(join(directory, source))
      if (!original.isDirectory() || original.isSymbolicLink()) throw new WorldOperationError('WORLD_PATH_UNSAFE', 'The world is not a real directory.')
      const backupId = await this.backups.createWorldSafetyLocked(serverId, actorId, signal)
      await this.hooks.afterSnapshot?.()
      cancelled()
      const manifest = await this.backups.verifyWorldSafetyLocked(serverId, backupId, source)
      verifiedManifest = manifest
      if (!manifest.entries.some((entry) => entry.path === source + '/level.dat' && entry.kind === 'file')) {
        throw new WorldOperationError('WORLD_SAFETY_INCOMPLETE', 'A world with a verified level.dat is required.')
      }
      await this.verifyTree(directory, source, source, manifest, signal)
      cancelled()
      this.authorize(serverId, actorId)
      await this.assertDestination(directory, source, destination)
      const current = await lstat(join(directory, source))
      if (current.dev !== original.dev || current.ino !== original.ino) throw new WorldOperationError('WORLD_CONFLICT', 'The world directory changed after the safety snapshot.')
      let folders: unknown
      try { folders = JSON.parse(server.worldFolders) } catch { throw new WorldOperationError('WORLD_PATH_UNSAFE', 'Registered world paths are invalid.') }
      if (!Array.isArray(folders) || folders.some((item) => typeof item !== 'string')) throw new WorldOperationError('WORLD_PATH_UNSAFE', 'Registered world paths are invalid.')
      const reserved = [...new Set([...(folders as string[]), source, destination])]
      if (reserved.length > 100) throw new WorldOperationError('WORLD_PATH_UNSAFE', 'The world folder registry is full.')
      const at = new Date(this.now()).toISOString()
      const row: OperationRow = {
        id: randomUUID(), serverId, safetyBackupId: backupId, actorUserId: actorId, sourcePath: source, destinationPath: destination,
        sourceDevice: String(original.dev), sourceInode: String(original.ino), previousWorldFolders: server.worldFolders,
        reservedWorldFolders: JSON.stringify(reserved), status: 'prepared', createdAt: at, completedAt: null,
      }
      this.db.transaction((tx) => {
        const latest = tx.select({ worldFolders: localServers.worldFolders }).from(localServers).where(eq(localServers.id, serverId)).get()
        if (latest?.worldFolders !== server.worldFolders) throw new WorldOperationError('WORLD_CONFLICT', 'World registration changed during the safety snapshot.')
        tx.insert(localServerWorldOperations).values(row).run()
        tx.update(localServers).set({ worldFolders: row.reservedWorldFolders }).where(eq(localServers.id, serverId)).run()
      })
      prepared = row
      await this.hooks.afterPrepared?.()
      cancelled()
      this.authorize(serverId, actorId)
      await this.assertDestination(directory, source, destination)
      await this.verifyTree(directory, source, source, manifest, signal)
      const currentSafety = await this.backups.verifyWorldSafetyLocked(serverId, backupId, source)
      if (currentSafety.archiveSha256 !== manifest.archiveSha256) throw new WorldOperationError('WORLD_SAFETY_INVALID', 'The safety snapshot changed before the rename.')
      cancelled()
      this.authorize(serverId, actorId)
      const currentDirectory = await lstat(await this.directory(serverId))
      if (currentDirectory.dev !== directoryIdentity.dev || currentDirectory.ino !== directoryIdentity.ino) throw new WorldOperationError('WORLD_CONFLICT', 'The managed server directory changed.')
      await this.assertDestination(directory, source, destination)
      this.authorize(serverId, actorId)
      await this.moveDirectory(join(directory, source), join(directory, destination), row)
      await this.syncDirectory(directory)
      await this.hooks.afterMove?.()
      cancelled()
      this.authorize(serverId, actorId)
      await this.verifyTree(directory, destination, source, manifest, signal)
      const finalSafety = await this.backups.verifyWorldSafetyLocked(serverId, backupId, source)
      if (finalSafety.archiveSha256 !== manifest.archiveSha256) throw new WorldOperationError('WORLD_SAFETY_INVALID', 'The safety snapshot changed during the rename.')
      cancelled()
      if (!same(await lstat(join(directory, destination)), row)) throw new WorldOperationError('WORLD_CONFLICT', 'The renamed world identity changed.')
      const completedAt = new Date(this.now()).toISOString()
      this.db.transaction((tx) => {
        const latest = tx.select({ worldFolders: localServers.worldFolders }).from(localServers).where(eq(localServers.id, serverId)).get()
        if (latest?.worldFolders !== row.reservedWorldFolders) throw new WorldOperationError('WORLD_CONFLICT', 'World registration changed during the rename.')
        tx.update(localServerWorldOperations).set({ status: 'completed', completedAt }).where(eq(localServerWorldOperations.id, row.id)).run()
        tx.insert(localServerEvents).values({ serverId, actorUserId: actorId, action: 'server-world-renamed', outcome: 'success', occurredAt: completedAt,
          detail: JSON.stringify({ operationId: row.id, safetyBackupId: backupId, source, destination }) }).run()
      })
      prepared = undefined
      return { operationId: row.id, safetyBackupId: backupId, sourcePath: source, destinationPath: destination }
    } catch (error) {
      if (prepared) {
        try { await this.rollback(prepared, verifiedManifest) }
        catch {
          this.db.update(localServerWorldOperations).set({ status: 'recovery-required' }).where(eq(localServerWorldOperations.id, prepared.id)).run()
          throw new WorldOperationError('WORLD_RECOVERY_REQUIRED', 'The world rename could not be rolled back safely. Server start is blocked pending recovery.')
        }
      }
      throw error
    } finally { release() }
  }

  private async assertDestination(directory: string, source: string, destination: string) {
    const handle = await opendir(directory)
    let count = 0, found = false
    for await (const entry of handle) {
      if (++count > 250_000) throw new WorldOperationError('WORLD_PATH_UNSAFE', 'The server root exceeds the safe inspection limit.')
      if (entry.name === source) found = true
      else if ([source, destination].some((name) => entry.name.normalize('NFKC').toLowerCase() === name.normalize('NFKC').toLowerCase())) {
        throw new WorldOperationError('WORLD_CONFLICT', 'The source or destination has a conflicting name.')
      }
    }
    if (!found) throw new WorldOperationError('WORLD_NOT_FOUND', 'The world directory no longer exists.')
  }

  private async moveDirectory(source: string, destination: string, row: Pick<OperationRow, 'sourceDevice' | 'sourceInode'>) {
    await mkdir(destination, { mode: 0o700 })
    const reservation = await lstat(destination)
    try {
      const [current, target] = await Promise.all([lstat(source), lstat(destination)])
      if (!same(current, row) || !target.isDirectory() || target.isSymbolicLink() || target.dev !== reservation.dev || target.ino !== reservation.ino) {
        throw new WorldOperationError('WORLD_CONFLICT', 'A world directory changed before the rename.')
      }
      await rename(source, destination)
    } catch (error) {
      const target = await absent(destination)
      if (target?.dev === reservation.dev && target.ino === reservation.ino) await rmdir(destination).catch(() => undefined)
      throw error
    }
  }

  private async syncDirectory(directory: string) {
    const handle = await open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try { await handle.sync() } finally { await handle.close() }
  }

  private async rollback(row: OperationRow, verifiedManifest?: SafetyManifest) {
    if (!validSource(row.sourcePath) || !validDestination(row.destinationPath)) throw new Error('Invalid recovery paths.')
    const directory = await this.directory(row.serverId)
    const source = join(directory, row.sourcePath), destination = join(directory, row.destinationPath)
    const server = this.db.select({ worldFolders: localServers.worldFolders }).from(localServers).where(eq(localServers.id, row.serverId)).get()
    if (server?.worldFolders !== row.reservedWorldFolders && server?.worldFolders !== row.previousWorldFolders) throw new Error('World registration changed.')
    const [original, moved] = await Promise.all([absent(source), absent(destination)])
    if (!original && same(moved, row)) {
      const manifest = verifiedManifest ?? await this.backups.verifyWorldSafetyLocked(row.serverId, row.safetyBackupId, row.sourcePath)
      await this.verifyTree(directory, row.destinationPath, row.sourcePath, manifest)
      await this.moveDirectory(destination, source, row)
      await this.syncDirectory(directory)
    } else if (!same(original, row) || moved) throw new Error('World identities need manual review.')
    this.db.transaction((tx) => {
      tx.update(localServers).set({ worldFolders: row.previousWorldFolders }).where(eq(localServers.id, row.serverId)).run()
      const completedAt = new Date(this.now()).toISOString()
      tx.update(localServerWorldOperations).set({ status: 'rolled-back', completedAt }).where(eq(localServerWorldOperations.id, row.id)).run()
      tx.insert(localServerEvents).values({ serverId: row.serverId, actorUserId: row.actorUserId, action: 'server-world-rename-rolled-back', outcome: 'success',
        occurredAt: completedAt, detail: JSON.stringify({ operationId: row.id, safetyBackupId: row.safetyBackupId }) }).run()
    })
  }

  private async verifyTree(directory: string, currentRoot: string, manifestRoot: string, manifest: SafetyManifest, signal?: AbortSignal) {
    const expected = new Map(manifest.entries.filter((entry) => entry.path === manifestRoot || entry.path.startsWith(manifestRoot + '/')).map((entry) => [entry.path, entry]))
    if (expected.get(manifestRoot)?.kind !== 'directory') throw new WorldOperationError('WORLD_SAFETY_INCOMPLETE', 'The snapshot does not contain the world directory.')
    const mounts = parseLinuxMountInfo(await readFile('/proc/self/mountinfo', 'utf8'))
    const rootMount = longestMountForPath(directory, mounts)
    const rootStat = await lstat(directory)
    if (!rootMount) throw new WorldOperationError('WORLD_PATH_UNSAFE', 'Filesystem boundaries could not be verified.')
    const seen = new Set<string>()
    const identities = new Map<string, Awaited<ReturnType<typeof lstat>>>()
    const deadline = Date.now() + 30 * 60_000
    const check = () => {
      if (signal?.aborted) throw new WorldOperationError('WORLD_CANCELLED', 'The world operation was cancelled.')
      if (Date.now() > deadline) throw new WorldOperationError('WORLD_TIMEOUT', 'World verification exceeded its time limit.')
    }
    const visit = async (absolute: string, path: string, depth: number): Promise<void> => {
      check()
      if (depth > 64 || seen.has(path)) throw new WorldOperationError('WORLD_CONFLICT', 'The world tree exceeds safe verification limits.')
      const entry = expected.get(path)
      const stat = await lstat(absolute)
      if (!entry || stat.isSymbolicLink() || stat.dev !== rootStat.dev || longestMountForPath(absolute, mounts)?.mountPoint !== rootMount.mountPoint
        || await realpath(absolute) !== absolute) throw new WorldOperationError('WORLD_CONFLICT', 'The world tree changed or contains an unsafe entry.')
      seen.add(path)
      identities.set(absolute, stat)
      if (entry.kind === 'directory') {
        if (!stat.isDirectory()) throw new WorldOperationError('WORLD_CONFLICT', 'A world directory changed.')
        const handle = await opendir(absolute)
        for await (const child of handle) await visit(join(absolute, child.name), path + '/' + child.name, depth + 1)
      } else {
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.sizeBytes) throw new WorldOperationError('WORLD_CONFLICT', 'A world file changed.')
        const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const opened = await handle.stat()
          if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) throw new WorldOperationError('WORLD_CONFLICT', 'A world file changed.')
          const hash = createHash('sha256')
          const buffer = Buffer.allocUnsafe(128 * 1024)
          let offset = 0
          while (offset < stat.size) {
            check()
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset)
            if (!bytesRead) throw new WorldOperationError('WORLD_CONFLICT', 'A world file changed during verification.')
            hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead
          }
          const after = await handle.stat()
          if (after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
            || hash.digest('hex') !== entry.sha256) throw new WorldOperationError('WORLD_CONFLICT', 'A world file differs from its safety snapshot.')
        } finally { await handle.close() }
      }
    }
    await visit(join(directory, currentRoot), manifestRoot, 0)
    if (seen.size !== expected.size) throw new WorldOperationError('WORLD_CONFLICT', 'The world tree differs from its safety snapshot.')
    for (const [path, original] of identities) {
      check()
      const current = await lstat(path)
      if (current.dev !== original.dev || current.ino !== original.ino || current.size !== original.size
        || current.mtimeMs !== original.mtimeMs || current.ctimeMs !== original.ctimeMs) {
        throw new WorldOperationError('WORLD_CONFLICT', 'A world entry changed during verification.')
      }
    }
    const latestMounts = parseLinuxMountInfo(await readFile('/proc/self/mountinfo', 'utf8'))
    if (longestMountForPath(directory, latestMounts)?.mountPoint !== rootMount.mountPoint) throw new WorldOperationError('WORLD_CONFLICT', 'The storage mount changed.')
  }
}
