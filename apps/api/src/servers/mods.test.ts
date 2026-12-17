import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { localServerEvents, localServers, users } from '../db/schema.js'
import { openDatabase } from '../db/client.js'
import { ServerRegistry } from './registry.js'
import { ServerProcessManager } from './processes.js'
import { inspectModJar, ServerModsError, ServerModsService } from './mods.js'

function crc32(buffer: Buffer): number {
  let value = 0xffffffff
  for (const byte of buffer) {
    value ^= byte
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}

function makeJar(entries: Record<string, string>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name)
    const contents = Buffer.from(text)
    const crc = crc32(contents)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(contents.byteLength, 18)
    local.writeUInt32LE(contents.byteLength, 22)
    local.writeUInt16LE(nameBytes.byteLength, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBytes, contents)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x0314, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(contents.byteLength, 20)
    central.writeUInt32LE(contents.byteLength, 24)
    central.writeUInt16LE(nameBytes.byteLength, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, nameBytes)
    localOffset += local.byteLength + nameBytes.byteLength + contents.byteLength
  }
  const centralDirectory = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralDirectory.byteLength, 12)
  eocd.writeUInt32LE(localOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralDirectory, eocd])
}

describe('managed server mod files', () => {
  let temp: string
  let opened: Awaited<ReturnType<typeof openDatabase>>
  let registry: ServerRegistry
  let processes: ServerProcessManager
  let service: ServerModsService
  let userId: string
  let fabricId: string
  let importedId: string
  let vanillaId: string
  let fabricDirectory: string
  let importedDirectory: string

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'mmsmanager-mods-'))
    opened = await openDatabase({ path: join(temp, 'state.sqlite') })
    registry = new ServerRegistry(opened.db, temp, { MMSMANAGER_SERVER_ROOT: join(temp, 'servers') })
    await registry.prepare()
    userId = randomUUID()
    const now = new Date().toISOString()
    await opened.db.insert(users).values({ id: userId, username: 'mods-owner', usernameKey: 'mods-owner', displayName: 'Mods Owner', role: 'administrator', passwordHash: 'test-only-hash', createdAt: now, updatedAt: now, passwordChangedAt: now }).run()
    fabricId = randomUUID()
    importedId = randomUUID()
    vanillaId = randomUUID()
    fabricDirectory = join(registry.managedRoot, 'fabric-fixture')
    importedDirectory = join(registry.managedRoot, 'imported-fixture')
    const vanillaDirectory = join(registry.managedRoot, 'vanilla-fixture')
    await Promise.all([mkdir(fabricDirectory), mkdir(importedDirectory), mkdir(vanillaDirectory)])
    const serverRow = (id: string, name: string, directory: string, software: 'fabric' | 'vanilla', source: 'created' | 'imported', managed: boolean) => ({
      id, name, directory, source, software, version: '1.21.4', jarName: 'server.jar', javaPath: null, javaMajor: null,
      minMemoryMb: 512, maxMemoryMb: 1024, port: null, eula: 'accepted' as const, managed,
      worldFolders: '[]', createdBy: userId, createdAt: now, updatedAt: now,
    })
    await opened.db.insert(localServers).values([
      serverRow(fabricId, 'Fabric Fixture', fabricDirectory, 'fabric', 'created', true),
      serverRow(importedId, 'Imported Fabric', importedDirectory, 'fabric', 'imported', false),
      serverRow(vanillaId, 'Vanilla Fixture', vanillaDirectory, 'vanilla', 'created', true),
    ]).run()
    processes = new ServerProcessManager(opened.db, registry)
    await processes.prepare()
    service = new ServerModsService(opened.db, registry, processes)
  })

  afterEach(async () => {
    try { await processes?.shutdown() } finally {
      opened?.native.close()
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('reads bounded Fabric/Paper metadata and leaves archives without metadata unknown', async () => {
    const fabricPath = join(temp, 'fabric.jar')
    const paperPath = join(temp, 'paper.jar')
    const forgePath = join(temp, 'forge.jar')
    const neoForgePath = join(temp, 'neoforge.jar')
    const unknownPath = join(temp, 'unknown.jar')
    await writeFile(fabricPath, makeJar({ 'META-INF/': '', 'fabric.mod.json': JSON.stringify({ id: 'map_markers', name: 'Map Markers', version: '2.4.1', depends: { minecraft: '>=1.21', fabricloader: '>=0.16', cloth_config: '*' } }) }))
    await writeFile(paperPath, makeJar({ 'plugin.yml': 'name: FixturePlugin\nversion: 1.3.0\nmain: example.Plugin\napi-version: "1.21"\ndepend:\n  - LuckPerms\nsoftdepend: [PlaceholderAPI]\n' }))
    await writeFile(forgePath, makeJar({ 'META-INF/mods.toml': '[[mods]]\nmodId="forge_fixture"\ndisplayName="Forge Fixture"\nversion="1.2.3"\n' }))
    await writeFile(neoForgePath, makeJar({ 'META-INF/neoforge.mods.toml': '[[mods]]\nmodId="neoforge_fixture"\ndisplayName="NeoForge Fixture"\nversion="2.3.4"\n' }))
    await writeFile(unknownPath, makeJar({ 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n' }))
    await expect(inspectModJar(fabricPath)).resolves.toMatchObject({ metadataKind: 'fabric', metadataState: 'known', modId: 'map_markers', artifactVersion: '2.4.1', minecraftConstraint: '>=1.21', loaderConstraint: '>=0.16', dependencies: ['minecraft', 'fabricloader', 'cloth_config'] })
    await expect(inspectModJar(paperPath)).resolves.toMatchObject({ metadataKind: 'paper', metadataState: 'known', modId: 'FixturePlugin', artifactVersion: '1.3.0', minecraftConstraint: '1.21', dependencies: ['LuckPerms', 'PlaceholderAPI'] })
    await expect(inspectModJar(forgePath)).resolves.toMatchObject({ metadataKind: 'forge', metadataState: 'known', modId: 'forge_fixture', artifactVersion: '1.2.3' })
    await expect(inspectModJar(neoForgePath)).resolves.toMatchObject({ metadataKind: 'neoforge', metadataState: 'known', modId: 'neoforge_fixture', artifactVersion: '2.3.4' })
    await expect(inspectModJar(unknownPath)).resolves.toMatchObject({ metadataKind: 'unknown', metadataState: 'unknown', modId: null })
  })

  it('uploads, disables, re-enables, quarantines and restores exact JAR bytes', async () => {
    const fileName = 'fabric-api-0.92.13+1.20.1.jar'
    const bytes = makeJar({ 'fabric.mod.json': JSON.stringify({ id: 'fixture_fabric_api', name: 'Fabric API fixture', version: '0.92.13+1.20.1', depends: { minecraft: '1.20.1' } }) })
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const uploaded = await service.upload(fabricId, userId, fileName, Readable.from([bytes]), () => false)
    expect(uploaded.items).toHaveLength(1)
    expect(uploaded.items[0]).toMatchObject({ fileName, state: 'enabled', modId: 'fixture_fabric_api', artifactVersion: '0.92.13+1.20.1' })
    await expect(service.upload(fabricId, userId, fileName, Readable.from([bytes]), () => false)).rejects.toMatchObject({ code: 'MOD_DUPLICATE' })

    const disabled = await service.setEnabled(fabricId, userId, fileName, false)
    expect(disabled.items.map((item) => item.state)).toEqual(['disabled'])
    const disabledPath = join(fabricDirectory, '.mmsmanager', 'disabled-mods', 'fabric')
    const disabledName = (await readdir(disabledPath))[0]!
    expect(await readFile(join(disabledPath, disabledName))).toEqual(bytes)
    const enabled = await service.setEnabled(fabricId, userId, fileName, true)
    expect(enabled.items[0]?.state).toBe('enabled')
    expect(await readFile(join(fabricDirectory, 'mods', fileName))).toEqual(bytes)

    const quarantined = await service.quarantine(fabricId, userId, fileName)
    expect(quarantined.items).toHaveLength(1)
    expect(quarantined.items[0]).toMatchObject({ state: 'quarantined', fileName })
    const quarantineId = quarantined.items[0]!.id
    const quarantinePath = join(fabricDirectory, '.mmsmanager', 'quarantine', 'mods', `${quarantineId}--${fileName}`)
    expect(await readFile(quarantinePath)).toEqual(bytes)
    const restored = await service.restoreQuarantine(fabricId, userId, quarantineId)
    expect(restored.items).toMatchObject([{ state: 'enabled', fileName, modId: 'fixture_fabric_api' }])
    expect(await readFile(join(fabricDirectory, 'mods', fileName))).toEqual(bytes)
    const events = await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, fabricId)).all()
    expect(events.map((event) => event.action)).toEqual(['mod-uploaded', 'mod-uploaded', 'mod-disabled', 'mod-enabled', 'mod-quarantined', 'mod-restored'])
    expect(JSON.parse(events[0]!.detail)).toMatchObject({ fileName, sha256 })
    expect(JSON.parse(events[4]!.detail)).toMatchObject({ fileName, sha256 })
    expect((await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, fabricId)).all()).some((event) => event.detail.includes(bytes.toString('base64')))).toBe(false)
  })

  it('discovers a manually placed plus-named JAR and preserves it through reversible operations', async () => {
    const fileName = 'fabric-api-0.92.13+1.20.1.jar'
    const bytes = makeJar({ 'fabric.mod.json': JSON.stringify({ id: 'fixture_fabric_api', name: 'Fabric API fixture', version: '0.92.13+1.20.1' }) })
    const mods = join(fabricDirectory, 'mods')
    await mkdir(mods)
    await writeFile(join(mods, fileName), bytes)
    expect((await service.list(fabricId)).items).toMatchObject([{ fileName, state: 'enabled', metadataState: 'known', artifactVersion: '0.92.13+1.20.1' }])
    expect(await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, fabricId)).all()).toEqual([])
    await expect(service.upload(fabricId, userId, fileName, Readable.from([bytes]), () => false)).rejects.toMatchObject({ code: 'MOD_DUPLICATE' })
    expect((await service.setEnabled(fabricId, userId, fileName, false)).items).toMatchObject([{ fileName, state: 'disabled' }])
    expect((await service.setEnabled(fabricId, userId, fileName, true)).items).toMatchObject([{ fileName, state: 'enabled' }])
    const quarantined = await service.quarantine(fabricId, userId, fileName)
    expect(quarantined.items).toMatchObject([{ fileName, state: 'quarantined' }])
    await writeFile(join(mods, fileName), bytes)
    await expect(service.restoreQuarantine(fabricId, userId, quarantined.items[0]!.id)).rejects.toMatchObject({ code: 'MOD_DUPLICATE' })
    expect(await readFile(join(mods, fileName))).toEqual(bytes)
    await rm(join(mods, fileName))
    expect((await service.restoreQuarantine(fabricId, userId, quarantined.items[0]!.id)).items).toMatchObject([{ fileName, state: 'enabled' }])
    expect(await readFile(join(mods, fileName))).toEqual(bytes)
  })

  it('rejects malformed, traversal-bearing, duplicate and oversized metadata without leaving partial files', async () => {
    const malformedPath = join(temp, 'invalid.jar')
    const traversalPath = join(temp, 'traversal.jar')
    const hugeMetadataPath = join(temp, 'huge.jar')
    await writeFile(malformedPath, Buffer.from('not a jar'))
    await writeFile(traversalPath, makeJar({ '../fabric.mod.json': '{}' }))
    await writeFile(hugeMetadataPath, makeJar({ 'fabric.mod.json': JSON.stringify({ id: 'x', name: 'x', version: '1', extra: 'a'.repeat(65_536) }) }))
    await expect(inspectModJar(malformedPath)).rejects.toBeInstanceOf(ServerModsError)
    await expect(inspectModJar(traversalPath)).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' })
    await expect(inspectModJar(hugeMetadataPath)).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' })
    for (const name of ['../escape.jar', 'a/b.jar', 'a\\b.jar', 'a\0b.jar', '+bad.jar', 'bad .jar', 'bad..jar', 'bad%2B.jar', 'bad+.zip', 'a'.repeat(177) + '.jar']) {
      await expect(service.upload(fabricId, userId, name, Readable.from([Buffer.from('bad')]), () => false)).rejects.toMatchObject({ code: 'INVALID_FILENAME' })
      await expect(service.setEnabled(fabricId, userId, name, false)).rejects.toMatchObject({ code: 'INVALID_FILENAME' })
    }
    await expect(service.upload(fabricId, userId, 'invalid.jar', Readable.from([Buffer.from('bad')]), () => false)).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' })
    expect(await readdir(join(fabricDirectory, 'mods'))).toEqual([])
  })

  const fabricJar = (id: string, version: string) => makeJar({ 'fabric.mod.json': JSON.stringify({ id, name: 'Fixture', version }) })
  const stream = (bytes: Buffer) => Readable.from([bytes])

  it('previews without installing and adds the reviewed JAR with the original metadata and audit', async () => {
    const bytes = fabricJar('new_mod', '1')
    const name = 'new+mod.JAR'
    const checked = await service.reviewUpload(fabricId, userId, name, stream(bytes), () => false)
    expect(checked).toMatchObject({ conflict: null, modId: 'new_mod', modIdConflicts: [] })
    expect((await service.list(fabricId)).items).toEqual([])
    await expect(service.installReviewedUpload(fabricId, userId, name, stream(bytes), () => false, {
      decision: 'add', token: checked.token,
    })).resolves.toEqual({ installed: true, restartRequired: false })
    expect(await readFile(join(fabricDirectory, 'mods', name))).toEqual(bytes)
    expect(await readdir(join(fabricDirectory, '.mmsmanager', 'mod-upload'))).toEqual([])
    expect(opened.db.select().from(localServerEvents).all().filter((event) => event.outcome === 'success')
      .map((event) => ({ action: event.action, detail: JSON.parse(event.detail) }))).toMatchObject([{
      action: 'mod-uploaded', detail: { fileName: name, sha256: createHash('sha256').update(bytes).digest('hex') },
    }])
  })

  it('requires explicit Replace for a case-insensitive conflict and preserves the disabled path and state', async () => {
    const original = fabricJar('same_mod', '1')
    const replacement = fabricJar('same_mod', '2')
    const oldName = 'Existing.jar'
    const name = 'existing.JAR'
    await service.upload(fabricId, userId, oldName, stream(original), () => false)
    await service.setEnabled(fabricId, userId, oldName, false)
    const disabled = join(fabricDirectory, '.mmsmanager', 'disabled-mods', 'fabric')
    const path = join(disabled, (await readdir(disabled))[0]!)
    const checked = await service.reviewUpload(fabricId, userId, name, stream(replacement), () => false)
    expect(checked.conflict).toEqual({ fileName: oldName, state: 'disabled' })
    await expect(service.installReviewedUpload(fabricId, userId, name, stream(replacement), () => false, {
      decision: 'add', token: checked.token,
    })).rejects.toMatchObject({ code: 'MOD_DUPLICATE' })
    expect(await readFile(path)).toEqual(original)
    await service.installReviewedUpload(fabricId, userId, name, stream(replacement), () => false, {
      decision: 'replace', token: checked.token,
    })
    expect(await readFile(path)).toEqual(replacement)
    expect(await readdir(join(fabricDirectory, 'mods'))).toEqual([])
    expect((await service.list(fabricId)).items).toMatchObject([{ fileName: oldName, state: 'disabled', artifactVersion: '2' }])
    expect(opened.db.select().from(localServerEvents).all().filter((event) => event.action === 'mod-replaced').map((event) => event.outcome)).toEqual(['success'])
  })

  it('leaves old bytes unchanged when input is invalid, large, or cancelled, and clears staged files', async () => {
    const old = fabricJar('keep', '1')
    const newer = fabricJar('keep', '2')
    const path = join(fabricDirectory, 'mods', 'keep.jar')
    await service.upload(fabricId, userId, 'keep.jar', stream(old), () => false)
    const checked = await service.reviewUpload(fabricId, userId, 'keep.jar', stream(newer), () => false)
    const decision = { decision: 'replace', token: checked.token } as const
    await expect(service.installReviewedUpload(fabricId, userId, 'keep.jar', stream(Buffer.from('Not a JAR')), () => false, decision))
      .rejects.toMatchObject({ code: 'INVALID_ARCHIVE' })
    await expect(service.installReviewedUpload(fabricId, userId, 'keep.jar', stream(newer), () => true, decision))
      .rejects.toMatchObject({ code: 'MOD_TOO_LARGE' })
    await expect(service.installReviewedUpload(fabricId, userId, 'keep.jar', stream(newer), () => false, decision, AbortSignal.abort()))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(await readFile(path)).toEqual(old)
    expect(await readdir(join(fabricDirectory, '.mmsmanager', 'mod-upload'))).toEqual([])
  })

  it('restores the original bytes and removes temporary links if auditing a replacement fails', async () => {
    const old = fabricJar('keep', '1')
    const newer = fabricJar('keep', '2')
    await service.upload(fabricId, userId, 'keep.jar', stream(old), () => false)
    const path = join(fabricDirectory, 'mods', 'keep.jar')
    const before = await lstat(path)
    const checked = await service.reviewUpload(fabricId, userId, 'keep.jar', stream(newer), () => false)
    opened.native.exec(`CREATE TRIGGER reject_fixture_audit BEFORE INSERT ON local_server_events
      WHEN NEW.action = 'mod-replaced' AND NEW.outcome = 'success'
      BEGIN SELECT RAISE(FAIL, 'fixture audit failure'); END`)
    await expect(service.installReviewedUpload(fabricId, userId, 'keep.jar', stream(newer), () => false,
      { decision: 'replace', token: checked.token })).rejects.toThrow('fixture audit failure')
    expect(await readFile(path)).toEqual(old)
    expect(await lstat(path)).toMatchObject({ ino: before.ino, nlink: 1 })
    expect(await readdir(join(fabricDirectory, '.mmsmanager', 'mod-recovery'))).toEqual([])
    expect(opened.db.select().from(localServerEvents).all().filter((event) => event.action === 'mod-replaced').map((event) => event.outcome)).toEqual(['failure'])
  })

  it('rejects stale preflights if the candidate is swapped or the original is edited', async () => {
    const old = fabricJar('keep', '1')
    const newer = fabricJar('keep', '2')
    const changed = fabricJar('keep', '3')
    await service.upload(fabricId, userId, 'keep.jar', stream(old), () => false)
    const path = join(fabricDirectory, 'mods', 'keep.jar')
    const checked = await service.reviewUpload(fabricId, userId, 'keep.jar', stream(newer), () => false)
    const decision = { decision: 'replace', token: checked.token } as const
    await expect(service.installReviewedUpload(fabricId, userId, 'keep.jar', stream(changed), () => false, decision))
      .rejects.toMatchObject({ code: 'MOD_UPLOAD_CHANGED' })
    expect(await readFile(path)).toEqual(old)
    await rm(path)
    await writeFile(path, changed)
    await expect(service.installReviewedUpload(fabricId, userId, 'keep.jar', stream(newer), () => false, decision))
      .rejects.toMatchObject({ code: 'MOD_UPLOAD_CHANGED' })
    expect(await readFile(path)).toEqual(changed)
  })

  it('reports modId conflicts across different names and prevents stale adds after an earlier install', async () => {
    const bytes = fabricJar('same_id', '1')
    const a = await service.reviewUpload(fabricId, userId, 'a.jar', stream(bytes), () => false)
    const b = await service.reviewUpload(fabricId, userId, 'b.jar', stream(bytes), () => false)
    await service.installReviewedUpload(fabricId, userId, 'a.jar', stream(bytes), () => false, { decision: 'add', token: a.token })
    const fresh = await service.reviewUpload(fabricId, userId, 'b.jar', stream(bytes), () => false)
    expect(fresh).toMatchObject({ conflict: null, modId: 'same_id', modIdConflicts: [{ fileName: 'a.jar', state: 'enabled' }] })
    await expect(service.installReviewedUpload(fabricId, userId, 'b.jar', stream(bytes), () => false, { decision: 'add', token: b.token }))
      .rejects.toMatchObject({ code: 'MOD_ID_CONFLICT' })
    expect(await readdir(join(fabricDirectory, 'mods'))).toEqual(['a.jar'])
  })

  it('keeps imports read only, rejects unsupported loaders and refuses symlinked mod directories', async () => {
    await expect(service.setEnabled(importedId, userId, 'anything.jar', false)).rejects.toMatchObject({ code: 'SERVER_NOT_PANEL_MANAGED' })
    await expect(service.list(vanillaId)).resolves.toMatchObject({ supported: false, loader: 'unsupported', items: [] })
    await expect(service.setEnabled(vanillaId, userId, 'anything.jar', false)).rejects.toMatchObject({ code: 'MODS_UNSUPPORTED' })
    const external = join(temp, 'external-mods')
    await mkdir(external)
    await rm(join(fabricDirectory, 'mods'), { recursive: true, force: true })
    await symlink(external, join(fabricDirectory, 'mods'))
    await expect(service.list(fabricId)).rejects.toMatchObject({ code: 'UNSAFE_DIRECTORY' })
    const linked = await lstat(join(fabricDirectory, 'mods'))
    expect(linked.isSymbolicLink()).toBe(true)
  })
})
