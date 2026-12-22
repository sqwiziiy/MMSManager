import { afterEach, describe, expect, it } from 'vitest'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { openDatabase } from './client.js'
import { backupSettings, fileLimitSettings, localServerAutomation, localServerAutomationJobs, localServerConsoleEntries, localServerRestartJobs, localServerRestartSchedules, localServers, machineSamples, machines, serverAccessGrants, serverFileAccess, sessions, users } from './schema.js'

describe('additive database migrations', () => {
  let directory: string | null = null
  let opened: Awaited<ReturnType<typeof openDatabase>> | null = null

  afterEach(async () => {
    opened?.native.close()
    opened = null
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = null
  })

  it('adds empty remote telemetry tables without changing any prior table or row on a copy of the runtime schema', async () => {
    directory=await mkdtemp(join(tmpdir(),'mmsmanager-telemetry-migration-'))
    const previous=join(directory,'previous'),source=fileURLToPath(new URL('../../drizzle/',import.meta.url))
    await mkdir(join(previous,'meta'),{recursive:true})
    const journal=JSON.parse(await readFile(join(source,'meta','_journal.json'),'utf8')) as {entries:{tag:string;idx:number}[]}
    const entries=journal.entries.filter(e=>e.idx<=37)
    for(const e of entries)await copyFile(join(source,e.tag+'.sql'),join(previous,e.tag+'.sql'))
    await writeFile(join(previous,'meta','_journal.json'),JSON.stringify({...journal,entries}))
    opened=await openDatabase({path:join(directory,'old.sqlite'),migrationsFolder:previous})
    const node=randomUUID(),command=randomUUID()
    opened.native.prepare('INSERT INTO agent_nodes(id,name) VALUES (?,?)').run(node,'Previous node')
    opened.native.prepare('INSERT INTO remote_inventory VALUES(?,?)').run(node,'[]')
    opened.native.prepare("INSERT INTO remote_commands(id,node,session,deadline,action,status,created,key_fingerprint) VALUES(?,?,?,?,?,'unknown',?,?)").run(command,node,randomUUID(),100,'{}',1,'fixture')
    const names=(opened.native.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('sqlite_sequence','__drizzle_migrations') ORDER BY name").all() as {name:string}[]).map(r=>r.name)
    const snapshot=(db:Database.Database)=>Object.fromEntries(names.map(name=>[name,db.prepare('SELECT * FROM "'+name+'"').all()]))
    const before=snapshot(opened.native),copy=join(directory,'upgrade.sqlite')
    await opened.native.backup(copy);opened.native.close();opened=null
    opened=await openDatabase({path:copy})
    expect(snapshot(opened.native)).toEqual(before)
    expect(opened.native.prepare('SELECT count(*) n FROM remote_telemetry_minutes').get()).toEqual({n:0})
    expect(opened.native.pragma('foreign_key_check')).toEqual([])
    expect(opened.native.pragma('integrity_check',{simple:true})).toBe('ok')
    const backups=(await readdir(directory)).filter(x=>x.startsWith('upgrade.sqlite.pre-migration-')&&x.endsWith('.backup'))
    expect(backups).toHaveLength(1);expect((await lstat(join(directory,backups[0]!))).mode&0o777).toBe(0o600)
  })

  it('adds local ownership on a copy of the last world-trash schema without rewriting registrations or journal rows', async () => {
    directory = await mkdtemp(join(tmpdir(), 'mmsmanager-provider-migration-'))
    const migrations = join(directory, 'previous')
    await mkdir(join(migrations, 'meta'), { recursive: true })
    const source = fileURLToPath(new URL('../../drizzle/', import.meta.url))
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as { entries: { idx: number; tag: string }[] }
    const entries = journal.entries.filter(entry => entry.idx <= 34)
    for (const { tag } of entries) await copyFile(join(source, tag + '.sql'), join(migrations, tag + '.sql'))
    await writeFile(join(migrations, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
    const path = join(directory, 'copy.sqlite')
    opened = await openDatabase({ path: join(directory, 'previous.sqlite'), migrationsFolder: migrations })
    const at = '2026-12-17T22:00:00Z', server = randomUUID(), archive = randomUUID(), item = randomUUID()
    const insert = opened.native.prepare(`INSERT INTO local_servers (id,name,directory,source,software,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at,removed_at)
      VALUES (?, ?, ?, ?, 'vanilla', 512, 1024, 'accepted', ?, '["world-extra"]', ?, ?, ?)`)
    insert.run(server, 'Managed', '/fixture/a', 'created', 1, at, at, null)
    insert.run(randomUUID(), 'Imported', '/fixture/b', 'imported', 0, at, at, null)
    insert.run(randomUUID(), 'Archived', '/fixture/c', 'created', 1, at, at, at)
    opened.native.prepare(`INSERT INTO local_server_backups (id,server_id,kind,directory_name,created_at,archive_size_bytes,manifest_size_bytes,
      world_paths_json,archive_sha256,manifest_sha256,entry_count,file_count,total_file_bytes,excluded_count)
      VALUES (?,?,'pre-restore','fixture',?,3,4,'[]',?,?,1,1,3,0)`).run(archive, server, at, 'a'.repeat(64), 'b'.repeat(64))
    opened.native.prepare(`INSERT INTO world_trash (id,server_id,safety_backup_id,name,destination,size_bytes,created_at,can_rename,
      digest,server_identity,source_identity,storage_identity,stage_identity,holding_identity,copy_identity,phase,pending)
      VALUES (?,?,?,'world-extra','world-extra',3,?,1,'digest','s','r','t','','','','move-copy',1)`).run(item, server, archive, at)
    const previous = opened.native.prepare('SELECT * FROM local_servers ORDER BY id').all()
    const intent = opened.native.prepare('SELECT * FROM world_trash').all()
    await opened.native.backup(path)
    opened.native.close(); opened = null

    opened = await openDatabase({ path })
    expect(opened.native.prepare('SELECT * FROM local_servers ORDER BY id').all()).toEqual(previous.map(row => ({ ...(row as object), provider_id: 'local' })))
    expect(opened.native.prepare('SELECT * FROM world_trash').all()).toEqual(intent)
    expect(opened.native.pragma('foreign_key_check')).toEqual([])
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(() => opened!.native.prepare("UPDATE local_servers SET provider_id='unknown' WHERE id=?").run(server)).toThrow(/local_servers_provider_check/)
    const receipts = async () => (await readdir(directory!)).filter(file => file.startsWith('copy.sqlite.pre-migration-') && file.endsWith('.backup'))
    expect(await receipts()).toHaveLength(1)
    opened.native.close(); opened = await openDatabase({ path })
    expect(await receipts()).toHaveLength(1)
  })

  it('upgrades an R6 fixture and preserves older console lines as legacy history', async () => {
    directory = await mkdtemp(join(tmpdir(), 'mmsmanager-migrations-'))
    const preAccessMigrations = join(directory, 'pre-access-migrations')
    await mkdir(join(preAccessMigrations, 'meta'), { recursive: true })
    const source = fileURLToPath(new URL('../../drizzle/', import.meta.url))
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as { version: string; dialect: string; entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> }
    const preAccessEntries = journal.entries.filter((entry) => entry.idx <= 15)
    for (const entry of preAccessEntries) await copyFile(join(source, `${entry.tag}.sql`), join(preAccessMigrations, `${entry.tag}.sql`))
    await writeFile(join(preAccessMigrations, 'meta', '_journal.json'), JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: preAccessEntries }, null, 2))

    const databasePath = join(directory, 'state.sqlite')
    opened = await openDatabase({ path: databasePath, migrationsFolder: preAccessMigrations })
    const userId = randomUUID()
    const memberId = randomUUID()
    const serverId = randomUUID()
    const at = '2026-11-24T10:00:00.000Z'
    const insertLegacyUser = opened.native.prepare('INSERT INTO users (id, username, username_key, display_name, role, password_hash, enabled, avatar_key, created_at, updated_at, last_login_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, ?)')
    insertLegacyUser.run(userId, 'migration-admin', 'migration-admin', 'Migration Admin', 'administrator', 'fixture-only-preserved-hash', at, at, at)
    insertLegacyUser.run(memberId, 'migration-member', 'migration-member', 'Migration Member', 'member', 'fixture-only-member-hash', at, at, at)
    opened.native.prepare('INSERT INTO user_preferences (user_id, compact_navigation, default_landing, updated_at) VALUES (?, 1, ?, ?)').run(userId, 'machine', at)
    await opened.db.insert(machines).values({ id: 'local', hostname: 'fixture-host', platform: 'linux', architecture: 'x64', source: 'local', firstSeenAt: at, lastSeenAt: at })
    await opened.db.insert(machineSamples).values({ machineId: 'local', collectedAt: at, minuteStart: at, localDate: '2026-11-24', timeZone: 'Europe/Paris', cpuPercent: 12.5, coreCount: 4, loadOne: 0.5, loadFive: 0.4, loadFifteen: 0.3, memoryUsedBytes: 1024, memoryAvailableBytes: 3072, memoryTotalBytes: 4096, swapUsedBytes: 0, swapTotalBytes: 0, storageDevice: '/fixture', storageMount: '/fixture', storageUsedBytes: 100, storageAvailableBytes: 900, storageTotalBytes: 1000, networkInterface: 'fixture0', networkRxBytesPerSecond: 1, networkTxBytesPerSecond: 2, networkRxTransferredBytes: 100, networkTxTransferredBytes: 200, sampleStatus: 'complete', unavailableFields: '[]', source: 'fixture' })
    opened.native.prepare('INSERT INTO local_servers (id, name, directory, source, software, version, jar_name, java_path, java_major, required_java_major, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(serverId, 'Legacy console fixture', '/fixture/legacy-console', 'created', 'vanilla', '1.21.4', 'server.jar', '/fixture/java', 21, 21, 512, 1024, 'accepted', 1, '[]', userId, at, at)
    opened.native.prepare('INSERT INTO local_server_console_entries (server_id, occurred_at, source, severity, message) VALUES (?, ?, ?, ?, ?)').run(serverId, at, 'stdout', 'info', 'Preserved legacy console fixture')
    opened.native.close()
    opened = null

    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.db.select().from(backupSettings).get()).toMatchObject({ id: 1, maxArchiveBytes: 20 * 1024 ** 3, storageQuotaBytes: 100 * 1024 ** 3, maxEntries: 100_000, maxDurationMinutes: 30 })
    expect(opened.db.select().from(users).where(eq(users.id, userId)).get()?.passwordHash).toBe('fixture-only-preserved-hash')
    expect((opened.native.pragma('table_info(local_servers)') as Array<{ name: string }>).map((column) => column.name)).toContain('loader')
    expect((opened.native.pragma('table_info(local_servers)') as Array<{ name: string }>).map((column) => column.name)).toContain('registration_discarded_at')
    expect((opened.native.pragma('table_info(server_install_operations)') as Array<{ name: string }>).map((column) => column.name)).toEqual(expect.arrayContaining(['loader', 'installer_log', 'artifact_checksum_type']))
    expect(opened.db.select().from(localServers).where(eq(localServers.id, serverId)).get()).toMatchObject({ id: serverId, name: 'Legacy console fixture', providerId: 'local', software: 'vanilla', loader: null })
    expect(opened.native.prepare('SELECT compact_navigation AS compactNavigation, default_landing AS defaultLanding, language, theme, accent, density, reduced_motion AS reducedMotion FROM user_preferences WHERE user_id = ?').get(userId)).toEqual({ compactNavigation: 1, defaultLanding: 'machine', language: 'en', theme: 'dark', accent: 'moss', density: 'comfortable', reducedMotion: 0 })
    expect(opened.db.select().from(machineSamples).where(eq(machineSamples.machineId, 'local')).all()).toMatchObject([{ cpuPercent: 12.5, memoryTotalBytes: 4096, source: 'fixture' }])
    expect(opened.db.select().from(localServerConsoleEntries).where(eq(localServerConsoleEntries.serverId, serverId)).all()).toMatchObject([{ serverId, sessionId: null, message: 'Preserved legacy console fixture' }])
    expect(opened.db.select().from(serverAccessGrants).where(eq(serverAccessGrants.userId, memberId)).get()).toMatchObject({
      serverId, viewServer: true, viewLogs: true, viewPlayers: true, viewMods: true, sendConsoleCommands: false,
      controlLifecycle: false, startServer: false, stopServer: false, restartServer: false,
      moderatePlayers: false, manageMods: false, viewFiles: false, manageFiles: false,
      viewSettings: false, manageSettings: false, viewWorlds: false, viewBackups: false, createBackups: false,
    })
    expect(opened.native.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'server_templates')).toBeTruthy()
    expect(opened.native.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'user_notification_reads')).toBeTruthy()
    expect(opened.native.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'machine_storage_samples')).toBeTruthy()
    expect(opened.native.prepare('SELECT removed_at AS removedAt FROM local_servers WHERE id = ?').get(serverId)).toEqual({ removedAt: null })
    expect(opened.native.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'local_server_removal_operations')).toBeTruthy()
    expect(opened.native.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'server_zip_imports')).toBeTruthy()
    expect(opened.native.prepare('PRAGMA table_info(local_server_runtime)').all()).toMatchObject(expect.arrayContaining([expect.objectContaining({ name: 'process_port', type: 'INTEGER' })]))
    const backups = (await readdir(directory)).filter((name) => name.includes('.pre-migration-') && name.endsWith('.backup'))
    expect(backups).toHaveLength(1)
    expect((await lstat(join(directory, backups[0]!))).mode & 0o777).toBe(0o600)
    const backup = new Database(join(directory, backups[0]!), { readonly: true, fileMustExist: true })
    try { expect(backup.pragma('integrity_check', { simple: true })).toBe('ok') }
    finally { backup.close() }
    opened.native.close()
    opened = null

    opened = await openDatabase({ path: databasePath })
    expect(opened.db.select().from(users).where(eq(users.id, userId)).get()?.passwordHash).toBe('fixture-only-preserved-hash')
    expect((await readdir(directory)).filter((name) => name.includes('.pre-migration-') && name.endsWith('.backup'))).toHaveLength(1)
  })

  it('maps an existing grouped lifecycle grant to all three actions and keeps unrelated grants', async () => {
    directory = await mkdtemp(join(tmpdir(), 'mmsmanager-access-migration-'))
    const oldMigrations = join(directory, 'before-granular-access')
    await mkdir(join(oldMigrations, 'meta'), { recursive: true })
    const source = fileURLToPath(new URL('../../drizzle/', import.meta.url))
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as { version: string; dialect: string; entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> }
    const oldEntries = journal.entries.filter((entry) => entry.idx <= 17)
    for (const entry of oldEntries) await copyFile(join(source, `${entry.tag}.sql`), join(oldMigrations, `${entry.tag}.sql`))
    await writeFile(join(oldMigrations, 'meta', '_journal.json'), JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: oldEntries }, null, 2))

    const databasePath = join(directory, 'state.sqlite')
    opened = await openDatabase({ path: databasePath, migrationsFolder: oldMigrations })
    const adminId = randomUUID()
    const memberId = randomUUID()
    const serverId = randomUUID()
    const at = '2026-11-25T11:00:00.000Z'
    const insertLegacyUser = opened.native.prepare('INSERT INTO users (id, username, username_key, display_name, role, password_hash, enabled, avatar_key, created_at, updated_at, last_login_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, ?)')
    insertLegacyUser.run(adminId, 'legacy-admin', 'legacy-admin', 'Legacy Admin', 'administrator', 'fixture-admin-hash', at, at, at)
    insertLegacyUser.run(memberId, 'legacy-member', 'legacy-member', 'Legacy Member', 'member', 'fixture-member-hash', at, at, at)
    opened.native.prepare('INSERT INTO local_servers (id, name, directory, source, software, version, jar_name, java_path, java_major, required_java_major, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(serverId, 'Legacy grant fixture', '/fixture/legacy-grant', 'created', 'vanilla', '1.21.4', 'server.jar', null, 21, 21, 512, 1024, 'accepted', 1, '[]', adminId, at, at)
    opened.native.prepare('INSERT INTO server_access_grants (server_id, user_id, view_server, view_logs, send_console_commands, control_lifecycle, view_players, moderate_players, view_mods, manage_mods, view_files, manage_files, view_settings, manage_settings, view_worlds, view_backups, create_backups, created_at, updated_at, updated_by) VALUES (?, ?, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ?, ?, ?)').run(serverId, memberId, at, at, adminId)
    opened.native.close()
    opened = null

    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.native.pragma('foreign_key_check')).toEqual([])
    expect(opened.db.select().from(serverAccessGrants).where(eq(serverAccessGrants.serverId, serverId)).get()).toMatchObject({
      userId: memberId, viewServer: true, viewLogs: true, viewPlayers: true, viewFiles: true, viewBackups: true,
      sendConsoleCommands: false, controlLifecycle: false, startServer: true, stopServer: true, restartServer: true,
      moderatePlayers: false, manageFiles: false, manageMods: false, manageSettings: false, createBackups: false,
      updatedBy: adminId, createdAt: at, updatedAt: at,
    })
    expect(opened.db.select().from(users).all()).toHaveLength(2)
    expect(opened.db.select().from(localServers).all()).toHaveLength(1)
    opened.native.close()
    opened = null
    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.db.select().from(serverAccessGrants).where(eq(serverAccessGrants.serverId, serverId)).get()).toMatchObject({ startServer: true, stopServer: true, restartServer: true })
  })

  it('preserves existing account and session rows while defaulting the new password flag to false', async () => {
    directory = await mkdtemp(join(tmpdir(), 'mmsmanager-password-migration-'))
    const oldMigrations = join(directory, 'before-required-password-change')
    await mkdir(join(oldMigrations, 'meta'), { recursive: true })
    const source = fileURLToPath(new URL('../../drizzle/', import.meta.url))
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as { version: string; dialect: string; entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> }
    const oldEntries = journal.entries.filter((entry) => entry.idx <= 18)
    for (const entry of oldEntries) await copyFile(join(source, `${entry.tag}.sql`), join(oldMigrations, `${entry.tag}.sql`))
    await writeFile(join(oldMigrations, 'meta', '_journal.json'), JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: oldEntries }, null, 2))

    const databasePath = join(directory, 'state.sqlite')
    opened = await openDatabase({ path: databasePath, migrationsFolder: oldMigrations })
    const userId = randomUUID()
    const tokenHash = 'a'.repeat(64)
    const csrfHash = 'b'.repeat(64)
    const at = '2026-11-25T12:00:00.000Z'
    opened.native.prepare('INSERT INTO users (id, username, username_key, display_name, role, password_hash, enabled, avatar_key, created_at, updated_at, last_login_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?)')
      .run(userId, 'existing-admin', 'existing-admin', 'Existing Admin', 'administrator', '$argon2id$fixture-only', at, at, at, at)
    opened.native.prepare('INSERT INTO sessions (token_hash, csrf_hash, user_id, created_at, expires_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run(tokenHash, csrfHash, userId, at, '2026-12-02T12:00:00.000Z', at)
    opened.native.close()
    opened = null

    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.native.pragma('foreign_key_check')).toEqual([])
    expect(opened.db.select().from(users).where(eq(users.id, userId)).get()).toMatchObject({
      id: userId, username: 'existing-admin', role: 'administrator', passwordHash: '$argon2id$fixture-only', mustChangePassword: false, passwordChangedAt: at,
    })
    expect(opened.native.prepare('SELECT token_hash AS tokenHash, csrf_hash AS csrfHash, user_id AS userId FROM sessions').get()).toEqual({ tokenHash, csrfHash, userId })
    expect(opened.db.select().from(users).all()).toHaveLength(1)
    expect(opened.db.select().from(sessions).all()).toHaveLength(1)
    opened.native.close()
    opened = null
    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.db.select().from(users).where(eq(users.id, userId)).get()?.mustChangePassword).toBe(false)
    expect(opened.db.select().from(sessions).all()).toHaveLength(1)
  })

  it('adds restart schedule tables without changing account, telemetry, server, grant, or backup history', async () => {
    directory = await mkdtemp(join(tmpdir(), 'mmsmanager-restart-migration-'))
    const oldMigrations = join(directory, 'before-restart-automation')
    await mkdir(join(oldMigrations, 'meta'), { recursive: true })
    const source = fileURLToPath(new URL('../../drizzle/', import.meta.url))
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as { version: string; dialect: string; entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> }
    const oldEntries = journal.entries.filter((entry) => entry.idx <= 19)
    for (const entry of oldEntries) await copyFile(join(source, `${entry.tag}.sql`), join(oldMigrations, `${entry.tag}.sql`))
    await writeFile(join(oldMigrations, 'meta', '_journal.json'), JSON.stringify({ version: journal.version, dialect: journal.dialect, entries: oldEntries }, null, 2))

    const databasePath = join(directory, 'state.sqlite')
    opened = await openDatabase({ path: databasePath, migrationsFolder: oldMigrations })
    const userId = randomUUID()
    const memberId = randomUUID()
    const serverId = randomUUID()
    const at = '2026-11-25T12:00:00.000Z'
    await opened.db.insert(users).values({ id: userId, username: 'restart-migration-admin', usernameKey: 'restart-migration-admin', displayName: 'Restart Migration Admin', role: 'administrator', passwordHash: '$argon2id$fixture-only', enabled: true, mustChangePassword: false, avatarKey: null, createdAt: at, updatedAt: at, lastLoginAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(users).values({ id: memberId, username: 'restart-migration-member', usernameKey: 'restart-migration-member', displayName: 'Restart Migration Member', role: 'member', passwordHash: '$argon2id$member-fixture-only', enabled: true, mustChangePassword: false, avatarKey: null, createdAt: at, updatedAt: at, lastLoginAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(machines).values({ id: 'local', hostname: 'restart-fixture-host', platform: 'linux', architecture: 'x64', source: 'fixture', firstSeenAt: at, lastSeenAt: at }).run()
    await opened.db.insert(machineSamples).values({ machineId: 'local', collectedAt: at, minuteStart: at, localDate: '2026-11-25', timeZone: 'Europe/Paris', cpuPercent: 7.5, coreCount: 4, loadOne: 0.4, loadFive: 0.3, loadFifteen: 0.2, memoryUsedBytes: 100, memoryAvailableBytes: 900, memoryTotalBytes: 1000, swapUsedBytes: 0, swapTotalBytes: 0, storageDevice: '/fixture', storageMount: '/fixture', storageUsedBytes: 100, storageAvailableBytes: 900, storageTotalBytes: 1000, networkInterface: 'fixture0', networkRxBytesPerSecond: 1, networkTxBytesPerSecond: 2, networkRxTransferredBytes: 3, networkTxTransferredBytes: 4, sampleStatus: 'complete', unavailableFields: '[]', source: 'fixture' }).run()
    opened.native.prepare('INSERT INTO local_servers (id, name, directory, source, software, version, jar_name, java_path, java_major, required_java_major, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(serverId, 'Restart migration fixture', '/fixture/restart-migration', 'created', 'vanilla', '1.21.4', 'server.jar', null, 21, 21, 512, 1024, 'accepted', 1, '[]', userId, at, at)
    await opened.db.insert(serverAccessGrants).values({ serverId, userId: memberId, viewServer: true, viewLogs: true, viewPlayers: false, viewMods: false, viewFiles: false, viewSettings: false, viewWorlds: false, viewBackups: true, createdAt: at, updatedAt: at, updatedBy: userId }).run()
    await opened.db.insert(localServerAutomation).values({ serverId, backupEnabled: true, frequency: 'daily', localTime: '03:00', weekday: null, timeZone: 'Europe/Paris', nextRunAt: '2026-11-26T02:00:00.000Z', lastRunAt: at, lastStatus: 'completed', lastError: null, updatedBy: userId, updatedAt: at }).run()
    opened.native.prepare('INSERT INTO local_server_automation_jobs (id, server_id, kind, scheduled_for, status, started_at, finished_at, backup_id, error_message, acknowledged_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)')
      .run(randomUUID(), serverId, 'backup', at, 'completed', at, at, at)
    opened.native.close()
    opened = null

    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.native.pragma('foreign_key_check')).toEqual([])
    expect(opened.db.select().from(users).all()).toHaveLength(2)
    expect(opened.db.select().from(machineSamples).all()).toMatchObject([{ cpuPercent: 7.5, source: 'fixture' }])
    expect(opened.db.select().from(localServers).all()).toMatchObject([{ id: serverId, name: 'Restart migration fixture' }])
    expect(opened.db.select().from(localServers).all()).toMatchObject([{ id: serverId, javaSelectionMode: 'manual', javaCompatibilityOverrideHash: null }])
    expect(opened.db.select().from(serverAccessGrants).where(eq(serverAccessGrants.serverId, serverId)).get()).toMatchObject({ userId: memberId, viewServer: true, viewBackups: true })
    expect(opened.db.select().from(localServerAutomation).where(eq(localServerAutomation.serverId, serverId)).get()).toMatchObject({ backupEnabled: true, nextRunAt: '2026-11-26T02:00:00.000Z', lastStatus: 'completed' })
    expect(opened.db.select().from(localServerAutomationJobs).where(eq(localServerAutomationJobs.serverId, serverId)).all()).toMatchObject([{ kind: 'backup', status: 'completed', scheduledFor: at, outcome: null }])
    expect(opened.db.select().from(localServerRestartSchedules).all()).toEqual([])
    expect(opened.db.select().from(localServerRestartJobs).all()).toEqual([])
    opened.native.close()
    opened = null
    opened = await openDatabase({ path: databasePath })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(opened.db.select().from(users).all()).toHaveLength(2)
    expect(opened.db.select().from(localServerAutomationJobs).all()).toHaveLength(1)
    expect(opened.db.select().from(localServerRestartSchedules).all()).toHaveLength(0)
  })
  it('revokes legacy executable and file mutation grants without expanding access', async () => {
    directory = await mkdtemp(join(tmpdir(), 'mmsmanager-trusted-access-'))
    const oldMigrations = join(directory, 'before-trusted-management')
    await mkdir(join(oldMigrations, 'meta'), { recursive: true })
    const source = fileURLToPath(new URL('../../drizzle/', import.meta.url))
    const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as { version: string; dialect: string; entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> }
    const entries = journal.entries.filter((entry) => entry.idx <= 28)
    for (const entry of entries) await copyFile(join(source, `${entry.tag}.sql`), join(oldMigrations, `${entry.tag}.sql`))
    await writeFile(join(oldMigrations, 'meta', '_journal.json'), JSON.stringify({ version: journal.version, dialect: journal.dialect, entries }))
    const path = join(directory, 'state.sqlite')
    opened = await openDatabase({ path, migrationsFolder: oldMigrations })
    const admin = randomUUID(), member = randomUUID(), server = randomUUID()
    const at = '2026-12-16T12:00:00.000Z'
    await opened.db.insert(users).values([
      { id: admin, username: 'admin', usernameKey: 'admin', displayName: 'Admin', role: 'administrator', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at },
      { id: member, username: 'member', usernameKey: 'member', displayName: 'Member', role: 'member', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at },
    ]).run()
    // This fixture is intentionally pre-provider; populate using its historical schema.
    opened.native.prepare(`INSERT INTO local_servers (id,name,directory,source,software,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_by,created_at,updated_at)
      VALUES (?, 'Fixture', '/fixture/server', 'created', 'vanilla', 512, 1024, 'unknown', 1, '[]', ?, ?, ?)`).run(server, admin, at, at)
    await opened.db.insert(serverAccessGrants).values({ serverId: server, userId: member, viewServer: true, viewFiles: true, manageFiles: true, viewMods: true, manageMods: true, viewSettings: true, manageSettings: true, createdAt: at, updatedAt: at }).run()
    opened.native.close(); opened = null
    opened = await openDatabase({ path })
    expect(opened.db.select().from(serverAccessGrants).where(eq(serverAccessGrants.userId, member)).get()).toMatchObject({
      viewServer: true, viewFiles: true, manageFiles: false, viewMods: true, manageMods: false, manageSettings: true,
    })
    expect(opened.native.prepare("SELECT action, detail FROM local_server_events WHERE server_id = ? AND action = 'server-access-trusted-management-revoked'").all(server)).toEqual([
      { action: 'server-access-trusted-management-revoked', detail: JSON.stringify({ memberUserId: member, manageFiles: 1, manageMods: 1 }) },
    ])
    const scoped = opened.db.select().from(serverFileAccess).where(eq(serverFileAccess.userId, member)).get()
    expect(scoped).toMatchObject({ serverId: server, revision: 1 })
    expect(JSON.parse(scoped!.operations)).toEqual(['list', 'read', 'download'])
    expect(JSON.parse(scoped!.rules)).toEqual(['list', 'read', 'download'].map((operation) => ({ operation, path: '', scope: 'subtree', effect: 'allow' })))
    expect(opened.db.select().from(fileLimitSettings).get()).toMatchObject({ id: 1, textBytes: 524288, downloadBytes: 16777216, uploadBytes: 67108864, batchBytes: 268435456 })
    expect(opened.native.pragma('integrity_check', { simple: true })).toBe('ok')
  })

  it('backfills only evidenced prior exits without inventing codes or treating an interrupted session as an exit', async () => {
    // Exercise the data migration in isolation against the preceding column set.
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE local_server_runtime(server_id TEXT, status TEXT, last_exit_code INTEGER);
        CREATE TABLE local_server_sessions(server_id TEXT, ended_at TEXT, outcome TEXT);
        CREATE TABLE local_server_events(server_id TEXT, action TEXT);
        INSERT INTO local_server_runtime VALUES
          ('fresh','stopped',NULL),('known','running',7),('legacy','running',NULL),
          ('crash','crashed',NULL),('unmanaged','external/unmanaged',NULL),('confirmed','stopped',NULL);
        INSERT INTO local_server_sessions VALUES ('legacy','2026-01-03','stopped'),('unmanaged','2026-01-04','interrupted');
        INSERT INTO local_server_events VALUES ('confirmed','server-unmanaged-process-cleared');
      `)
      db.exec(await readFile(fileURLToPath(new URL('../../drizzle/0033_process_exit_availability.sql', import.meta.url)), 'utf8'))
      expect(db.prepare('SELECT server_id, last_exit_code, exit_code_unavailable FROM local_server_runtime ORDER BY server_id').raw().all()).toEqual([
        ['confirmed', null, 1], ['crash', null, 1], ['fresh', null, 0],
        ['known', 7, 0], ['legacy', null, 1], ['unmanaged', null, 0],
      ])
    } finally { db.close() }
  })

})
