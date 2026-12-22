import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { openDatabase } from '../db/client.js'
import { localServerBackups, localServerEvents, localServerRuntime, localServers, users } from '../db/schema.js'
import { JavaRuntimeRegistry } from './java.js'
import { ServerProcessManager } from './processes.js'
import { ServerRegistry } from './registry.js'
import { ServerBackupService } from './backups.js'
import { ServerInstallService } from './install.js'
import { inFileScope } from './scoped-filesystem.js'
import { ServerSoftwareError, ServerSoftwareService } from './software.js'

async function fixtureArchive(files: Record<string, string>): Promise<Buffer> {
  const checksumTable = Array.from({ length: 256 }, (_, value) => {
    let crc = value
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : crc >>> 1
    return crc >>> 0
  })
  const checksum = (bytes: Buffer) => {
    let crc = 0xffffffff
    for (const byte of bytes) crc = (crc >>> 8) ^ checksumTable[(crc ^ byte) & 0xff]!
    return (crc ^ 0xffffffff) >>> 0
  }
  const local: Buffer[] = []
  const central: Buffer[] = []
  let localOffset = 0
  for (const [name, value] of Object.entries(files)) {
    const filename = Buffer.from(name)
    const content = Buffer.from(value)
    const crc = checksum(content)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0); localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt32LE(crc, 14); localHeader.writeUInt32LE(content.length, 18); localHeader.writeUInt32LE(content.length, 22)
    localHeader.writeUInt16LE(filename.length, 26)
    local.push(localHeader, filename, content)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0); centralHeader.writeUInt16LE(20, 4); centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt32LE(crc, 16); centralHeader.writeUInt32LE(content.length, 20); centralHeader.writeUInt32LE(content.length, 24)
    centralHeader.writeUInt16LE(filename.length, 28); centralHeader.writeUInt32LE(localOffset, 42)
    central.push(centralHeader, filename)
    localOffset += localHeader.length + filename.length + content.length
  }
  const centralDirectory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(centralDirectory.length, 12); end.writeUInt32LE(localOffset, 16)
  return Buffer.concat([...local, centralDirectory, end])
}

describe('managed server software changes', () => {
  let temp: string
  let root: string
  let serverDirectory: string
  let opened: Awaited<ReturnType<typeof openDatabase>>
  let servers: ServerRegistry
  let processes: ServerProcessManager
  let backups: ServerBackupService
  let installs: ServerInstallService
  let software: ServerSoftwareService
  let java: JavaRuntimeRegistry
  let actorId: string
  let serverId: string
  let jarBytes: Buffer

  beforeEach(async () => {
    jarBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5])
    temp = await mkdtemp(join(tmpdir(), 'mmsmanager-software-'))
    root = join(temp, 'servers')
    opened = await openDatabase({ path: join(temp, 'state.sqlite') })
    servers = new ServerRegistry(opened.db, temp, { MMSMANAGER_SERVER_ROOT: root })
    await servers.prepare()
    processes = new ServerProcessManager(opened.db, servers)
    await processes.prepare()
    backups = new ServerBackupService(opened.db, servers, processes)
    await backups.prepare()
    java = new JavaRuntimeRegistry(async () => [])
    const fakeJava = join(temp, 'fake-java')
    await writeFile(fakeJava, '#!/bin/sh\necho \'openjdk version "21.0.4" 2024-07-16\' >&2\n')
    await chmod(fakeJava, 0o700)
    await java.probe(fakeJava)
    const fetch = async (input: string | URL): Promise<Response> => {
      const url = String(input)
      if (url === 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json') return Response.json({ versions: [{ id: '1.21.4', type: 'release', url: 'https://piston-meta.mojang.com/version.json' }] })
      if (url === 'https://piston-meta.mojang.com/version.json') return Response.json({ id: '1.21.4', javaVersion: { majorVersion: 21 }, downloads: { server: { url: 'https://piston-data.mojang.com/server.jar', size: jarBytes.byteLength, sha1:createHash('sha1').update(jarBytes).digest('hex') } } })
      if (url === 'https://piston-data.mojang.com/server.jar') return new Response(jarBytes, { headers: { 'content-type': 'application/java-archive', 'content-length': String(jarBytes.byteLength) } })
      throw new Error(`Unexpected software replacement fixture URL: ${url}`)
    }
    installs = new ServerInstallService(opened.db, servers, java, { fetch })
    software = new ServerSoftwareService(opened.db, servers, processes, backups, installs)
    actorId = randomUUID()
    serverId = randomUUID()
    const at = new Date().toISOString()
    await opened.db.insert(users).values({ id: actorId, username: 'software-admin', usernameKey: 'software-admin', displayName: 'Software Admin', role: 'administrator', passwordHash: 'fixture-only', createdAt: at, updatedAt: at, passwordChangedAt: at }).run()
    serverDirectory = join(root, 'managed-software-fixture')
    await mkdir(join(serverDirectory, 'mods'), { recursive: true })
    await mkdir(join(serverDirectory, 'world'), { recursive: true })
    await writeFile(join(serverDirectory, 'server.jar'), 'previous server core')
    await writeFile(join(serverDirectory, 'start.sh'), '#!/bin/sh\n# previous core launcher\n')
    await writeFile(join(serverDirectory, 'server.properties'), 'server-port=25601\nlevel-name=world\n')
    await writeFile(join(serverDirectory, 'world', 'level.dat'), 'world data stays')
    await writeFile(join(serverDirectory, 'mods', 'example.jar'), 'mod stays')
    await opened.db.insert(localServers).values({
      id: serverId, name: 'Software Fixture', directory: serverDirectory, source: 'created', software: 'paper', loader: null,
      version: '1.21.4', jarName: 'server.jar', javaPath: java.list()[0]!.path, javaMajor: 21, requiredJavaMajor: 21,
      minMemoryMb: 512, maxMemoryMb: 2048, jvmOptionsJson: '{"collector":"default","maxGCPauseMs":null,"parallelGcThreads":null,"alwaysPreTouch":false,"disableExplicitGc":false}',
      startScriptSha256: null, port: 25601, eula: 'accepted', managed: true, worldFolders: '["world"]', createdBy: actorId, createdAt: at, updatedAt: at,
    }).run()
    await opened.db.insert(localServerRuntime).values({ serverId, status: 'stopped', processPid: null, processStartMarker: null, processBootId: null, startedAt: null, updatedAt: at, lastExitCode: null, errorMessage: null, restartRequired: false }).run()
  })

  afterEach(async () => {
    opened.native.close()
    await rm(temp, { recursive: true, force: true })
  })

  it('uses bounded JAR metadata instead of filenames or the registered version for detection', async () => {
    await writeFile(join(serverDirectory, 'server.jar'), await fixtureArchive({
      'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: io.papermc.paperclip.Main\n',
      'version.json': JSON.stringify({ id: '1.21.4' }),
    }))
    await opened.db.update(localServers).set({ version: '1.21.1' }).where(eq(localServers.id, serverId)).run()
    expect(await software.inspect(serverId)).toMatchObject({ detectedSoftware: 'paper', detectedVersion: '1.21.4', registeredVersion: '1.21.1', registrationMatches: false })
    await software.correctRegistration(serverId, { software: 'paper', version: '1.21.4', loaderVersion: null, confirmation: 'Software Fixture' }, actorId)
    expect(await software.inspect(serverId)).toMatchObject({ registrationMatches: true })

    await writeFile(join(serverDirectory, 'server.jar'), await fixtureArchive({ 'META-INF/MANIFEST.MF': 'Main-Class: net.fabricmc.loader.impl.launch.server.FabricServerLauncher\n' }))
    expect(await software.inspect(serverId)).toMatchObject({ detectedSoftware: 'fabric', detectedVersion: null, registrationMatches: false })
    await expect(software.correctRegistration(serverId, { software: 'fabric', version: '1.21.4', loaderVersion: null, confirmation: 'Software Fixture' }, actorId)).rejects.toMatchObject({ code: 'SOFTWARE_FILES_CHANGED' })

    await writeFile(join(serverDirectory, 'server.jar'), await fixtureArchive({
      'META-INF/MANIFEST.MF': 'Main-Class: net.fabricmc.installer.ServerLauncher\n',
      'install.properties': 'fabric-loader-version=0.20.1\ngame-version=1.20.1\n',
    }))
    expect(await software.inspect(serverId)).toMatchObject({ detectedSoftware: 'fabric', detectedVersion: '1.20.1', loaderVersion: '0.20.1', registrationMatches: false })

    const second = join(serverDirectory, 'paper.jar')
    await writeFile(second, await fixtureArchive({ 'META-INF/MANIFEST.MF': 'Main-Class: io.papermc.paperclip.Main\n' }))
    expect(await software.inspect(serverId)).toMatchObject({ detectedSoftware: null, detectedVersion: null })
    await rm(second)
    await rm(join(serverDirectory, 'server.jar'))
    await symlink(join(serverDirectory, 'mods', 'example.jar'), join(serverDirectory, 'paper.jar'))
    expect(await software.inspect(serverId)).toMatchObject({ detectedSoftware: null, detectedVersion: null })
  })

  const scoped=<T>(fn:()=>Promise<T>)=>inFileScope([root,join(temp,'node-software-recovery'),join(temp,'server-backups'),join(temp,'properties-backups')],fn,1024)
  const watch=(ctl=new AbortController())=>({signal:ctl.signal,started:()=>{},publishing:()=>{}})
  const update=()=>({software:'vanilla' as const,version:'1.21.4',confirmation:'Software Fixture',compatibilityAcknowledged:true as const})

  it('publishes two consecutive verified node upgrades without polluting or blocking complete backups',async()=>{
    jarBytes=await fixtureArchive({'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\nMain-Class: net.minecraft.bundler.Main\n','version.json':'{"id":"1.21.4"}'})
    const initial=await readFile(join(serverDirectory,'start.sh')),world=await readFile(join(serverDirectory,'world','level.dat'))
    for(let i=0;i<2;i++){
      const changed=await scoped(()=>software.replace(serverId,update(),actorId,watch()))
      expect(await scoped(()=>backups.preview(serverId,changed.backupId,true))).toMatchObject({integrityValid:true,canRestore:true})
      expect(await readFile(join(serverDirectory,'server.jar'))).toEqual(jarBytes)
    }
    const full=await scoped(()=>backups.create(serverId,actorId))
    expect(await scoped(()=>backups.preview(serverId,full.id,true))).toMatchObject({integrityValid:true,canRestore:true})
    expect(await readFile(join(serverDirectory,'world','level.dat'))).toEqual(world)
    expect(await readFile(join(serverDirectory,'start.sh'))).toEqual(initial)
    await expect(scoped(()=>software.rollback(serverId,'Software Fixture',actorId))).rejects.toMatchObject({code:'SOFTWARE_ROLLBACK_UNAVAILABLE'})
  })
  it('rejects a JAR with a corrupt inner entry even when HTTP size and upstream digest match',async()=>{
    jarBytes=await fixtureArchive({'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\n','fixture.txt':'fixture payload'})
    jarBytes[jarBytes.indexOf('fixture payload')]=0
    await expect(scoped(()=>software.replace(serverId,update(),actorId,watch()))).rejects.toMatchObject({code:'SOFTWARE_STAGE_INVALID'})
    expect(await readFile(join(serverDirectory,'server.jar'),'utf8')).toBe('previous server core')
  })
  it('refuses overlap with a registered world, even before a level.dat is generated',async()=>{
    await opened.db.update(localServers).set({worldFolders:'["libraries"]'}).where(eq(localServers.id,serverId)).run()
    await expect(scoped(()=>software.replace(serverId,update(),actorId,watch()))).rejects.toMatchObject({code:'SOFTWARE_WORLD_OVERLAP'})
    expect(await readFile(join(serverDirectory,'server.jar'),'utf8')).toBe('previous server core')
  })
  it('cancels an active staged request without publishing or altering existing game files',async()=>{
    const ctl=new AbortController(),w={...watch(ctl),started:()=>ctl.abort()}
    await expect(scoped(()=>software.replace(serverId,update(),actorId,w))).rejects.toMatchObject({code:'INSTALL_CANCELLED'})
    expect(await readFile(join(serverDirectory,'server.jar'),'utf8')).toBe('previous server core')
    expect(await readFile(join(serverDirectory,'mods','example.jar'),'utf8')).toBe('mod stays')
  })
  it('creates a verified pre-change backup, replaces only the server core and restores the previous core on rollback', async () => {
    const originalWorld = await readFile(join(serverDirectory, 'world', 'level.dat'))
    const originalMod = await readFile(join(serverDirectory, 'mods', 'example.jar'))
    const result = await software.replace(serverId, { software: 'vanilla', version: '1.21.4', confirmation: 'Software Fixture', compatibilityAcknowledged: true }, actorId)
    expect(result).toMatchObject({ serverId, software: 'vanilla', version: '1.21.4' })
    expect(await opened.db.select().from(localServerBackups).where(eq(localServerBackups.id, result.backupId)).get()).toMatchObject({ serverId, kind: 'pre-restore', origin: 'system' })
    expect(await readFile(join(serverDirectory, 'server.jar'))).toEqual(jarBytes)
    expect(await readFile(join(serverDirectory, 'world', 'level.dat'))).toEqual(originalWorld)
    expect(await readFile(join(serverDirectory, 'mods', 'example.jar'))).toEqual(originalMod)
    expect(await opened.db.select().from(localServers).where(eq(localServers.id, serverId)).get()).toMatchObject({ software: 'vanilla', loader: null, version: '1.21.4', jarName: 'server.jar', managed: true })
    expect((await software.inspect(serverId)).rollbackAvailable).toBe(true)
    const replacementEvent = (await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, serverId)).all()).find((event) => event.action === 'server-software-replaced')
    expect(replacementEvent?.action).toBe('server-software-replaced')
    await opened.db.insert(localServerEvents).values({
      serverId, actorUserId: actorId, action: 'server-software-recovery-required', outcome: 'failure',
      occurredAt: new Date(Date.now() - 1).toISOString(), detail: replacementEvent!.detail,
    }).run()
    expect((await software.inspect(serverId)).rollbackAvailable).toBe(true)
    const rollbackId = (JSON.parse(replacementEvent!.detail) as { rollbackId: string }).rollbackId
    const rollbackDirectory = join(serverDirectory, '.mmsmanager', 'software-rollback', rollbackId)
    const forwardDirectory = join(rollbackDirectory, 'forward-core')
    await mkdir(forwardDirectory)
    await rename(join(serverDirectory, 'server.jar'), join(forwardDirectory, 'server.jar'))
    await rename(join(rollbackDirectory, 'server.jar'), join(serverDirectory, 'server.jar'))
    expect(await software.rollback(serverId, 'Software Fixture', actorId)).toMatchObject({ serverId, rolledBackTo: 'paper', version: '1.21.4' })
    expect(await readFile(join(serverDirectory, 'server.jar'), 'utf8')).toBe('previous server core')
    expect(await readFile(join(serverDirectory, 'start.sh'), 'utf8')).toContain('previous core launcher')
    expect(await readFile(join(serverDirectory, 'world', 'level.dat'))).toEqual(originalWorld)
    expect(await readFile(join(serverDirectory, 'mods', 'example.jar'))).toEqual(originalMod)
    expect(await opened.db.select().from(localServers).where(eq(localServers.id, serverId)).get()).toMatchObject({ software: 'paper', loader: null, version: '1.21.4', jarName: 'server.jar' })
    expect((await software.inspect(serverId)).rollbackAvailable).toBe(false)
    expect((await opened.db.select().from(localServerEvents).where(eq(localServerEvents.serverId, serverId)).all()).map((event) => event.action)).toEqual(expect.arrayContaining(['server-software-replaced', 'server-software-rolled-back']))
  })

  it('does not replace any core files if the official artifact fails validation', async () => {
    const previousJar = await readFile(join(serverDirectory, 'server.jar'))
    const badArtifact = Buffer.from('not an archive')
    const badSha1 = createHash('sha1').update(badArtifact).digest('hex')
    const invalidFetch = async (input: string | URL): Promise<Response> => {
      const url = String(input)
      if (url === 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json') return Response.json({ versions: [{ id: '1.21.4', type: 'release', url: 'https://piston-meta.mojang.com/version.json' }] })
      if (url === 'https://piston-meta.mojang.com/version.json') return Response.json({ id: '1.21.4', javaVersion: { majorVersion: 21 }, downloads: { server: { url: 'https://piston-data.mojang.com/server.jar', size: badArtifact.byteLength, sha1: badSha1 } } })
      if (url === 'https://piston-data.mojang.com/server.jar') return new Response(badArtifact, { headers: { 'content-type': 'application/java-archive', 'content-length': String(badArtifact.byteLength) } })
      throw new Error(`Unexpected invalid artifact fixture URL: ${url}`)
    }
    installs = new ServerInstallService(opened.db, servers, java, { fetch: invalidFetch })
    software = new ServerSoftwareService(opened.db, servers, processes, backups, installs)
    await expect(software.replace(serverId, { software: 'vanilla', version: '1.21.4', confirmation: 'Software Fixture', compatibilityAcknowledged: true }, actorId)).rejects.toMatchObject({ code: 'ARTIFACT_TYPE_REJECTED' })
    expect(await readFile(join(serverDirectory, 'server.jar'))).toEqual(previousJar)
    expect(await readFile(join(serverDirectory, 'world', 'level.dat'), 'utf8')).toBe('world data stays')
    expect(await opened.db.select().from(localServers).where(eq(localServers.id, serverId)).get()).toMatchObject({ software: 'paper', jarName: 'server.jar' })
    expect((await opened.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId)).all())).toHaveLength(1)
    expect((await software.inspect(serverId)).rollbackAvailable).toBe(false)
  })

  it('restores the previous core if a later replacement step fails after staging', async () => {
    await opened.db.update(localServers).set({ jvmOptionsJson: 'invalid-json' }).where(eq(localServers.id, serverId)).run()
    const previousJar = await readFile(join(serverDirectory, 'server.jar'))
    const previousStart = await readFile(join(serverDirectory, 'start.sh'))

    await expect(software.replace(serverId, {
      software: 'vanilla', version: '1.21.4', confirmation: 'Software Fixture', compatibilityAcknowledged: true,
    }, actorId)).rejects.toMatchObject({ code: 'SOFTWARE_CHANGE_FAILED' })

    expect(await readFile(join(serverDirectory, 'server.jar'))).toEqual(previousJar)
    expect(await readFile(join(serverDirectory, 'start.sh'))).toEqual(previousStart)
    expect(await readFile(join(serverDirectory, 'world', 'level.dat'), 'utf8')).toBe('world data stays')
    expect(await readFile(join(serverDirectory, 'mods', 'example.jar'), 'utf8')).toBe('mod stays')
    expect(await opened.db.select().from(localServers).where(eq(localServers.id, serverId)).get()).toMatchObject({
      software: 'paper', version: '1.21.4', jarName: 'server.jar',
    })
    expect((await opened.db.select().from(localServerBackups).where(eq(localServerBackups.serverId, serverId)).all())).toHaveLength(1)
    expect((await software.inspect(serverId)).rollbackAvailable).toBe(false)
  })

  it('requires the exact server confirmation and admin-managed stopped folder', async () => {
    await expect(software.replace(serverId, { software: 'vanilla', version: '1.21.4', confirmation: 'wrong', compatibilityAcknowledged: true }, actorId)).rejects.toBeInstanceOf(ServerSoftwareError)
    await expect(software.rollback(serverId, 'Software Fixture', actorId)).rejects.toMatchObject({ code: 'SOFTWARE_ROLLBACK_UNAVAILABLE' })
    expect(await readFile(join(serverDirectory, 'server.jar'), 'utf8')).toBe('previous server core')
  })
})
