import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { openDatabase } from '../db/client.js'
import { localServerBackups, localServerRuntime, localServerWorldOperations, localServers, users } from '../db/schema.js'
import { ServerRegistry } from './registry.js'
import { ServerProcessManager } from './processes.js'
import { ServerBackupService } from './backups.js'
import { ServerWorldOperations } from './world-operations.js'

describe('guarded world folder rename', () => {
  let temp: string
  let opened: Awaited<ReturnType<typeof openDatabase>>
  let registry: ServerRegistry
  let processes: ServerProcessManager
  let backups: ServerBackupService
  let server: string, admin: string, root: string
  const at = '2026-12-16T12:00:00.000Z'
  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'mmsmanager-world-operations-'))
    opened = await openDatabase({ path: join(temp, 'state.sqlite') })
    registry = new ServerRegistry(opened.db, temp, { MMSMANAGER_SERVER_ROOT: join(temp, 'servers') })
    await registry.prepare()
    processes = new ServerProcessManager(opened.db, registry)
    await processes.prepare()
    backups = new ServerBackupService(opened.db, registry, processes)
    await backups.prepare()
    server = randomUUID(); admin = randomUUID()
    root = join(registry.managedRoot, 'fixture')
    await mkdir(join(root, 'world', 'region'), { recursive: true })
    await writeFile(join(root, 'world', 'level.dat'), 'fixture-level')
    await writeFile(join(root, 'world', 'region', 'r.0.0.mca'), 'fixture-region')
    await writeFile(join(root, 'server.properties'), 'level-name=world\n')
    await opened.db.insert(users).values({ id: admin, username: 'admin', usernameKey: 'admin', displayName: 'Admin', role: 'administrator', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(localServers).values({ id: server, name: 'Fixture', directory: root, source: 'created', software: 'vanilla', version: '1.21.4', jarName: 'server.jar', minMemoryMb: 512, maxMemoryMb: 1024, eula: 'accepted', managed: true, worldFolders: '[]', createdBy: admin, createdAt: at, updatedAt: at }).run()
    await opened.db.insert(localServerRuntime).values({ serverId: server, status: 'stopped', updatedAt: at }).run()
  })
  afterEach(async () => { opened.native.close(); await rm(temp, { recursive: true, force: true }) })
  const operations = (hooks: ConstructorParameters<typeof ServerWorldOperations>[5] = {}) =>
    new ServerWorldOperations(opened.db, registry, processes, backups, Date.now, hooks)
  const renameWorld = (service: ServerWorldOperations, signal?: AbortSignal) =>
    service.renameWorld(server, admin, 'world', 'world-copy', 'RENAME world TO world-copy', signal)

  it('creates a verified full snapshot despite exclusions and retains it after rename', async () => {
    await backups.updatePolicy(server, admin, { skipUnchanged: true, exclusions: ['world/region'] })
    const result = await renameWorld(operations({ afterPrepared: async () => {
      await expect(processes.start(server, admin)).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
    } }))
    expect(await readFile(join(root, 'world-copy', 'region', 'r.0.0.mca'), 'utf8')).toBe('fixture-region')
    await expect(lstat(join(root, 'world'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(root, 'server.properties'), 'utf8')).toContain('level-name=world')
    expect(opened.db.select().from(localServerWorldOperations).get()).toMatchObject({ status: 'completed', safetyBackupId: result.safetyBackupId })
    expect(opened.db.select().from(localServers).where(eq(localServers.id, server)).get()?.worldFolders).toContain('world-copy')
    expect(opened.db.select().from(localServerBackups).where(eq(localServerBackups.id, result.safetyBackupId)).get()).toMatchObject({ origin: 'system', kind: 'pre-restore' })
    const manifest = await backups.verifyWorldSafetyLocked(server, result.safetyBackupId, 'world')
    expect(manifest.userExclusions).toEqual([])
    expect(manifest.entries.some((entry) => entry.path === 'world/region/r.0.0.mca')).toBe(true)
    await expect(backups.deleteBackup(server, result.safetyBackupId, admin, `DELETE ${result.safetyBackupId}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_CONFLICT' })
    await operations().renameWorld(server, admin, 'world-copy', 'world', 'RENAME world-copy TO world')
    expect(await readFile(join(root, 'world', 'level.dat'), 'utf8')).toBe('fixture-level')
  })

  it.each(['afterSnapshot', 'afterPrepared', 'afterMove'] as const)('rolls back after a failure at %s', async (step) => {
    const service = operations({ [step]: () => { throw new Error('injected failure') } })
    await expect(renameWorld(service)).rejects.toThrow('injected failure')
    expect(await readFile(join(root, 'world', 'level.dat'), 'utf8')).toBe('fixture-level')
    await expect(lstat(join(root, 'world-copy'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(opened.db.select().from(localServers).where(eq(localServers.id, server)).get()?.worldFolders).toBe('[]')
    expect(opened.db.select().from(localServerWorldOperations).all().every((row) => row.status === 'rolled-back')).toBe(true)
  })

  it('rejects cancellation, corrupt snapshots, stale content and unsafe links before changing the world', async () => {
    const controller = new AbortController()
    await expect(renameWorld(operations({ afterSnapshot: () => controller.abort() }), controller.signal)).rejects.toMatchObject({ code: 'WORLD_CANCELLED' })
    await expect(renameWorld(operations({ afterSnapshot: async () => {
      const row = opened.db.select().from(localServerBackups).all().at(-1)!
      await writeFile(join(temp, 'server-backups', server, row.id, 'snapshot.mmsbackup'), 'corrupt')
    } }))).rejects.toThrow()
    await expect(renameWorld(operations({ afterSnapshot: () => writeFile(join(root, 'world', 'level.dat'), 'changed') }))).rejects.toMatchObject({ code: 'WORLD_CONFLICT' })
    await symlink(join(temp, 'outside'), join(root, 'world', 'linked'))
    await expect(renameWorld(operations())).rejects.toThrow()
    expect(await readFile(join(root, 'world', 'level.dat'), 'utf8')).toBe('changed')
    await expect(lstat(join(root, 'world-copy'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires an administrator, exact confirmation and a confirmed stopped server', async () => {
    const member = randomUUID()
    await opened.db.insert(users).values({ id: member, username: 'member', usernameKey: 'member', displayName: 'Member', role: 'member', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    await expect(operations().renameWorld(server, member, 'world', 'world-copy', 'RENAME world TO world-copy')).rejects.toMatchObject({ code: 'WORLD_FORBIDDEN' })
    await expect(operations().renameWorld(server, admin, 'world', 'world-copy', 'yes')).rejects.toMatchObject({ code: 'WORLD_CONFIRMATION_REQUIRED' })
    await opened.db.update(localServerRuntime).set({ status: 'running' }).where(eq(localServerRuntime.serverId, server)).run()
    await expect(renameWorld(operations())).rejects.toMatchObject({ code: 'WORLD_NOT_STOPPED' })
    expect(opened.db.select().from(localServerBackups).all()).toHaveLength(0)
  })

  it.each(['afterPrepared', 'afterMove'] as const)('rolls back if the safety archive is damaged at %s', async (step) => {
    const service = operations({ [step]: async () => {
      const row = opened.db.select().from(localServerWorldOperations).get()!
      await writeFile(join(temp, 'server-backups', server, row.safetyBackupId, 'snapshot.mmsbackup'), 'corrupt')
    } })
    await expect(renameWorld(service)).rejects.toThrow()
    expect(await readFile(join(root, 'world', 'level.dat'), 'utf8')).toBe('fixture-level')
    await expect(lstat(join(root, 'world-copy'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(opened.db.select().from(localServerWorldOperations).get()?.status).toBe('rolled-back')
  })

  it('rolls back on cancellation after the directory moved', async () => {
    const controller = new AbortController()
    await expect(renameWorld(operations({ afterMove: () => controller.abort() }), controller.signal)).rejects.toMatchObject({ code: 'WORLD_CANCELLED' })
    expect(await readFile(join(root, 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('fixture-region')
    expect(opened.db.select().from(localServerWorldOperations).get()?.status).toBe('rolled-back')
  })

  it('recovers an interrupted rename and blocks ambiguous identities', async () => {
    const safety = await processes.withStoppedServerOperation(server, () => backups.createWorldSafetyLocked(server, admin))
    const original = await lstat(join(root, 'world'))
    const reserved = '["world","world-copy"]'
    const id = randomUUID()
    await opened.db.insert(localServerWorldOperations).values({
      id, serverId: server, safetyBackupId: safety, actorUserId: admin, sourcePath: 'world', destinationPath: 'world-copy',
      sourceDevice: String(original.dev), sourceInode: String(original.ino), previousWorldFolders: '[]', reservedWorldFolders: reserved, status: 'prepared', createdAt: at,
    }).run()
    await opened.db.update(localServers).set({ worldFolders: reserved }).where(eq(localServers.id, server)).run()
    await rename(join(root, 'world'), join(root, 'world-copy'))
    await expect(processes.start(server, admin)).rejects.toMatchObject({ code: 'SERVER_WORLD_RECOVERY_REQUIRED' })
    await operations().prepare()
    expect(await readFile(join(root, 'world', 'level.dat'), 'utf8')).toBe('fixture-level')
    expect(opened.db.select().from(localServerWorldOperations).where(eq(localServerWorldOperations.id, id)).get()?.status).toBe('rolled-back')
    await opened.db.update(localServerWorldOperations).set({ status: 'prepared' }).where(eq(localServerWorldOperations.id, id)).run()
    await mkdir(join(root, 'world-copy'))
    await operations().prepare()
    expect(opened.db.select().from(localServerWorldOperations).where(eq(localServerWorldOperations.id, id)).get()?.status).toBe('recovery-required')
    await expect(processes.start(server, admin)).rejects.toMatchObject({ code: 'SERVER_WORLD_RECOVERY_REQUIRED' })
  })
})
