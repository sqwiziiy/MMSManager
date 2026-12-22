import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile, link } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { once } from 'node:events'
import { vi } from 'vitest'
import { eq } from 'drizzle-orm'
import yauzl from 'yauzl'
import { localServerEvents, localServerFileRecoveries, localServerFileTrash, localServerRuntime, localServers, serverAccessGrants, users } from '../db/schema.js'
import { openDatabase } from '../db/client.js'
import { ServerRegistry } from './registry.js'
import { ServerProcessManager } from './processes.js'
import { inFileScope } from './scoped-filesystem.js'
import { boundedFileEntries, ServerFileService } from './files.js'
import { ServerFileAccessService } from '../auth/file-access.js'
import { FileLimitsService } from './file-limits.js'
import { DEFAULT_FILE_LIMITS, fileLimitsSchema } from '@mmsmanager/shared'

async function downloadBytes(download: Awaited<ReturnType<ServerFileService['download']>>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of download.stream) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks)
}

describe('managed server file manager', () => {
  let temp: string
  let opened: Awaited<ReturnType<typeof openDatabase>>
  let registry: ServerRegistry
  let processes: ServerProcessManager
  let service: ServerFileService
  let userId: string
  let managedId: string
  let importedId: string
  let serverDirectory: string
  let outside: string

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'mmsmanager-files-'))
    opened = await openDatabase({ path: join(temp, 'state.sqlite') })
    registry = new ServerRegistry(opened.db, temp, { MMSMANAGER_SERVER_ROOT: join(temp, 'servers') })
    await registry.prepare()
    userId = randomUUID(); managedId = randomUUID(); importedId = randomUUID()
    const now = new Date().toISOString()
    await opened.db.insert(users).values({ id: userId, username: 'files-owner', usernameKey: 'files-owner', displayName: 'Files Owner', role: 'administrator', passwordHash: 'test-only-hash', createdAt: now, updatedAt: now, passwordChangedAt: now })
    serverDirectory = join(registry.managedRoot, 'files-fixture')
    const importedDirectory = join(registry.managedRoot, 'imported-fixture')
    await mkdir(join(serverDirectory, 'config'), { recursive: true })
    await mkdir(join(serverDirectory, 'mods'), { recursive: true })
    await mkdir(join(serverDirectory, 'world'), { recursive: true })
    await mkdir(importedDirectory)
    outside = join(temp, 'outside.txt')
    await writeFile(outside, 'outside stays private')
    await writeFile(join(serverDirectory, 'readme.txt'), 'first version\n', { mode: 0o640 })
    await writeFile(join(serverDirectory, 'server.properties'), 'motd=Private\nrcon.password=do-not-show\n')
    await writeFile(join(serverDirectory, 'server.jar'), 'protected jar placeholder')
    await writeFile(join(serverDirectory, 'rcon.password'), 'secret')
    await writeFile(join(serverDirectory, 'world', 'level.dat'), 'world data')
    await opened.db.insert(localServers).values([
      { id: managedId, name: 'Files Fixture', directory: serverDirectory, source: 'created', software: 'fabric', version: '1.21.4', jarName: 'server.jar', javaPath: null, javaMajor: 21, minMemoryMb: 512, maxMemoryMb: 1024, port: 25565, eula: 'accepted', managed: true, worldFolders: '["world"]', createdBy: userId, createdAt: now, updatedAt: now },
      { id: importedId, name: 'Imported Files Fixture', directory: importedDirectory, source: 'imported', software: 'vanilla', version: '1.21.4', jarName: 'server.jar', javaPath: null, javaMajor: null, minMemoryMb: 512, maxMemoryMb: 1024, port: null, eula: 'unknown', managed: false, worldFolders: '[]', createdBy: userId, createdAt: now, updatedAt: now },
    ]).run()
    processes = new ServerProcessManager(opened.db, registry)
    await processes.prepare()
    service = new ServerFileService(opened.db, registry, processes, () => Date.parse('2026-11-23T12:00:00.000Z'))
  })

  afterEach(async () => {
    try { await processes?.shutdown() } finally {
      opened?.native.close()
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('gives the disabled node service ordinary-only access exclusively during an authenticated file scope', async () => {
    const actor='runtime-service', at=new Date().toISOString()
    await opened.db.insert(users).values({id:actor,username:actor,usernameKey:actor,displayName:actor,passwordHash:'!',role:'member',enabled:false,createdAt:at,updatedAt:at,passwordChangedAt:at}).run()
    const call=<T>(fn:()=>Promise<T>)=>inFileScope([serverDirectory,join(temp,'server-file-recoveries')],fn)
    await mkdir(join(serverDirectory,'custom-island'))
    await writeFile(join(serverDirectory,'custom-island','level.dat'),'fixture')
    await writeFile(join(serverDirectory,'ordinary.txt'),'before')
    await expect(service.list(managedId,'',actor)).rejects.toMatchObject({code:'FILE_PROTECTED'})
    await writeFile(join(serverDirectory,'bukkit.yml'),'settings: {}')
    await writeFile(join(serverDirectory,'config','paper-global.yml'),'_version: 30')
    await expect(call(()=>service.checkUpload(managedId,actor,'COMMANDS.YML',4))).rejects.toMatchObject({code:'FILE_PROTECTED'})
    await expect(call(()=>service.rename(managedId,actor,'ordinary.txt','spigot.yml'))).rejects.toMatchObject({code:'FILE_PROTECTED'})
    await expect(call(()=>service.read(managedId,'config/paper-global.yml',actor))).rejects.toMatchObject({code:'FILE_PROTECTED'})
    const listing=await call(()=>service.list(managedId,'',actor))
    expect(listing.entries.map(e=>e.name)).toContain('ordinary.txt')
    for(const name of ['world','custom-island','mods','server.properties','server.jar','rcon.password','bukkit.yml'])expect(listing.entries.map(e=>e.name)).not.toContain(name)
    await expect(call(()=>service.create(managedId,actor,'custom-island/ignored.txt','file','x'))).rejects.toMatchObject({code:'FILE_PROTECTED'})
    await expect(call(()=>service.read(managedId,'server.properties',actor))).rejects.toMatchObject({code:'FILE_PROTECTED'})
    await call(()=>service.create(managedId,actor,'empty','folder'))
    await call(()=>service.upload(managedId,actor,'empty','notes.txt',Readable.from(['new']),()=>false))
    const {sha256}=await call(()=>service.read(managedId,'ordinary.txt',actor));expect(sha256).toBeTruthy()
    await call(()=>service.writeText(managedId,actor,'ordinary.txt','after',sha256!))
    await expect(call(()=>service.writeText(managedId,actor,'ordinary.txt','late',sha256!))).rejects.toThrow()
    await call(()=>service.rename(managedId,actor,'empty/notes.txt','doc.txt'))
    await call(()=>service.move(managedId,actor,'empty/doc.txt','config'))
    expect(await call(()=>downloadBytesResult(service.download(managedId,'config/doc.txt',actor)))).toEqual(Buffer.from('new'))
    await call(()=>service.trash(managedId,actor,'config/doc.txt'))
    expect(await readFile(join(serverDirectory,'ordinary.txt'),'utf8')).toBe('after')
    expect(opened.db.select({enabled:users.enabled,role:users.role}).from(users).where(eq(users.id,actor)).get()).toEqual({enabled:false,role:'member'})
    async function downloadBytesResult(d:ReturnType<ServerFileService['download']>){return downloadBytes(await d)}
  })
  it('lists scoped files, creates folders and text files, uploads, downloads, and moves without overwriting', async () => {
    const root = await service.list(managedId, '', userId)
    expect(root.entries.map((item) => item.name)).toContain('readme.txt')
    expect(root.entries.map((item) => item.name)).not.toContain('.mmsmanager')
    expect(root.entries.find((item) => item.name === 'server.jar')).toMatchObject({ contentState: 'protected', canDownload: true, canEdit: false, canTrash: false })
    expect(root.entries.find((item) => item.name === 'world')).toMatchObject({ contentState: 'protected' })

    const created = await service.create(managedId, userId, 'notes', 'folder')
    expect(created.entries.map((item) => item.name)).toContain('notes')
    await service.create(managedId, userId, 'notes/new.txt', 'file', 'created text\n')
    const uploaded = await service.upload(managedId, userId, 'config', 'uploaded.txt', Readable.from([Buffer.from('uploaded safely\n')]), () => false)
    expect(uploaded.entries.map((item) => item.name)).toContain('uploaded.txt')
    const download = await service.download(managedId, 'config/uploaded.txt', userId)
    expect(download.name).toBe('uploaded.txt')
    expect(await downloadBytes(download)).toEqual(Buffer.from('uploaded safely\n'))
    await expect(service.upload(managedId, userId, 'config', 'uploaded.txt', Readable.from([Buffer.from('replace')]), () => false)).rejects.toMatchObject({ code: 'FILE_ALREADY_EXISTS' })
    await expect(service.upload(managedId, userId, 'config', 'fake.sh', Readable.from([Buffer.from('echo unsafe')]), () => false)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    const binaryImage = Buffer.from([0x00, 0xff, 0x10])
    await service.upload(managedId, userId, 'config', 'fake.png', Readable.from([binaryImage]), () => false)
    expect(await downloadBytes(await service.download(managedId, 'config/fake.png', userId))).toEqual(binaryImage)
    await service.rename(managedId, userId, 'notes/new.txt', 'renamed.txt')
    const moved = await service.move(managedId, userId, 'notes/renamed.txt', 'config')
    expect(moved.path).toBe('notes')
    expect(moved.entries).toEqual([])
    expect((await service.list(managedId, 'config', userId)).entries.map((item) => item.name)).toContain('renamed.txt')
    expect(await readFile(join(serverDirectory, 'config', 'renamed.txt'), 'utf8')).toBe('created text\n')
    await service.create(managedId, userId, 'notes/uploaded.txt', 'file', 'collision bytes')
    await expect(service.move(managedId, userId, 'notes/uploaded.txt', 'config')).rejects.toMatchObject({ code: 'FILE_ALREADY_EXISTS' })
    await expect(service.rename(managedId, userId, 'config/renamed.txt', 'notes/other.txt')).rejects.toMatchObject({ code: 'FILE_PATH_REJECTED' })
  })

  it('protects root runtime assets across generic operations without blocking nested ordinary folders', async () => {
    await mkdir(join(serverDirectory, 'versions', '1.21.4'), { recursive: true })
    await mkdir(join(serverDirectory, 'libraries', 'org', 'example'), { recursive: true })
    await mkdir(join(serverDirectory, '.fabric'), { recursive: true })
    await writeFile(join(serverDirectory, 'versions', '1.21.4', 'server.jar'), 'runtime bytes')
    await writeFile(join(serverDirectory, 'libraries', 'org', 'example', 'library.jar'), 'library bytes')
    await writeFile(join(serverDirectory, 'user_jvm_args.txt'), '-Xmx1G\n')
    await writeFile(join(serverDirectory, 'fabric-server-launcher.properties'), 'serverJar=versions/1.21.4/server.jar\n')
    const root = await service.list(managedId, '', userId)
    for (const name of ['versions', 'libraries', '.fabric', 'user_jvm_args.txt', 'fabric-server-launcher.properties']) {
      expect(root.entries.find((entry) => entry.name === name)).toMatchObject({ contentState: 'protected', canEdit: false, canRename: false, canTrash: false })
    }
    await expect(service.read(managedId, 'versions/1.21.4/server.jar', userId)).resolves.toMatchObject({ contentState: 'read-only', text: 'runtime bytes' })
    await expect(service.create(managedId, userId, 'versions/notes.txt', 'file', 'blocked')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.upload(managedId, userId, 'libraries', 'notes.txt', Readable.from(['blocked']), () => false)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.create(managedId, userId, 'Ｖｅｒｓｉｏｎｓ/notes.txt', 'file', 'blocked')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.rename(managedId, userId, 'versions', 'old-versions')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.move(managedId, userId, 'readme.txt', 'versions')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.trash(managedId, userId, 'versions')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.trash(managedId, userId, 'user_jvm_args.txt')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })

    await mkdir(join(serverDirectory, 'config', 'versions'), { recursive: true })
    await mkdir(join(serverDirectory, 'config', 'libraries'), { recursive: true })
    await writeFile(join(serverDirectory, 'config', 'versions', 'notes.txt'), 'ordinary nested folder')
    await service.rename(managedId, userId, 'config/versions/notes.txt', 'renamed.txt')
    await service.move(managedId, userId, 'config/versions/renamed.txt', 'config/libraries')
    expect(await readFile(join(serverDirectory, 'config', 'libraries', 'renamed.txt'), 'utf8')).toBe('ordinary nested folder')

    const trashId = randomUUID()
    await opened.db.insert(localServerFileTrash).values({ id: trashId, serverId: managedId, actorUserId: userId, name: 'restored.txt', originalPath: 'versions/restored.txt', storedName: trashId, kind: 'file', sizeBytes: 1, deletedAt: new Date().toISOString(), restoredAt: null }).run()
    await expect(service.restoreTrash(managedId, userId, trashId)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
  })

  it('edits nested and extensionless UTF-8 world configuration without exposing world mutations', async () => {
    const world = 'Custom Dimension'
    const directory = join(serverDirectory, world, 'serverconfig', 'nested')
    await mkdir(directory, { recursive: true })
    await opened.db.update(localServers).set({ worldFolders: JSON.stringify([world]) }).where(eq(localServers.id, managedId)).run()
    const path = `${world}/serverconfig/nested/vampirism-server.toml`
    const original = Buffer.from('\uFEFFenabled = true\r\nlevel = 2\r\n')
    await writeFile(join(serverDirectory, path), original)
    await writeFile(join(directory, 'settings'), 'name: пример\n')
    await writeFile(join(serverDirectory, world, 'level.dat'), Buffer.from([0, 1, 2]))
    const listing = await service.list(managedId, `${world}/serverconfig/nested`, userId)
    expect(listing.entries.find((entry) => entry.name === 'vampirism-server.toml')).toMatchObject({ canRead: true, canEdit: true, canTrash: false })
    const config = await service.read(managedId, path, userId)
    expect(config).toMatchObject({ contentState: 'editable', text: '\uFEFFenabled = true\r\nlevel = 2\r\n' })
    const updated = await service.writeText(managedId, userId, path, 'enabled = false\nlevel = 3\n', config.sha256!)
    expect(await readFile(join(serverDirectory, path))).toEqual(Buffer.from('\uFEFFenabled = false\r\nlevel = 3\r\n'))
    const recovery = (await service.listRecoveries(managedId, path, userId))[0]!
    await service.restoreRecovery(managedId, userId, recovery.id, updated.sha256!)
    expect(await readFile(join(serverDirectory, path))).toEqual(original)
    const extensionless = await service.read(managedId, `${world}/serverconfig/nested/settings`, userId)
    expect(extensionless).toMatchObject({ contentState: 'editable', text: 'name: пример\n' })
    await service.writeText(managedId, userId, extensionless.path, 'name: changed\n', extensionless.sha256!)
    await expect(service.trash(managedId, userId, world)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.rename(managedId, userId, path, 'other.toml')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.writeText(managedId, userId, `${world}/level.dat`, 'bad', '0'.repeat(64))).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.create(managedId, userId, `${world}/serverconfig/data.nbt`, 'file', 'bad')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    expect(await readFile(join(serverDirectory, world, 'level.dat'))).toEqual(Buffer.from([0, 1, 2]))
  })

  it('validates text, preserves line endings and rejects executable or mixed-format content', async () => {
    await writeFile(join(serverDirectory, 'config', 'mixed.txt'), 'a\r\nb\n')
    await writeFile(join(serverDirectory, 'config', 'binary.bin'), Buffer.from([0, 255, 1]))
    await writeFile(join(serverDirectory, 'config', 'script'), '#!/bin/sh\necho no\n')
    await writeFile(join(serverDirectory, 'config', 'large.toml'), 'x'.repeat(512 * 1024 + 1))
    expect(await service.read(managedId, 'config/mixed.txt', userId)).toMatchObject({ contentState: 'read-only' })
    expect(await service.read(managedId, 'config/binary.bin', userId)).toMatchObject({ contentState: 'binary', text: null })
    expect(await service.read(managedId, 'config/script', userId)).toMatchObject({ contentState: 'read-only' })
    expect(await service.read(managedId, 'config/large.toml', userId)).toMatchObject({ contentState: 'oversized', text: null })
    const readme = await service.read(managedId, 'readme.txt', userId)
    await expect(service.writeText(managedId, userId, 'readme.txt', 'bad\u0000text', readme.sha256!)).rejects.toMatchObject({ code: 'FILE_CONTENT_REJECTED' })
    await expect(service.writeText(managedId, userId, 'readme.txt', '#!/bin/sh\n', readme.sha256!)).rejects.toMatchObject({ code: 'FILE_CONTENT_REJECTED' })
    await expect(service.upload(managedId, userId, 'config', 'renamed.bin', Readable.from([Buffer.from('PK\x03\x04payload')]), () => false)).rejects.toMatchObject({ code: 'FILE_CONTENT_REJECTED' })
    await expect(service.upload(managedId, userId, 'config', 'native.bin', Readable.from([Buffer.from('cffaedfe00000000', 'hex')]), () => false)).rejects.toMatchObject({ code: 'FILE_CONTENT_REJECTED' })
    await expect(service.rename(managedId, userId, 'readme.txt', 'renamed.jar')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await chmod(join(serverDirectory, 'config', 'mixed.txt'), 0o755)
    await expect(service.trash(managedId, userId, 'config/mixed.txt')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.rename(managedId, userId, 'config/script', 'notes')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('first version\n')
  })

  it('limits Members to granted ordinary reads and denies stale or legacy mutation grants', async () => {
    const member = randomUUID()
    const at = new Date().toISOString()
    await opened.db.insert(users).values({ id: member, username: 'member', usernameKey: 'member', displayName: 'Member', role: 'member', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(serverAccessGrants).values({ serverId: managedId, userId: member, viewServer: true, viewFiles: true, manageFiles: true, createdAt: at, updatedAt: at }).run()
    new ServerFileAccessService(opened.db, Date.now, registry.managedRoot).update(managedId, member, userId, {
      revision: 0, operations: ['list', 'read', 'download'],
      rules: (['list', 'read', 'download'] as const).map((operation) => ({ operation, path: '', scope: 'subtree', effect: 'allow' })),
    })
    await writeFile(join(serverDirectory, 'config', '.env'), 'private')
    await writeFile(join(serverDirectory, 'config', 'api-token.json'), 'private')
    await mkdir(join(serverDirectory, 'world', 'serverconfig'), { recursive: true })
    await writeFile(join(serverDirectory, 'world', 'serverconfig', 'settings.toml'), 'x = 1')
    const root = await service.list(managedId, '', member)
    expect(root.entries.map((entry) => entry.name)).not.toEqual(expect.arrayContaining(['world', 'mods', 'server.properties', 'rcon.password']))
    expect(root.entries.find((entry) => entry.name === 'readme.txt')).toMatchObject({ canRead: true, canEdit: false, canRename: false, canTrash: false })
    expect((await service.read(managedId, 'readme.txt', member))).toMatchObject({ contentState: 'read-only', text: 'first version\n' })
    expect((await service.list(managedId, 'config', member)).entries.map((entry) => entry.name)).not.toContain('.env')
    await expect(service.read(managedId, 'world/serverconfig/settings.toml', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.download(managedId, 'config/api-token.json', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    const read = await service.read(managedId, 'readme.txt', member)
    await expect(service.writeText(managedId, member, 'readme.txt', 'bad', read.sha256!)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.create(managedId, member, 'new.txt', 'file')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.trash(managedId, member, 'readme.txt')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.exportZip(managedId, member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.list(importedId, '', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await opened.db.update(serverAccessGrants).set({ viewFiles: false, manageFiles: false }).where(eq(serverAccessGrants.userId, member)).run()
    await expect(service.read(managedId, 'readme.txt', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('first version\n')
  })

  it('serializes file writes with lifecycle operations and leaves conflicts untouched', async () => {
    const current = await service.read(managedId, 'readme.txt', userId)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const holding = processes.withServerFileMutation(managedId, async () => gate)
    try {
      await expect(service.writeText(managedId, userId, 'readme.txt', 'blocked', current.sha256!)).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
      await expect(processes.withStoppedServerOperation(managedId, async () => true)).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
    } finally { release(); await holding }
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('first version\n')
    expect(await service.listRecoveries(managedId, 'readme.txt', userId)).toHaveLength(0)
  })

  it('streams bounded downloads while holding the lifecycle lock and releases it on cancellation', async () => {
    const bytes = Buffer.alloc(180_000, 0x61)
    await writeFile(join(serverDirectory, 'large.txt'), bytes)
    const download = await service.download(managedId, 'large.txt', userId)
    expect(download.sizeBytes).toBe(bytes.length)
    await expect(processes.withStoppedServerOperation(managedId, async () => true)).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
    await expect(service.rename(managedId, userId, 'large.txt', 'other.txt')).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
    const iterator = download.stream[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect((first.value as Buffer).byteLength).toBeLessThanOrEqual(64 * 1024)
    const closed = once(download.stream, 'close')
    download.cancel()
    await closed
    await vi.waitFor(() => {
      const { release } = processes.acquireServerFileOperation(managedId)
      release()
    })
    expect(await downloadBytes(await service.download(managedId, 'large.txt', userId))).toEqual(bytes)
  })

  it('enforces persisted limits at boundaries and rejects invalid settings without side effects', async () => {
    const limits = new FileLimitsService(opened.db)
    expect(limits.get()).toEqual(DEFAULT_FILE_LIMITS)
    const small = { textBytes: 1024, downloadBytes: 1024, uploadBytes: 1024, batchBytes: 2048 }
    expect(fileLimitsSchema.safeParse({ ...small, batchBytes: 1023 }).success).toBe(false)
    expect(fileLimitsSchema.safeParse({ ...small, textBytes: Number.MAX_SAFE_INTEGER }).success).toBe(false)
    expect(fileLimitsSchema.safeParse({ ...small, downloadBytes: Infinity }).success).toBe(false)
    expect(() => limits.update(randomUUID(), small)).toThrow('Administrator')
    expect(limits.update(userId, small)).toEqual(small)
    expect(new FileLimitsService(opened.db).get()).toEqual(small)
    await writeFile(join(serverDirectory, 'boundary.txt'), Buffer.alloc(1024, 0x61))
    await writeFile(join(serverDirectory, 'too-large.txt'), Buffer.alloc(1025, 0x61))
    expect((await service.read(managedId, 'boundary.txt', userId)).text).toHaveLength(1024)
    expect((await service.read(managedId, 'too-large.txt', userId)).contentState).toBe('oversized')
    expect(await downloadBytes(await service.download(managedId, 'boundary.txt', userId))).toHaveLength(1024)
    await expect(service.download(managedId, 'too-large.txt', userId)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    await expect(service.upload(managedId, userId, 'config', 'over.txt', Readable.from([Buffer.alloc(1025, 0x61)]), () => false)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    await expect(lstat(join(serverDirectory, 'config', 'over.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects renamed executable content and a download revoked before streaming', async () => {
    const member = randomUUID()
    const at = new Date().toISOString()
    await opened.db.insert(users).values({ id: member, username: 'stream-member', usernameKey: 'stream-member', displayName: 'Member', role: 'member', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(serverAccessGrants).values({ serverId: managedId, userId: member, viewServer: true, viewFiles: true, createdAt: at, updatedAt: at }).run()
    const access = new ServerFileAccessService(opened.db, Date.now, registry.managedRoot)
    access.update(managedId, member, userId, { revision: 0, operations: ['list', 'read', 'download'], rules: ['list', 'read', 'download'].map((operation) => ({ operation: operation as 'list' | 'read' | 'download', path: '', scope: 'subtree', effect: 'allow' })) })
    await writeFile(join(serverDirectory, 'config', 'renamed.txt'), Buffer.from('504b030400000000', 'hex'))
    await symlink(outside, join(serverDirectory, 'config', 'linked.txt'))
    await link(outside, join(serverDirectory, 'config', 'hard.txt'))
    const names = (await service.list(managedId, 'config', member)).entries.map((entry) => entry.name)
    for (const name of ['renamed.txt', 'linked.txt', 'hard.txt']) expect(names).not.toContain(name)
    await expect(service.read(managedId, 'config/renamed.txt', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.download(managedId, 'config/renamed.txt', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    const download = await service.download(managedId, 'readme.txt', member)
    access.update(managedId, member, userId, { revision: 1, operations: [], rules: [] })
    await expect(downloadBytes(download)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
  })

  it('enforces explicit scoped reads, inherited denies and live revocation without leaking names', async () => {
    const member = randomUUID()
    const other = randomUUID()
    const at = new Date().toISOString()
    await opened.db.insert(users).values([member, other].map((id, index) => ({
      id, username: 'scope-' + index, usernameKey: 'scope-' + index, displayName: 'Scope', role: 'member' as const,
      passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at,
    }))).run()
    await opened.db.insert(serverAccessGrants).values([member, other].map((userId) => ({
      serverId: managedId, userId, viewServer: true, viewFiles: true, createdAt: at, updatedAt: at,
    }))).run()
    const access = new ServerFileAccessService(opened.db, Date.now, registry.managedRoot)
    await mkdir(join(serverDirectory, 'config', 'private'), { recursive: true })
    await writeFile(join(serverDirectory, 'config', 'private', 'hidden.txt'), 'hidden')
    await writeFile(join(serverDirectory, 'config', 'public.txt'), 'public')
    await writeFile(join(serverDirectory, 'config', 'hidden.txt'), 'hidden')
    await expect(service.list(managedId, '', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    const config = {
      revision: 0, operations: ['list', 'read', 'download'] as const,
      rules: [
        ...(['list', 'read', 'download'] as const).map((operation) => ({ operation, path: '', scope: 'subtree' as const, effect: 'allow' as const })),
        { operation: 'list' as const, path: 'CONFIG/private', scope: 'subtree' as const, effect: 'deny' as const },
        ...(['read', 'download'] as const).map((operation) => ({ operation, path: 'config/hidden.txt', scope: 'file' as const, effect: 'deny' as const })),
      ],
    }
    access.update(managedId, member, userId, { ...config, operations: [...config.operations] })
    expect(access.get(managedId, member, 'config/public.txt').effective).toContainEqual(expect.objectContaining({ operation: 'read', allowed: true, source: 'inherited' }))
    const listed = await service.list(managedId, 'config', member)
    expect(listed.entries.map((entry) => entry.name)).toContain('public.txt')
    expect(listed.entries.map((entry) => entry.name)).not.toContain('private')
    expect(listed.entries.map((entry) => entry.name)).not.toContain('hidden.txt')
    await expect(service.read(managedId, 'config/private/hidden.txt', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.download(managedId, 'config/hidden.txt', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.read(managedId, 'config/public.txt', other)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.read(managedId, 'world/serverconfig/settings.toml', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    expect(() => access.update(managedId, member, member, { ...config, operations: [...config.operations] })).toThrow()
    expect(() => access.update(managedId, member, userId, { ...config, operations: [...config.operations] })).toThrow('changed')
    access.update(managedId, member, userId, { revision: 1, operations: [], rules: [] })
    await expect(service.read(managedId, 'config/public.txt', member)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    expect(await readFile(join(serverDirectory, 'config', 'public.txt'), 'utf8')).toBe('public')
    expect(opened.db.select().from(localServerEvents).all().filter((event) => event.action === 'server-file-access-updated')).toHaveLength(2)
  })

  it('rejects unsafe scope rules, aliases and revoked access during a read', async () => {
    const member = randomUUID()
    const at = new Date().toISOString()
    await opened.db.insert(users).values({ id: member, username: 'scoped', usernameKey: 'scoped', displayName: 'Scoped', role: 'member', passwordHash: 'fixture', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    await opened.db.insert(serverAccessGrants).values({ serverId: managedId, userId: member, viewServer: true, viewFiles: true, createdAt: at, updatedAt: at }).run()
    const access = new ServerFileAccessService(opened.db, Date.now, registry.managedRoot)
    for (const path of ['../readme.txt', 'world/serverconfig/a.toml', 'mods/example.jar', 'config/.env', 'config/../readme.txt']) {
      expect(() => access.update(managedId, member, userId, { revision: 0, operations: ['read'], rules: [{ operation: 'read', path, scope: 'file', effect: 'allow' }] })).toThrow()
    }
    const config = { revision: 0, operations: ['list', 'read'] as const, rules: (['list', 'read'] as const).map((operation) => ({ operation, path: '', scope: 'subtree' as const, effect: 'allow' as const })) }
    access.update(managedId, member, userId, { ...config, operations: [...config.operations] })
    await writeFile(join(serverDirectory, 'config', 'Case.txt'), 'one')
    await writeFile(join(serverDirectory, 'config', 'case.txt'), 'two')
    expect((await service.list(managedId, 'config', member)).entries.map((entry) => entry.name)).not.toEqual(expect.arrayContaining(['Case.txt', 'case.txt']))
    await expect(service.read(managedId, 'config/Case.txt', member)).rejects.toMatchObject({ code: 'FILE_NAME_COLLISION' })
    let entered!: () => void
    let release!: () => void
    const enteredGate = new Promise<void>((resolve) => { entered = resolve })
    const releaseGate = new Promise<void>((resolve) => { release = resolve })
    const paused = new ServerFileService(opened.db, registry, processes, Date.now, async () => {
      entered(); await releaseGate; return readFile('/proc/self/mountinfo', 'utf8')
    })
    const reading = paused.read(managedId, 'readme.txt', member)
    await enteredGate
    access.update(managedId, member, userId, { revision: 1, operations: [], rules: [] })
    release()
    await expect(reading).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
  })

  it('rejects case-folded and Unicode-normalized aliases on create, upload and rename', async () => {
    await writeFile(join(serverDirectory, 'config', 'café.txt'), 'existing')
    await writeFile(join(serverDirectory, 'config', 'rename-source.txt'), 'rename source')
    const empty = async function* () { /* validation happens before file bodies are accepted */ }
    await expect(service.create(managedId, userId, 'config/CAFÉ.txt', 'file', 'alias')).rejects.toMatchObject({ code: 'FILE_NAME_COLLISION' })
    await expect(service.uploadBatch(managedId, userId, 'config', { files: ['cafe\u0301.txt'], directories: [] }, empty())).rejects.toMatchObject({ code: 'FILE_NAME_COLLISION' })
    await expect(service.rename(managedId, userId, 'config/rename-source.txt', 'ＣＡＦÉ.txt')).rejects.toMatchObject({ code: 'FILE_NAME_COLLISION' })
  })

  it('streams binary batches into nested folders, creates empty directories and never overwrites', async () => {
    const binary = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x41, 0x0a])
    const manifest = { files: ['resource-pack/data/chunk.bin', 'notes/readme.txt'], directories: ['empty/child'] }
    const uploads = async function* () {
      yield { relativePath: manifest.files[0]!, stream: Readable.from([binary.subarray(0, 2), binary.subarray(2)]), truncated: () => false }
      yield { relativePath: manifest.files[1]!, stream: Readable.from([Buffer.from('fixture note\n')]), truncated: () => false }
    }
    const inventory = await service.uploadBatch(managedId, userId, 'config', manifest, uploads())
    expect(inventory.path).toBe('config')
    expect(inventory.entries.map((item) => item.name)).toEqual(expect.arrayContaining(['empty', 'notes', 'resource-pack']))
    expect(await readFile(join(serverDirectory, 'config', 'resource-pack', 'data', 'chunk.bin'))).toEqual(binary)
    expect(await readFile(join(serverDirectory, 'config', 'notes', 'readme.txt'), 'utf8')).toBe('fixture note\n')
    expect(await readdir(join(serverDirectory, 'config', 'empty', 'child'))).toEqual([])
    expect(await downloadBytes(await service.download(managedId, 'config/resource-pack/data/chunk.bin', userId))).toEqual(binary)

    await expect(service.uploadBatch(managedId, userId, 'config', manifest, uploads())).rejects.toMatchObject({ code: 'FILE_ALREADY_EXISTS' })
    expect(await readFile(join(serverDirectory, 'config', 'resource-pack', 'data', 'chunk.bin'))).toEqual(binary)
    expect((await readdir(join(serverDirectory, 'config'))).some((name) => /^\.mms-file-.*\.tmp$/.test(name))).toBe(false)
  })

  it('removes staged files and newly created folders after an interrupted batch', async () => {
    const interrupted = async function* () {
      yield Buffer.from('partial bytes')
      throw new Error('fixture stream interrupted')
    }
    const uploads = async function* () {
      yield { relativePath: 'new-folder/broken.bin', stream: Readable.from(interrupted()), truncated: () => false }
    }
    await expect(service.uploadBatch(managedId, userId, 'config', { files: ['new-folder/broken.bin'], directories: [] }, uploads()))
      .rejects.toMatchObject({ code: 'FILE_UPLOAD_FAILED' })
    expect(await readdir(join(serverDirectory, 'config'))).not.toContain('new-folder')
    expect((await readdir(join(serverDirectory, 'config'))).some((name) => /^\.mms-file-.*\.tmp$/.test(name))).toBe(false)
  })

  it('rejects upload path traversal, protected artifacts, portable name collisions and excessive nesting', async () => {
    const empty = async function* () { /* the manifest is rejected before any body is accepted */ }
    await expect(service.uploadBatch(managedId, userId, 'config', { files: ['../escape.bin'], directories: [] }, empty())).rejects.toMatchObject({ code: 'FILE_PATH_REJECTED' })
    await expect(service.uploadBatch(managedId, userId, 'config', { files: ['mods/unsafe.bin'], directories: [] }, empty())).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.uploadBatch(managedId, userId, 'config', { files: ['A.bin', 'a.bin'], directories: [] }, empty())).rejects.toMatchObject({ code: 'FILE_NAME_COLLISION' })
    await expect(service.uploadBatch(managedId, userId, 'config', { files: ['too/deep/path/one/two/three/four/five/six/seven/eight/nine/ten/eleven/twelve/thirteen/fourteen/fifteen.bin'], directories: [] }, empty())).rejects.toMatchObject({ code: 'FILE_PATH_REJECTED' })
    expect(await readFile(outside, 'utf8')).toBe('outside stays private')
  })

  it('rejects nested bind mounts even when their device identifiers match the managed root', async () => {
    const nested = join(serverDirectory, 'mounted')
    const mountInfo = `40 1 8:1 / ${serverDirectory.replaceAll(' ', '\\040')} rw - ext4 /dev/test rw\n41 40 8:1 / ${nested.replaceAll(' ', '\\040')} rw - ext4 /dev/test rw\n`
    const mountedService = new ServerFileService(opened.db, registry, processes, Date.now, async () => mountInfo)
    await expect(mountedService.uploadBatch(managedId, userId, '', { files: [], directories: ['mounted'] }, (async function* () {})()))
      .rejects.toMatchObject({ code: 'FILE_MOUNT_REJECTED' })
    expect(await readdir(serverDirectory)).not.toContain('mounted')
  })

  it('streams a stopped managed server as ZIP64, retaining protected Minecraft files and excluding panel-private data', async () => {
    const now = new Date().toISOString()
    await opened.db.insert(localServerRuntime).values({ serverId: managedId, status: 'stopped', updatedAt: now, restartRequired: false }).run()
    await mkdir(join(serverDirectory, '.mmsmanager', 'trash'), { recursive: true })
    await mkdir(join(serverDirectory, 'empty-folder'))
    await writeFile(join(serverDirectory, '.mmsmanager', 'trash', 'private.bin'), 'panel private bytes')
    await writeFile(join(serverDirectory, 'config', 'mod.json'), '{"enabled":true}')
    await symlink(outside, join(serverDirectory, 'outside-link.txt'))
    await link(join(serverDirectory, 'readme.txt'), join(serverDirectory, 'hard-linked.txt'))

    const result = await service.exportZip(managedId, userId)
    expect(result.fileName).toMatch(/^Files Fixture-[0-9a-f]{8}\.zip$/)
    await expect(processes.withStoppedServerOperation(managedId, async () => true)).rejects.toMatchObject({ code: 'SERVER_FILE_BUSY' })
    const chunks: Buffer[] = []
    for await (const chunk of result.stream) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))

    const files = new Map<string, Buffer>()
    await new Promise<void>((resolveZip, rejectZip) => {
      yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
        if (error || !zip) { rejectZip(error ?? new Error('ZIP could not be opened')); return }
        zip.on('error', rejectZip)
        zip.on('end', () => resolveZip())
        zip.on('entry', (entry) => {
          if (entry.fileName.endsWith('/')) { files.set(entry.fileName, Buffer.alloc(0)); zip.readEntry(); return }
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) { rejectZip(streamError ?? new Error('ZIP entry could not be read')); return }
            const entryChunks: Buffer[] = []
            stream.on('data', (chunk: Buffer) => entryChunks.push(Buffer.from(chunk)))
            stream.on('error', rejectZip)
            stream.on('end', () => { files.set(entry.fileName, Buffer.concat(entryChunks)); zip.readEntry() })
          })
        })
        zip.readEntry()
      })
    })
    expect(files.get('server.jar')?.toString()).toBe('protected jar placeholder')
    expect(files.has('server.properties')).toBe(false)
    expect(files.get('world/level.dat')?.toString()).toBe('world data')
    expect(files.get('config/mod.json')?.toString()).toBe('{"enabled":true}')
    expect(files.has('empty-folder/')).toBe(true)
    expect([...files.keys()].some((name) => name.includes('.mmsmanager') || name.includes('outside-link') || name.includes('hard-linked'))).toBe(false)
    await expect(processes.withStoppedServerOperation(managedId, async () => true)).resolves.toBe(true)
    expect((await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, managedId)).all()).map((event) => event.action)).toContain('server-export-created')
    expect(await readFile(outside, 'utf8')).toBe('outside stays private')
  })

  it('bounds actual directory scans before building a list or proving that a name is unique', async () => {
    const folder = join(serverDirectory, 'bounded-files')
    await mkdir(folder)
    for (const name of ['a','b','c']) await writeFile(join(folder, name), '')
    const scan = async (limit:number) => {
      const names:string[] = []
      for await (const entry of boundedFileEntries(folder, limit)) names.push(entry.name)
      return names.sort()
    }
    await expect(scan(2)).rejects.toMatchObject({code:'FILE_TREE_LIMIT'})
    await expect(scan(3)).resolves.toEqual(['a','b','c'])
  })

  it('rejects a changed export input without publishing a successful archive and releases the server lock', async () => {
    await opened.db.insert(localServerRuntime).values({ serverId: managedId, status: 'stopped', updatedAt: new Date().toISOString() }).run()
    const archive = await service.exportZip(managedId, userId)
    appendFileSync(join(serverDirectory, 'readme.txt'), 'updated after directory scan')
    const consume = async () => { let size = 0; for await (const chunk of archive.stream) size += Buffer.byteLength(chunk as Buffer); return size }
    await expect(consume()).rejects.toMatchObject({code: 'SERVER_EXPORT_CHANGED'})
    await expect(processes.withStoppedServerOperation(managedId, async () => true)).resolves.toBe(true)
  })

  it('refuses server exports unless the runtime is explicitly stopped', async () => {
    const now = new Date().toISOString()
    await opened.db.insert(localServerRuntime).values({ serverId: managedId, status: 'running', updatedAt: now, restartRequired: false }).run()
    await expect(service.exportZip(managedId, userId)).rejects.toMatchObject({ code: 'SERVER_NOT_STOPPED' })
    await opened.db.update(localServerRuntime).set({ status: 'stopped', updatedAt: now }).where(eq(localServerRuntime.serverId, managedId)).run()
    await expect(service.exportZip(importedId, userId)).rejects.toMatchObject({ code: 'SERVER_NOT_PANEL_MANAGED' })
  })

  it('keeps the managed-file lock until a cancelled archive stream closes', async () => {
    const now = new Date().toISOString()
    await opened.db.insert(localServerRuntime).values({ serverId: managedId, status: 'stopped', updatedAt: now, restartRequired: false }).run()
    const archive = await service.exportZip(managedId, userId)
    let resolveClose!: () => void
    const closed = new Promise<void>((resolveCloseEvent) => { resolveClose = resolveCloseEvent })
    archive.stream.once('close', resolveClose)
    archive.cancel()
    await closed
    await expect(processes.withStoppedServerOperation(managedId, async () => true)).resolves.toBe(true)
  })

  it('keeps file edits atomic, creates private recoveries, restores them and detects stale writes', async () => {
    const original = await service.read(managedId, 'readme.txt', userId)
    expect(original).toMatchObject({ contentState: 'editable', text: 'first version\n' })
    const changed = await service.writeText(managedId, userId, 'readme.txt', 'second version\n', original.sha256!)
    expect(changed.text).toBe('second version\n')
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('second version\n')
    const recoveryList = await service.listRecoveries(managedId, 'readme.txt', userId)
    expect(recoveryList).toHaveLength(1)
    const recoveryPath = join(temp, 'server-file-recoveries', managedId, `${recoveryList[0]!.id}.bin`)
    expect(await readFile(recoveryPath, 'utf8')).toBe('first version\n')
    expect((await lstat(recoveryPath)).mode & 0o777).toBe(0o600)

    const restored = await service.restoreRecovery(managedId, userId, recoveryList[0]!.id, changed.sha256!)
    expect(restored.text).toBe('first version\n')
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('first version\n')
    expect(await service.listRecoveries(managedId, 'readme.txt', userId)).toHaveLength(2)

    const stale = await service.read(managedId, 'readme.txt', userId)
    await writeFile(join(serverDirectory, 'readme.txt'), 'external writer\n')
    await expect(service.writeText(managedId, userId, 'readme.txt', 'would overwrite external data', stale.sha256!)).rejects.toMatchObject({ code: 'FILE_CONFLICT' })
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('external writer\n')
  })

  it('moves deletions to a recoverable trash across service restart and restores exact contents', async () => {
    const original = Buffer.from('recover these exact bytes\n')
    await writeFile(join(serverDirectory, 'config', 'recover.txt'), original)
    const result = await service.trash(managedId, userId, 'config/recover.txt')
    expect(await readdir(join(serverDirectory, 'config'))).not.toContain('recover.txt')
    expect(result.item).toMatchObject({ name: 'recover.txt', originalPath: 'config/recover.txt', kind: 'file' })
    const stored = join(serverDirectory, '.mmsmanager', 'trash', 'file-manager', result.item.id)
    expect(await readFile(stored)).toEqual(original)
    const afterRestart = new ServerFileService(opened.db, registry, processes)
    expect(afterRestart.listTrash(managedId, userId)).toHaveLength(1)
    const restored = await afterRestart.restoreTrash(managedId, userId, result.item.id)
    expect(restored.path).toBe('config')
    expect(await readFile(join(serverDirectory, 'config', 'recover.txt'))).toEqual(original)
    expect(afterRestart.listTrash(managedId, userId)).toHaveLength(0)
    expect((await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, managedId)).all()).map((event) => event.action)).toContain('server-file-restored')
  })

  it('rejects recovery-ledger filenames that leave the private recovery directory', async () => {
    const original = await service.read(managedId, 'readme.txt', userId)
    const changed = await service.writeText(managedId, userId, 'readme.txt', 'changed safely\n', original.sha256!)
    const [recovery] = await service.listRecoveries(managedId, 'readme.txt', userId)
    expect(recovery).toBeDefined()
    await opened.db.update(localServerFileRecoveries).set({ fileName: '../../outside.txt' }).where(eq(localServerFileRecoveries.id, recovery!.id)).run()
    await expect(service.restoreRecovery(managedId, userId, recovery!.id, changed.sha256!)).rejects.toMatchObject({ code: 'FILE_RECOVERY_UNSAFE' })
    expect(await readFile(join(serverDirectory, 'readme.txt'), 'utf8')).toBe('changed safely\n')
    expect(await readFile(outside, 'utf8')).toBe('outside stays private')
  })

  it('rejects traversal, symlink, hard-link, protected-path and imported-server access', async () => {
    await symlink(outside, join(serverDirectory, 'escape.txt'))
    await link(join(serverDirectory, 'readme.txt'), join(serverDirectory, 'hardlink.txt'))
    await expect(service.list(managedId, '../outside', userId)).rejects.toMatchObject({ code: 'FILE_PATH_REJECTED' })
    await expect(service.list(managedId, '/etc', userId)).rejects.toMatchObject({ code: 'FILE_PATH_REJECTED' })
    await expect(service.read(managedId, 'escape.txt', userId)).rejects.toMatchObject({ code: 'FILE_UNSAFE' })
    await expect(service.read(managedId, 'hardlink.txt', userId)).rejects.toMatchObject({ code: 'FILE_UNSAFE' })
    await expect(service.read(managedId, 'server.jar', userId)).resolves.toMatchObject({ contentState: 'read-only', text: 'protected jar placeholder' })
    await expect(service.read(managedId, 'rcon.password', userId)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.read(managedId, 'server.properties', userId)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.download(managedId, 'server.properties', userId)).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.trash(managedId, userId, 'world')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.trash(managedId, userId, 'server.jar')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.move(managedId, userId, 'readme.txt', 'mods/readme.txt')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await expect(service.list(importedId, '', userId)).rejects.toMatchObject({ code: 'SERVER_NOT_PANEL_MANAGED' })
    await expect(service.create(importedId, userId, 'new.txt', 'file')).rejects.toMatchObject({ code: 'SERVER_NOT_PANEL_MANAGED' })
    expect(await readFile(outside, 'utf8')).toBe('outside stays private')
  })

  it('does not move a folder that contains protected assets or unsafe links', async () => {
    await mkdir(join(serverDirectory, 'bundle', 'mods'), { recursive: true })
    await writeFile(join(serverDirectory, 'bundle', 'mods', 'addon.jar'), 'mod')
    await expect(service.move(managedId, userId, 'bundle', 'other-bundle')).rejects.toMatchObject({ code: 'FILE_PROTECTED' })
    await symlink(outside, join(serverDirectory, 'bundle', 'escape.txt'))
    await rm(join(serverDirectory, 'bundle', 'mods'), { recursive: true })
    await expect(service.trash(managedId, userId, 'bundle')).rejects.toMatchObject({ code: 'FILE_UNSAFE' })
    expect(await readFile(outside, 'utf8')).toBe('outside stays private')
  })
})
