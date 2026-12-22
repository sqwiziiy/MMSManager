import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { openDatabase } from '../db/client.js'
import { backupDeletions, backupSettings, localServerEvents, localServerBackupRestores, localServerBackups, localServerRuntime, localServers, users } from '../db/schema.js'
import { ServerProcessManager } from './processes.js'
import { ServerRegistry } from './registry.js'
import { ServerBackupService, validBackupRules } from './backups.js'

const now = () => Date.parse('2026-11-24T12:00:00.000Z')

describe('managed server backup and restore', () => {
  let temp: string
  let opened: Awaited<ReturnType<typeof openDatabase>>
  let servers: ServerRegistry
  let processes: ServerProcessManager
  let service: ServerBackupService
  let serverId: string
  let actorId: string
  let serverDirectory: string

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'mmsmanager-backups-'))
    opened = await openDatabase({ path: join(temp, 'mmsmanager.sqlite') })
    servers = new ServerRegistry(opened.db, temp, { MMSMANAGER_SERVER_ROOT: join(temp, 'servers') })
    await servers.prepare()
    processes = new ServerProcessManager(opened.db, servers, now)
    await processes.prepare()
    service = new ServerBackupService(opened.db, servers, processes, now)
    await service.prepare()
    serverId = randomUUID()
    actorId = randomUUID()
    const createdAt = new Date(now()).toISOString()
    serverDirectory = join(servers.managedRoot, 'managed-fixture')
    await mkdir(serverDirectory)
    await opened.db.insert(users).values({
      id: actorId, username: `admin-${actorId.slice(0, 6)}`, usernameKey: `admin-${actorId.slice(0, 6)}`,
      displayName: 'Fixture Administrator', role: 'administrator', passwordHash: 'fixture-hash', enabled: true,
      avatarKey: null, createdAt, updatedAt: createdAt, lastLoginAt: createdAt, passwordChangedAt: createdAt,
    }).run()
    await opened.db.insert(localServers).values({
      id: serverId, name: 'Managed Fixture', directory: serverDirectory, source: 'created', software: 'vanilla', version: '1.21.4',
      jarName: 'server.jar', javaPath: '/fixture/java', javaMajor: 21, minMemoryMb: 512, maxMemoryMb: 2048,
      port: 25565, eula: 'accepted', managed: true, worldFolders: JSON.stringify(['world']), createdBy: actorId,
      createdAt, updatedAt: createdAt,
    }).run()
    await opened.db.insert(localServerRuntime).values({
      serverId, status: 'stopped', processPid: null, processStartMarker: null, processBootId: null,
      startedAt: null, updatedAt: createdAt, lastExitCode: null, errorMessage: null, restartRequired: true,
    }).run()
    await writeFile(join(serverDirectory, 'server.jar'), 'synthetic jar bytes')
    await writeFile(join(serverDirectory, 'server.properties'), 'level-name=world\nserver-port=25565\n')
    await mkdir(join(serverDirectory, 'world', 'region'), { recursive: true })
    await writeFile(join(serverDirectory, 'world', 'region', 'r.0.0.mca'), 'original-world-region-content')
    await mkdir(join(serverDirectory, '.mmsmanager', 'trash', 'file-manager'), { recursive: true, mode: 0o700 })
    await writeFile(join(serverDirectory, '.mmsmanager', 'trash', 'file-manager', 'recoverable.bin'), 'private recoverable bytes', { mode: 0o600 })
    await writeFile(join(serverDirectory, '.env'), 'SHOULD_NOT_BE_ARCHIVED=secret')
    await mkdir(join(serverDirectory, '.aws'))
    await writeFile(join(serverDirectory, '.aws', 'credentials'), 'fixture cloud secret')
    await writeFile(join(serverDirectory, 'id_ed25519'), 'fixture private key')
    await writeFile(join(serverDirectory, 'cloud-token.pem'), 'fixture private certificate key')
    await writeFile(join(serverDirectory, 'credentials.json'), 'fixture credential file')
    await writeFile(join(temp, 'outside-hardlink.dat'), 'linked-outside-data')
    await link(join(temp, 'outside-hardlink.dat'), join(serverDirectory, 'linked.dat'))
    await symlink(join(temp, 'outside-hardlink.dat'), join(serverDirectory, 'external-link.dat'))
    await writeFile(join(serverDirectory, 'mmsmanager.sqlite'), 'auth database exclusion fixture')
  })

  afterEach(async () => {
    opened.native.close()
    await rm(temp, { recursive: true, force: true })
  })

  it.each(['intent', 'quarantine', 'purged'] as const)('recovers a deletion interrupted after %s', async (step) => {
    const backup = await service.create(serverId, actorId)
    const failing = new ServerBackupService(opened.db, servers, processes, now, {
      deletionStep: (current) => { if (current === step) throw new Error('injected interruption') },
    })
    await expect(failing.deleteBackup(serverId, backup.id, actorId, `DELETE ${backup.id}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_RECOVERY_REQUIRED' })
    expect(opened.db.select().from(backupDeletions).all()).toHaveLength(1)
    expect(opened.db.select().from(localServerBackups).all()).toHaveLength(1)
    const recovered = new ServerBackupService(opened.db, servers, processes, now)
    await recovered.prepare()
    expect(opened.db.select().from(backupDeletions).all()).toHaveLength(0)
    expect((await recovered.list(serverId)).storageUsedBytes).toBe(0)
    expect(opened.db.select().from(localServerEvents).all().filter((e) => e.action === 'server-backup-delete')).toHaveLength(1)
    await recovered.prepare()
    expect(opened.db.select().from(localServerEvents).all().filter((e) => e.action === 'server-backup-delete')).toHaveLength(1)
    expect(await readFile(join(serverDirectory, 'server.jar'), 'utf8')).toBe('synthetic jar bytes')
  })

  it('recovers deletion after the requesting account was removed', async () => {
    const backup = await service.create(serverId, actorId)
    const failing = new ServerBackupService(opened.db, servers, processes, now, {
      deletionStep: () => { throw new Error('injected interruption') },
    })
    await expect(failing.deleteBackup(serverId, backup.id, actorId, `DELETE ${backup.id}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_RECOVERY_REQUIRED' })
    opened.db.delete(users).where(eq(users.id, actorId)).run()
    await service.prepare()
    expect((await service.list(serverId)).items).toHaveLength(0)
    const audit = opened.db.select().from(localServerEvents).all().find((event) => event.action === 'server-backup-delete')
    expect(audit?.actorUserId).toBeNull()
    expect(JSON.parse(audit?.detail ?? '{}')).toMatchObject({ backupId: backup.id, requestedBy: actorId })
  })

  it('retains the ledger and intent if the database rejects deletion', async () => {
    const backup = await service.create(serverId, actorId)
    opened.native.exec("CREATE TRIGGER reject_backup_delete BEFORE DELETE ON local_server_backups BEGIN SELECT RAISE(FAIL, 'injected database error'); END")
    await expect(service.deleteBackup(serverId, backup.id, actorId, `DELETE ${backup.id}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_RECOVERY_REQUIRED' })
    expect(opened.db.select().from(localServerBackups).all()).toHaveLength(1)
    expect(opened.db.select().from(backupDeletions).all()).toHaveLength(1)
    opened.native.exec('DROP TRIGGER reject_backup_delete')
    await service.prepare()
    expect((await service.list(serverId)).items).toHaveLength(0)
  })

  it('rejects foreign, busy and referenced backups and preserves partial results', async () => {
    const first = await service.create(serverId, actorId)
    const second = await service.create(serverId, actorId)
    await expect(service.deleteBackup(randomUUID(), first.id, actorId, `DELETE ${first.id}`)).rejects.toMatchObject({ code: 'SERVER_NOT_FOUND' })
    const download = await service.openDownload(serverId, first.id)
    await expect(service.deleteBackup(serverId, first.id, actorId, `DELETE ${first.id}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_CONFLICT' })
    await download.handle.close(); download.release()
    const result = await Promise.allSettled([
      service.deleteBackup(serverId, first.id, actorId, `DELETE ${first.id}`),
      service.deleteBackup(serverId, second.id, actorId, 'wrong'),
    ])
    expect(result.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect((await service.list(serverId)).items.map((b) => b.id)).toEqual([second.id])
  })

  it('refuses linked private files during deletion and resumes after safe repair', async () => {
    const backup = await service.create(serverId, actorId)
    const archive = join(temp, 'server-backups', serverId, backup.id, 'snapshot.mmsbackup')
    const { rename } = await import('node:fs/promises')
    await rename(archive, archive + '.held')
    await symlink(join(serverDirectory, 'server.jar'), archive)
    await expect(service.deleteBackup(serverId, backup.id, actorId, `DELETE ${backup.id}`)).rejects.toMatchObject({ code: 'BACKUP_UNSAFE' })
    expect(await readFile(join(serverDirectory, 'server.jar'), 'utf8')).toBe('synthetic jar bytes')
    await service.prepare()
    expect(opened.db.select().from(backupDeletions).all()).toHaveLength(1)
    await rm(archive)
    await rename(archive + '.held', archive)
    await service.prepare()
    expect((await service.list(serverId)).items).toHaveLength(0)
  })

  it('can remove corrupt or missing archives without reading or changing the server', async () => {
    const backup = await service.create(serverId, actorId)
    const archive = join(temp, 'server-backups', serverId, backup.id, 'snapshot.mmsbackup')
    await rm(archive)
    await service.deleteBackup(serverId, backup.id, actorId, `DELETE ${backup.id}`)
    expect(await readFile(join(serverDirectory, 'server.jar'), 'utf8')).toBe('synthetic jar bytes')
    expect((await service.list(serverId)).storageUsedBytes).toBe(0)
  })

  it('protects restore and software rollback references from deletion', async () => {
    const backup = await service.create(serverId, actorId)
    const safety = await service.createSafety(serverId, actorId)
    await opened.db.insert(localServerBackupRestores).values({
      id: randomUUID(), serverId, backupId: backup.id, safetyBackupId: safety.id, actorUserId: actorId,
      startedAt: new Date(now()).toISOString(), completedAt: new Date(now()).toISOString(), status: 'completed',
      stagingName: 'fixture.stage', rollbackName: 'fixture.rollback', errorCode: null,
    }).run()
    await expect(service.deleteBackup(serverId, safety.id, actorId, `DELETE ${safety.id}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_CONFLICT' })
    const software = await service.createSafety(serverId, actorId)
    await opened.db.insert(localServerEvents).values({ serverId, actorUserId: actorId, action: 'server-software-recovery-required',
      outcome: 'failure', occurredAt: new Date(now()).toISOString(), detail: JSON.stringify({ backupId: software.id }) }).run()
    await expect(service.deleteBackup(serverId, software.id, actorId, `DELETE ${software.id}`)).rejects.toMatchObject({ code: 'BACKUP_DELETE_CONFLICT' })
  })

  it('lists and deletes archived backups without using the original server directory', async () => {
    const backup = await service.create(serverId, actorId)
    await opened.db.update(localServers).set({ removedAt: new Date(now()).toISOString(), registrationDiscardedAt: new Date(now()).toISOString() }).where(eq(localServers.id, serverId)).run()
    expect(await service.inventory()).toMatchObject([{ serverId, archived: true, backup: { id: backup.id } }])
    expect(await service.inventory(1, 0, true)).toHaveLength(1)
    expect(await service.inventory(1, 0, false)).toHaveLength(0)
    expect(await service.inventory(1, 1, true)).toHaveLength(0)
    await rm(serverDirectory, { recursive: true })
    await service.deleteBackup(serverId, backup.id, actorId, `DELETE ${backup.id}`)
    expect(await service.inventory()).toHaveLength(0)
    expect(opened.db.select().from(localServers).where(eq(localServers.id, serverId)).get()?.removedAt).not.toBeNull()
  })

  it('reads legacy manifests without user rules and restores them safely', async () => {
    const backup = await service.create(serverId, actorId)
    const manifestPath = join(temp, 'server-backups', serverId, backup.id, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    delete manifest['userExclusions']
    const bytes = Buffer.from(JSON.stringify(manifest))
    await writeFile(manifestPath, bytes)
    await opened.db.update(localServerBackups).set({ manifestSizeBytes: bytes.length, manifestSha256: createHash('sha256').update(bytes).digest('hex') })
      .where(eq(localServerBackups.id, backup.id)).run()
    expect(await service.preview(serverId, backup.id)).toMatchObject({ integrityValid: true, canRestore: true })
    await service.restore(serverId, actorId, backup.id, 'RESTORE Managed Fixture')
    expect(await readFile(join(serverDirectory, 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('original-world-region-content')
  })

  it('does not skip if content changes after hashing or cancellation is requested', async () => {
    await service.create(serverId, actorId)
    const racing = new ServerBackupService(opened.db, servers, processes, now, {
      afterComparison: () => writeFile(join(serverDirectory, 'server.jar'), 'changed after hashing'),
    })
    await expect(racing.create(serverId, null, { origin: 'scheduled' })).rejects.toMatchObject({ code: 'SERVER_CHANGED_DURING_BACKUP' })
    const controller = new AbortController()
    controller.abort()
    await expect(service.create(serverId, null, { origin: 'scheduled', signal: controller.signal })).rejects.toMatchObject({ code: 'BACKUP_INTERRUPTED' })
    expect((await service.list(serverId)).items).toHaveLength(1)
  })

  it('skips only verified equal scheduled content and forces manual and safety snapshots', async () => {
    const first = await service.create(serverId, actorId)
    await expect(service.create(serverId, null, { origin: 'scheduled' })).rejects.toMatchObject({ backupId: first.id })
    expect((await service.list(serverId)).items).toHaveLength(1)
    const file = join(serverDirectory, 'server.jar')
    const original = await lstat(file)
    const originalBytes = await readFile(file)
    const changedBytes = Buffer.from(originalBytes)
    changedBytes[0] = changedBytes[0]! ^ 1
    await writeFile(file, changedBytes)
    await utimes(file, original.atime, original.mtime)
    const changed = await service.create(serverId, null, { origin: 'scheduled' })
    expect(changed.id).not.toBe(first.id)
    await service.create(serverId, actorId)
    const safety = await service.createSafety(serverId, actorId)
    expect(safety.kind).toBe('pre-restore')
    expect((await service.list(serverId)).items).toHaveLength(4)
  })

  it.each(['new', 'removed', 'renamed', 'missing', 'corrupt', 'policy'] as const)('does not skip when %s changes', async (change) => {
    const first = await service.create(serverId, actorId)
    if (change === 'new') await writeFile(join(serverDirectory, 'new.txt'), 'new')
    if (change === 'removed') await rm(join(serverDirectory, 'server.jar'))
    if (change === 'renamed') { const { rename } = await import('node:fs/promises'); await rename(join(serverDirectory, 'server.jar'), join(serverDirectory, 'renamed.jar')) }
    const archive = join(temp, 'server-backups', serverId, first.id, 'snapshot.mmsbackup')
    if (change === 'missing') await rm(archive)
    if (change === 'corrupt') await writeFile(archive, Buffer.alloc(first.archiveSizeBytes))
    if (change === 'policy') await service.updatePolicy(serverId, actorId, { skipUnchanged: true, exclusions: ['world'] })
    const next = await service.create(serverId, null, { origin: 'scheduled' })
    expect(next.id).not.toBe(first.id)
  })

  it('validates exclusions, previews scope and blocks full restore without affecting safety copies', async () => {
    expect(validBackupRules(['../world'])).toBe(false)
    expect(validBackupRules(['/world'])).toBe(false)
    expect(validBackupRules(['world', 'world/region'])).toBe(false)
    await expect(service.updatePolicy(serverId, actorId, { skipUnchanged: true, exclusions: ['external-link.dat'] })).rejects.toMatchObject({ code: 'BACKUP_POLICY_INVALID' })
    await service.updatePolicy(serverId, actorId, { skipUnchanged: false, exclusions: ['world'] })
    expect(service.getPolicy(serverId)).toEqual({ skipUnchanged: false, exclusions: ['world'] })
    expect((await service.policyPreview(serverId)).excluded).toContainEqual({ path: 'world', reason: 'user-rule' })
    const partial = await service.create(serverId, actorId)
    const preview = await service.preview(serverId, partial.id)
    expect(preview).toMatchObject({ integrityValid: true, canRestore: false })
    expect(preview.entries.some((e) => e.path.startsWith('world'))).toBe(false)
    await expect(service.restore(serverId, actorId, partial.id, 'RESTORE Managed Fixture')).rejects.toMatchObject({ code: 'RESTORE_EXCLUSIONS_CONFLICT' })
    const safety = await service.createSafety(serverId, actorId)
    expect((await service.preview(serverId, safety.id)).entries.some((e) => e.path === 'world')).toBe(true)
  })

  it('writes a private, checksummed archive and manifest while excluding links and private system files', async () => {
    const backup = await service.create(serverId, actorId)
    const folder = join(temp, 'server-backups', serverId, backup.id)
    const archiveStat = await lstat(join(folder, 'snapshot.mmsbackup'))
    const manifestStat = await lstat(join(folder, 'manifest.json'))
    expect(archiveStat.mode & 0o777).toBe(0o600)
    expect(manifestStat.mode & 0o777).toBe(0o600)
    expect(backup).toMatchObject({ kind: 'manual', fileCount: 4, excludedCount: 8 })
    const preview = await service.preview(serverId, backup.id)
    expect(preview).toMatchObject({ integrityValid: true, canRestore: true, serverStopped: true })
    expect(preview.entries.map((entry) => entry.path)).toContain('.mmsmanager/trash/file-manager/recoverable.bin')
    expect(preview.entries.some((entry) => ['.env', '.aws/credentials', 'id_ed25519', 'cloud-token.pem', 'credentials.json', 'mmsmanager.sqlite', 'linked.dat', 'external-link.dat'].includes(entry.path))).toBe(false)
    expect(preview.excludedPaths.map((entry) => entry.reason)).toEqual(expect.arrayContaining(['private-system-data', 'private-credential', 'hardlink', 'symlink']))
    expect(await service.hasWorldSnapshot(serverId, 'world')).toBe(true)
    expect(await service.hasWorldSnapshot(serverId, 'world/absent')).toBe(false)
    const download = await service.openDownload(serverId, backup.id)
    const archiveBytes = await download.handle.readFile()
    await download.handle.close()
    expect(archiveBytes.byteLength).toBe(backup.archiveSizeBytes)
    expect(archiveBytes.subarray(0, 8).toString()).toBe('MMSBACK1')
    const inventory = await service.list(serverId)
    expect(inventory.items).toHaveLength(1)
    expect(inventory.storageUsedBytes).toBe(archiveStat.size + manifestStat.size)
  })

  it('excludes abandoned software staging data while keeping file recovery data', async () => {
    const stageDirectory = join(serverDirectory, `.mmsmanager-software-stage-${randomUUID()}`)
    await mkdir(stageDirectory)
    await writeFile(join(stageDirectory, 'server.jar'), 'partial staged core')

    const backup = await service.create(serverId, actorId)
    const preview = await service.preview(serverId, backup.id)

    expect(preview.entries.some((entry) => entry.path.startsWith('.mmsmanager-software-stage-'))).toBe(false)
    expect(preview.excludedPaths.some((entry) => entry.path.startsWith('.mmsmanager-software-stage-') && entry.reason === 'private-system-data')).toBe(true)
    expect(preview.entries.map((entry) => entry.path)).toContain('.mmsmanager/trash/file-manager/recoverable.bin')
  })

  it('removes only private interrupted backup staging folders during API startup recovery', async () => {
    const parent = join(temp, 'server-backups', serverId)
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const staging = join(parent, `.${randomUUID()}.staging`)
    await mkdir(staging, { mode: 0o700 })
    await writeFile(join(staging, 'partial.archive'), 'incomplete fixture')
    await service.prepare()
    await expect(lstat(staging)).rejects.toThrow()
    expect(await readdir(parent)).toEqual([])
  })

  it('restores a verified snapshot only after typed confirmation and first creates a safety snapshot', async () => {
    const backup = await service.create(serverId, actorId)
    await writeFile(join(serverDirectory, 'world', 'region', 'r.0.0.mca'), 'newer-world-region-content')
    await writeFile(join(serverDirectory, 'added-after-backup.txt'), 'remove this on restore')
    await expect(service.restore(serverId, actorId, backup.id, 'restore')).rejects.toMatchObject({ code: 'RESTORE_CONFIRMATION_FAILED' })
    expect(opened.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId)).all()).toHaveLength(1)

    const result = await service.restore(serverId, actorId, backup.id, 'RESTORE Managed Fixture')
    expect(result).toMatchObject({ ok: true, backupId: backup.id, restoredFileCount: backup.fileCount, restoredBytes: backup.totalFileBytes, rollbackCleanupPending: false })
    expect(await readFile(join(serverDirectory, 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('original-world-region-content')
    await expect(readFile(join(serverDirectory, 'added-after-backup.txt'))).rejects.toThrow()
    expect(await readFile(join(serverDirectory, '.mmsmanager', 'trash', 'file-manager', 'recoverable.bin'), 'utf8')).toBe('private recoverable bytes')
    const snapshots = opened.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId)).all()
    expect(snapshots.map((row) => row.kind).sort()).toEqual(['manual', 'pre-restore'])
    expect(opened.db.select().from(localServerBackupRestores).where(eq(localServerBackupRestores.id, result.restoreId)).get()?.status).toBe('completed')
    expect(opened.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()?.restartRequired).toBe(false)
  })

  it('refuses a remote full restore when links or excluded credentials are missing from the safety archive', async () => {
    const backup = await service.create(serverId, actorId)
    await expect(service.restore(serverId,actorId,backup.id,'RESTORE Managed Fixture',undefined,true))
      .rejects.toMatchObject({code:'RESTORE_SAFETY_INCOMPLETE'})
    expect(await readFile(join(serverDirectory,'.env'),'utf8')).toContain('SHOULD_NOT_BE_ARCHIVED')
    expect(opened.db.select().from(localServerBackupRestores).all()).toHaveLength(0)
  })

  it('preserves an unexpected live tree while the original is parked, and recovers after explicit operator review', async () => {
    const backup=await service.create(serverId,actorId)
    const faulty = new ServerBackupService(opened.db,servers,processes,now,{beforeInstall:async()=>{
      await mkdir(serverDirectory)
      await writeFile(join(serverDirectory,'operator-note.txt'),'must not replace')
      await writeFile(join(serverDirectory,'server.properties'),'server-port=25565\n')
    }})
    await expect(faulty.restore(serverId,actorId,backup.id,'RESTORE Managed Fixture')).rejects.toMatchObject({code:'RESTORE_ROLLBACK_FAILED'})
    const intent=opened.db.select().from(localServerBackupRestores).get()!
    await service.prepare()
    expect(await readFile(join(serverDirectory,'operator-note.txt'),'utf8')).toBe('must not replace')
    expect(await readFile(join(servers.managedRoot,intent.rollbackName,'.env'),'utf8')).toContain('SHOULD_NOT_BE_ARCHIVED')
    await expect(processes.start(serverId,actorId)).rejects.toMatchObject({code:'SERVER_RESTORE_RECOVERY_REQUIRED'})
    await rename(serverDirectory,join(temp,'operator-preserved'))
    await service.prepare()
    expect(await readFile(join(serverDirectory,'.env'),'utf8')).toContain('SHOULD_NOT_BE_ARCHIVED')
    expect(opened.db.select().from(localServerBackupRestores).get()?.status).toBe('rolled-back')
    expect(await readFile(join(temp,'operator-preserved','operator-note.txt'),'utf8')).toBe('must not replace')
  })

  it('reports bytes written to the verified staging tree and retains live-only data omitted by policy on a local restore',async()=>{
    const backup=await service.create(serverId,actorId)
    const progress:number[]=[]
    await service.restore(serverId,actorId,backup.id,'RESTORE Managed Fixture',bytes=>progress.push(bytes))
    expect(progress.at(-1)).toBe(backup.totalFileBytes)
    expect(progress).toEqual([...progress].sort((a,b)=>a-b))
    const row=opened.db.select().from(localServerBackupRestores).get()!
    const keep=join(servers.managedRoot,row.rollbackName+'.retained')
    expect(await readFile(join(keep,'.env'),'utf8')).toContain('SHOULD_NOT_BE_ARCHIVED')
    await service.prepare()
    expect(await readFile(join(keep,'.env'),'utf8')).toContain('SHOULD_NOT_BE_ARCHIVED')
  })

  it('rejects checksum mismatch before restore changes the live tree', async () => {
    const backup = await service.create(serverId, actorId)
    const archivePath = join(temp, 'server-backups', serverId, backup.id, 'snapshot.mmsbackup')
    const handle = await open(archivePath, 'r+')
    try {
      const bytes = await handle.readFile()
      const offset = bytes.indexOf(Buffer.from('original-world-region-content'))
      expect(offset).toBeGreaterThan(0)
      bytes[offset] = 'X'.charCodeAt(0)
      await handle.write(bytes, 0, bytes.byteLength, 0)
      await handle.sync()
    } finally { await handle.close() }
    const preview = await service.preview(serverId, backup.id)
    expect(preview.integrityValid).toBe(false)
    expect(preview.canRestore).toBe(false)
    await expect(service.restore(serverId, actorId, backup.id, 'RESTORE Managed Fixture')).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_FAILED' })
    expect(await readFile(join(serverDirectory, 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('original-world-region-content')
    expect(opened.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId)).all()).toHaveLength(1)
  })

  it('cleans a partially written interrupted archive without creating a completed ledger row', async () => {
    const controller = new AbortController()
    await expect(service.create(serverId, actorId, {
      signal: controller.signal,
      onArchiveProgress: (written) => { if (written >= 8) controller.abort() },
    })).rejects.toMatchObject({ code: 'BACKUP_INTERRUPTED' })
    expect(opened.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId)).all()).toHaveLength(0)
    expect(await readdir(join(temp, 'server-backups', serverId))).toEqual([])
  })

  it('rolls back the original directory when the staged restore cannot be installed', async () => {
    const backup = await service.create(serverId, actorId)
    await writeFile(join(serverDirectory, 'keep-on-failure.txt'), 'current version stays')
    const faultyService = new ServerBackupService(opened.db, servers, processes, now, { beforeInstall: () => { throw new Error('fixture install failure') } })
    await faultyService.prepare()
    await expect(faultyService.restore(serverId, actorId, backup.id, 'RESTORE Managed Fixture')).rejects.toMatchObject({ code: 'RESTORE_FAILED' })
    expect(await readFile(join(serverDirectory, 'keep-on-failure.txt'), 'utf8')).toBe('current version stays')
    const restore = opened.db.select().from(localServerBackupRestores).where(eq(localServerBackupRestores.backupId, backup.id)).get()
    expect(restore?.status).toBe('rolled-back')
    expect((await faultyService.list(serverId)).items.map((item) => item.kind).sort()).toEqual(['manual', 'pre-restore'])
  })

  it('rejects running and imported servers and blocks unresolved restore recovery', async () => {
    const backup = await service.create(serverId, actorId)
    await opened.db.update(localServerRuntime).set({ status: 'running', updatedAt: new Date(now()).toISOString() }).where(eq(localServerRuntime.serverId, serverId)).run()
    expect((await service.preview(serverId, backup.id)).canRestore).toBe(false)
    await expect(service.restore(serverId, actorId, backup.id, 'RESTORE Managed Fixture')).rejects.toMatchObject({ code: 'SERVER_NOT_STOPPED' })
    await expect(service.create(serverId, actorId)).rejects.toMatchObject({ code: 'SERVER_NOT_STOPPED' })

    const importedId = randomUUID()
    const importedDirectory = join(temp, 'imported-fixture')
    await mkdir(importedDirectory)
    const createdAt = new Date(now()).toISOString()
    await opened.db.insert(localServers).values({
      id: importedId, name: 'Imported Fixture', directory: importedDirectory, source: 'imported', software: 'unknown',
      version: null, jarName: null, javaPath: null, javaMajor: null, minMemoryMb: 512, maxMemoryMb: 1024,
      port: null, eula: 'unknown', managed: false, worldFolders: '[]', createdBy: null, createdAt, updatedAt: createdAt,
    }).run()
    await expect(service.list(importedId)).rejects.toMatchObject({ code: 'SERVER_NOT_PANEL_MANAGED' })
  })

  it('persists bounded backup settings and applies archive and entry limits to manual and scheduled snapshots', async () => {
    const defaults = await service.settingsOverview()
    expect(defaults).toMatchObject({ maxArchiveBytes: 20 * 1024 ** 3, storageQuotaBytes: 100 * 1024 ** 3, maxEntries: 100_000, maxDurationMinutes: 30 })
    const base = { maxArchiveBytes: defaults.maxArchiveBytes, storageQuotaBytes: defaults.storageQuotaBytes, maxEntries: defaults.maxEntries, maxDurationMinutes: defaults.maxDurationMinutes }
    const entryLimited = await service.updateSettings({ ...base, maxEntries: 1 })
    expect(opened.db.select().from(backupSettings).get()?.maxEntries).toBe(1)
    await expect(service.create(serverId, actorId)).rejects.toMatchObject({ code: 'BACKUP_ENTRY_LIMIT' })
    await expect(service.create(serverId, actorId, { origin: 'scheduled' })).rejects.toMatchObject({ code: 'BACKUP_ENTRY_LIMIT' })

    await service.updateSettings({ maxArchiveBytes: 1024 ** 2, storageQuotaBytes: entryLimited.storageQuotaBytes, maxEntries: 100_000, maxDurationMinutes: entryLimited.maxDurationMinutes })
    await writeFile(join(serverDirectory, 'oversize-fixture.bin'), Buffer.alloc(1024 ** 2 + 32 * 1024, 7))
    await expect(service.create(serverId, actorId)).rejects.toMatchObject({ code: 'BACKUP_ARCHIVE_LIMIT' })
    await expect(service.create(serverId, actorId, { origin: 'scheduled' })).rejects.toMatchObject({ code: 'BACKUP_ARCHIVE_LIMIT' })
  })

  it('enforces the supported manifest bound and the configured operation deadline', async () => {
    const manifestLimited = new ServerBackupService(opened.db, servers, processes, now, { manifestLimitBytes: 1 })
    await manifestLimited.prepare()
    await expect(manifestLimited.create(serverId, actorId)).rejects.toMatchObject({ code: 'BACKUP_MANIFEST_LIMIT' })

    let operationTime = 0
    const timed = new ServerBackupService(opened.db, servers, processes, now, { operationClock: () => { operationTime += 30 * 60_000 + 1; return operationTime } })
    await timed.prepare()
    await expect(timed.create(serverId, actorId)).rejects.toMatchObject({ code: 'BACKUP_TIMEOUT' })
  })

  it('applies the shared quota, permits disabling it, and reports insufficient disk space', async () => {
    const baseline = await service.create(serverId, actorId)
    expect(baseline.archiveSizeBytes).toBeGreaterThan(0)
    const current = await service.settingsOverview()
    const limits = { maxArchiveBytes: current.maxArchiveBytes, storageQuotaBytes: current.storageQuotaBytes, maxEntries: current.maxEntries, maxDurationMinutes: current.maxDurationMinutes }
    await service.updateSettings({ ...limits, maxArchiveBytes: 5 * 1024 ** 2, storageQuotaBytes: 1024 ** 2 })
    await writeFile(join(serverDirectory, 'quota-fixture.bin'), Buffer.alloc(1_100_000, 8))
    await expect(service.create(serverId, actorId)).rejects.toMatchObject({ code: 'BACKUP_QUOTA_EXCEEDED' })

    const disabled = await service.updateSettings({ ...limits, maxArchiveBytes: 5 * 1024 ** 2, storageQuotaBytes: null })
    expect(disabled.storageQuotaBytes).toBeNull()
    const scheduled = await service.create(serverId, actorId, { origin: 'scheduled' })
    expect(scheduled.origin).toBe('scheduled')

    const noSpace = new ServerBackupService(opened.db, servers, processes, now, { availableBytes: async () => 0 })
    await noSpace.prepare()
    await expect(noSpace.create(serverId, actorId)).rejects.toMatchObject({ code: 'BACKUP_DISK_SPACE' })
  })
})
