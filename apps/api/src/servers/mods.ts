import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync } from 'node:fs'
import { linkSync, lstatSync, openSync, renameSync, unlinkSync } from './scoped-filesystem.js'
import type { Stats } from 'node:fs'
import { createReadStream, createWriteStream } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { link, lstat, mkdir, open, opendir, unlink, chmod } from './scoped-filesystem.js'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Transform, Writable } from 'node:stream'
import { eq } from 'drizzle-orm'
import type { AppDatabase } from '../db/client.js'
import { localServerEvents, localServerRuntime, localServers } from '../db/schema.js'
import { MAX_SERVER_JAR_BYTES, serverJarFilenameSchema } from '@mmsmanager/shared'
import type { ServerJarUploadInstallQuery, ServerJarUploadPreview, ServerModEntry, ServerModsInventory } from '@mmsmanager/shared'
import type { ServerRegistry } from './registry.js'
import type { ServerProcessManager } from './processes.js'

export const MAX_MOD_JAR_BYTES = MAX_SERVER_JAR_BYTES
const MAX_DIRECTORY_ENTRIES = 500
const MAX_JARS = 250
const MAX_CENTRAL_DIRECTORY_BYTES = 2 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 10_000
const MAX_METADATA_BYTES = 64 * 1024
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

type JarMetadata = Pick<ServerModEntry, 'metadataKind' | 'metadataState' | 'modId' | 'name' | 'artifactVersion' | 'minecraftConstraint' | 'loaderConstraint' | 'dependencies'>
type FileIdentity = { dev: number; ino: number; size: number; mtimeMs: number }

export class ServerModsError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && 'code' in error }
function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path) && !path.includes('\0'))
}
function safeJarName(name: string): boolean {
  return serverJarFilenameSchema.safeParse(name).success
}
type JarUploadTarget = { path: string; storageName: string; fileName: string; state: 'enabled' | 'disabled'; stat: Stats }
function sameJar(before: Stats, after: Stats): boolean {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs
}
function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function zipPathSafe(name: string): boolean {
  if (!name || name.startsWith('/') || name.startsWith('\\') || name.includes('\\') || name.includes('\0') || /^[A-Za-z]:/.test(name)) return false
  const clean = name.endsWith('/') ? name.slice(0, -1) : name
  return Boolean(clean) && clean.split('/').every((part) => part !== '' && part !== '..' && part !== '.')
}
function readExact(buffer: Buffer, offset: number, length: number): Buffer {
  if (offset < 0 || length < 0 || offset + length > buffer.byteLength) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR archive has an invalid directory entry.')
  return buffer.subarray(offset, offset + length)
}
async function readAt(handle: Awaited<ReturnType<typeof open>>, position: number, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size)
  const { bytesRead } = await handle.read(buffer, 0, size, position)
  if (bytesRead !== size) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR archive is incomplete or malformed.')
  return buffer
}
function crc32(buffer: Buffer): number {
  let value = 0xffffffff
  for (const byte of buffer) {
    value ^= byte
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}
function parseScalar(raw: string): string | null {
  const value = raw.trim().replace(/\s+#.*$/, '')
  if (!value || value === 'null' || value === '~' || value.startsWith('{') || value.startsWith('[')) return null
  const unquoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")) ? value.slice(1, -1) : value
  const hasControls = [...unquoted].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  return unquoted.length > 0 && unquoted.length <= 160 && !hasControls ? unquoted : null
}
function parsePaperYaml(text: string): JarMetadata {
  let section = ''
  let dependenciesUnknown = false
  const fields = new Map<string, string>()
  const dependencies: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 512 || /^\s*[&*!]|\t/.test(line)) continue
    if (/^dependencies\s*:/.test(line)) { dependenciesUnknown = true; section = ''; continue }
    const heading = /^(depend|softdepend|loadbefore):\s*(.*?)\s*$/.exec(line)
    if (heading) {
      section = heading[1]!
      const raw = heading[2]!.replace(/\s+#.*$/, '').trim()
      if (!raw) continue
      if (!['depend', 'softdepend'].includes(section)) { section = ''; continue }
      if (raw.startsWith('[') && raw.endsWith(']')) {
        const parsed = raw.slice(1, -1).split(',').map((item) => parseScalar(item)).filter((item): item is string => item !== null)
        if (parsed.some((item) => !/^[A-Za-z0-9_.-]{1,128}$/.test(item))) dependenciesUnknown = true
        else dependencies.push(...parsed.slice(0, Math.max(0, 64 - dependencies.length)))
      } else dependenciesUnknown = true
      section = ''
      continue
    }
    const entry = /^\s+-\s*([^\s#]+)\s*(?:#.*)?$/.exec(line)
    if (entry && ['depend', 'softdepend'].includes(section)) {
      if (dependencies.length < 64 && /^[A-Za-z0-9_.-]{1,128}$/.test(entry[1]!)) dependencies.push(entry[1]!)
      else dependenciesUnknown = true
      continue
    }
    if (section && line.trim() && !line.trimStart().startsWith('#')) { section = ''; dependenciesUnknown = true }
    const scalar = /^(name|version|main|api-version):\s*(.*?)\s*$/.exec(line)
    if (scalar) {
      section = ''
      const parsed = parseScalar(scalar[2]!)
      if (parsed) fields.set(scalar[1]!, parsed)
    }
  }
  const name = fields.get('name') ?? null
  const version = fields.get('version') ?? null
  return {
    metadataKind: 'paper', metadataState: name && version ? 'known' : 'unknown', modId: name,
    name, artifactVersion: version, minecraftConstraint: fields.get('api-version') ?? null,
    loaderConstraint: null, dependencies: dependenciesUnknown ? null : [...new Set(dependencies)],
  }
}
function parseFabricJson(text: string): JarMetadata {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid')
    const record = value as Record<string, unknown>
    const boundedString = (input: unknown, max: number) => typeof input === 'string' && input.length > 0 && input.length <= max ? input : null
    const id = boundedString(record['id'], 128)
    const name = boundedString(record['name'], 160)
    const version = typeof record['version'] === 'string' || typeof record['version'] === 'number' ? String(record['version']).slice(0, 120) : null
    const rawDepends = record['depends']
    const depends = rawDepends && typeof rawDepends === 'object' && !Array.isArray(rawDepends) ? rawDepends as Record<string, unknown> : {}
    const dependencyKeys = Object.keys(depends)
    const dependencies = dependencyKeys.filter((key) => /^[A-Za-z0-9_.-]{1,128}$/.test(key))
    const dependenciesParsed = (rawDepends === undefined || (typeof rawDepends === 'object' && rawDepends !== null && !Array.isArray(rawDepends)))
      && dependencies.length === dependencyKeys.length && dependencyKeys.length <= 64
    return {
      metadataKind: 'fabric', metadataState: id && name && version ? 'known' : 'unknown', modId: id, name, artifactVersion: version,
      minecraftConstraint: boundedString(depends['minecraft'], 120), loaderConstraint: boundedString(depends['fabricloader'], 120), dependencies: dependenciesParsed ? dependencies : null,
    }
  } catch {
    return { metadataKind: 'fabric', metadataState: 'unknown', modId: null, name: null, artifactVersion: null, minecraftConstraint: null, loaderConstraint: null, dependencies: null }
  }
}
function parseForgeToml(text: string, loader: 'forge' | 'neoforge'): JarMetadata {
  const scalar = (value: string | undefined): string | null => {
    if (!value || value.length > 512) return null
    const quoted = /^"((?:\\.|[^"\\])*)"$/.exec(value.trim())
    if (!quoted) return null
    return quoted[1]!.replaceAll('\\"', '"').replaceAll('\\\\', '\\').slice(0, 160)
  }
  const modSection = text.split(/(?=^\s*\[\[)/m).find((section) => /^\s*\[\[mods\]\]/i.test(section)) ?? ''
  const fields = new Map<string, string>()
  for (const line of modSection.split(/\r?\n/)) {
    const entry = /^\s*(modId|displayName|version)\s*=\s*("(?:\\.|[^"\\])*")\s*(?:#.*)?$/i.exec(line)
    if (entry && fields.size < 8) fields.set(entry[1]!.toLowerCase(), scalar(entry[2]!) ?? '')
  }
  const modId = fields.get('modid') ?? null
  const name = fields.get('displayname') ?? modId
  const version = fields.get('version') ?? null
  const dependencies = [...text.matchAll(/^\s*modId\s*=\s*"([A-Za-z0-9_.-]{1,128})"\s*$/gim)].map((match) => match[1]!).filter((value) => value !== 'minecraft')
  const minecraftConstraint = /^\s*versionRange\s*=\s*"([^"\r\n]{1,120})"\s*$/im.exec(text)?.[1] ?? null
  return {
    metadataKind: loader, metadataState: modId && name && version ? 'known' : 'unknown', modId, name,
    artifactVersion: version, minecraftConstraint, loaderConstraint: null,
    dependencies: dependencies.length <= 64 ? [...new Set(dependencies)] : null,
  }
}

/** Reads only bounded ZIP directory records and the two small root metadata files. Nothing is extracted. */
export async function inspectModJar(filePath: string): Promise<JarMetadata> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null)
  if (!handle) throw new ServerModsError('UNSAFE_FILE', 'The JAR could not be opened as a safe regular file.')
  try { return await inspectModJarHandle(handle) } finally { await handle.close() }
}

async function inspectModJarHandle(handle: Awaited<ReturnType<typeof open>>): Promise<JarMetadata> {
  const stat = await handle.stat()
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 22 || stat.size > MAX_MOD_JAR_BYTES) throw new ServerModsError('INVALID_ARCHIVE', 'Upload a JAR archive no larger than 128 MiB.')
  const tailSize = Math.min(stat.size, 65_557)
  const tail = await readAt(handle, stat.size - tailSize, tailSize)
  let eocd = -1
  for (let index = tail.byteLength - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === EOCD_SIGNATURE && index + 22 + tail.readUInt16LE(index + 20) === tail.byteLength) { eocd = index; break }
  }
  if (eocd < 0) throw new ServerModsError('INVALID_ARCHIVE', 'The upload is not a complete JAR/ZIP archive.')
  const disk = tail.readUInt16LE(eocd + 4)
  const directoryDisk = tail.readUInt16LE(eocd + 6)
  const entriesOnDisk = tail.readUInt16LE(eocd + 8)
  const entriesTotal = tail.readUInt16LE(eocd + 10)
  const directorySize = tail.readUInt32LE(eocd + 12)
  const directoryOffset = tail.readUInt32LE(eocd + 16)
  const absoluteEocd = stat.size - tailSize + eocd
  if (disk !== 0 || directoryDisk !== 0 || entriesOnDisk !== entriesTotal || entriesTotal === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff
    || entriesTotal > MAX_ARCHIVE_ENTRIES || directorySize > MAX_CENTRAL_DIRECTORY_BYTES || directoryOffset + directorySize > absoluteEocd) {
    throw new ServerModsError('INVALID_ARCHIVE', 'The JAR archive uses unsupported or oversized ZIP directory structures.')
  }
  const directory = await readAt(handle, directoryOffset, directorySize)
  let offset = 0
  const metadataEntries = new Map<string, { method: number; compressedSize: number; size: number; crc: number; localOffset: number }>()
  for (let index = 0; index < entriesTotal; index += 1) {
    if (offset + 46 > directory.byteLength) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR central directory is truncated.')
    if (readExact(directory, offset, 4).readUInt32LE(0) !== CENTRAL_SIGNATURE) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR central directory is malformed.')
    const flags = directory.readUInt16LE(offset + 8)
    const method = directory.readUInt16LE(offset + 10)
    const crc = directory.readUInt32LE(offset + 16)
    const compressedSize = directory.readUInt32LE(offset + 20)
    const size = directory.readUInt32LE(offset + 24)
    const nameLength = directory.readUInt16LE(offset + 28)
    const extraLength = directory.readUInt16LE(offset + 30)
    const commentLength = directory.readUInt16LE(offset + 32)
    const diskStart = directory.readUInt16LE(offset + 34)
    const externalAttributes = directory.readUInt32LE(offset + 38)
    const localOffset = directory.readUInt32LE(offset + 42)
    const recordLength = 46 + nameLength + extraLength + commentLength
    const rawName = readExact(directory, offset + 46, nameLength)
    offset += recordLength
    if (diskStart !== 0 || !zipPathSafe(rawName.toString(flags & 0x800 ? 'utf8' : 'latin1')) || flags & 1 || ![0, 8].includes(method)
      || compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ServerModsError('INVALID_ARCHIVE', 'The JAR contains an unsafe, encrypted, multi-disk, or unsupported ZIP entry.')
    }
    const dataStart = localOffset + 30 + nameLength + extraLength
    if (localOffset + 30 > directoryOffset || dataStart + compressedSize > directoryOffset) throw new ServerModsError('INVALID_ARCHIVE', 'A JAR entry points outside the archive data area.')
    const unixMode = externalAttributes >>> 16
    if ((unixMode & 0xf000) === 0xa000) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR contains a symbolic-link entry.')
    const fileName = rawName.toString(flags & 0x800 ? 'utf8' : 'latin1')
    if (['fabric.mod.json', 'plugin.yml', 'paper-plugin.yml', 'meta-inf/mods.toml', 'meta-inf/neoforge.mods.toml'].includes(fileName.toLowerCase())) {
      if (metadataEntries.has(fileName) || size > MAX_METADATA_BYTES || compressedSize > MAX_METADATA_BYTES) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR metadata is duplicated or exceeds the 64 KiB limit.')
      metadataEntries.set(fileName, { method, compressedSize, size, crc, localOffset })
    }
  }
  if (offset !== directory.byteLength) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR central directory length does not match its entries.')
  const readMetadata = async (entry: NonNullable<ReturnType<typeof metadataEntries.get>>): Promise<Buffer> => {
    const header = await readAt(handle, entry.localOffset, 30)
    if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR metadata entry has an invalid local header.')
    const nameLength = header.readUInt16LE(26)
    const extraLength = header.readUInt16LE(28)
    const start = entry.localOffset + 30 + nameLength + extraLength
    if (start + entry.compressedSize > directoryOffset) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR metadata entry points outside its file data area.')
    const compressed = await readAt(handle, start, entry.compressedSize)
    let output: Buffer
    try {
      output = entry.method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: MAX_METADATA_BYTES })
    } catch { throw new ServerModsError('INVALID_ARCHIVE', 'The JAR metadata could not be safely decompressed.') }
    if (output.byteLength !== entry.size || crc32(output) !== entry.crc) throw new ServerModsError('INVALID_ARCHIVE', 'The JAR metadata checksum or uncompressed size is invalid.')
    return output
  }
  const fabric = metadataEntries.get('fabric.mod.json')
  if (fabric) return parseFabricJson((await readMetadata(fabric)).toString('utf8'))
  const paper = metadataEntries.get('paper-plugin.yml') ?? metadataEntries.get('plugin.yml')
  if (paper) return parsePaperYaml((await readMetadata(paper)).toString('utf8'))
  const forge = metadataEntries.get('META-INF/mods.toml') ?? metadataEntries.get('meta-inf/mods.toml')
  if (forge) return parseForgeToml((await readMetadata(forge)).toString('utf8'), 'forge')
  const neoforge = metadataEntries.get('META-INF/neoforge.mods.toml') ?? metadataEntries.get('meta-inf/neoforge.mods.toml')
  if (neoforge) return parseForgeToml((await readMetadata(neoforge)).toString('utf8'), 'neoforge')
  return { metadataKind: 'unknown', metadataState: 'unknown', modId: null, name: null, artifactVersion: null, minecraftConstraint: null, loaderConstraint: null, dependencies: null }
}

export class ServerModsService {
  constructor(private readonly db: AppDatabase, private readonly servers: ServerRegistry, private readonly processes: ServerProcessManager, private readonly now: () => number = Date.now) {}

  async list(serverId: string): Promise<ServerModsInventory> {
    const server = this.serverRow(serverId)
    const software = server.loader ?? server.software
    const loader = software === 'fabric' || software === 'forge' || software === 'neoforge' ? software : software === 'paper' ? 'paper' : 'unsupported'
    const runtime = this.db.select().from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()
    const status = server.source === 'imported' || !server.managed ? 'external/unmanaged' : runtime?.status ?? 'stopped'
    const base = { serverId, supported: loader !== 'unsupported', loader, loadDirectory: loader === 'paper' ? 'plugins' : loader === 'unsupported' ? null : 'mods', truncated: false, restartRequired: runtime?.restartRequired ?? false, runtimeStatus: status } as const
    if (loader === 'unsupported') return { ...base, items: [] }
    const serverPath = await this.serverPath(server)
    const loadPath = await this.loadPath(serverPath, base.loadDirectory!, false)
    const active = await this.readJarDirectory(loadPath, 'enabled', software)
    const disabledPath = await this.privatePath(serverPath, join('disabled-mods', software), false)
    const disabled = await this.readJarDirectory(disabledPath, 'disabled', software, true)
    const quarantinePath = await this.privatePath(serverPath, join('quarantine', 'mods'), false)
    const quarantined = await this.readJarDirectory(quarantinePath, 'quarantined', software, true)
    const items = [...active.items, ...disabled.items, ...quarantined.items].slice(0, 300)
    return { ...base, items, truncated: active.truncated || disabled.truncated || quarantined.truncated || items.length < active.items.length + disabled.items.length + quarantined.items.length }
  }

  async upload(serverId: string, actorUserId: string, originalName: string, stream: NodeJS.ReadableStream, truncated: () => boolean): Promise<ServerModsInventory> {
    if (!safeJarName(originalName)) throw new ServerModsError('INVALID_FILENAME', 'Choose a JAR file with a simple filename (letters, numbers, spaces, dot, underscore, plus or hyphen).')
    return this.mutate(serverId, actorUserId, 'mod-uploaded', async (server, serverPath, loadPath, running) => {
      await mkdir(loadPath, { recursive: true, mode: 0o700 })
      await this.assertRealDirectory(loadPath)
      const entries = await this.listLoadNames(loadPath)
      if (entries.some((entry) => entry.toLowerCase() === originalName.toLowerCase())) throw new ServerModsError('MOD_DUPLICATE', 'A mod or plugin with that filename already exists.')
      const stagedPath = join(loadPath, `.mms-${randomUUID()}.part`)
      const target = join(loadPath, originalName)
      const hash = createHash('sha256')
      let size = 0
      let installedIdentity: { dev: number; ino: number } | null = null
      const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        size += chunk.byteLength
        if (size > MAX_MOD_JAR_BYTES) { callback(new ServerModsError('MOD_TOO_LARGE', 'A mod or plugin JAR may not exceed 128 MiB.')); return }
        hash.update(chunk)
        callback(null, chunk)
      } })
      try {
        await pipeline(stream, meter, createWriteStream(stagedPath, { flags: 'wx', mode: 0o600 }))
        if (truncated()) throw new ServerModsError('MOD_TOO_LARGE', 'The upload exceeded the 128 MiB limit.')
        if (size === 0) throw new ServerModsError('INVALID_ARCHIVE', 'The uploaded JAR is empty.')
        const metadata = await inspectModJar(stagedPath)
        const stagedStat = await lstat(stagedPath)
        if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) throw new ServerModsError('UNSAFE_FILE', 'The staged upload is not a regular file.')
        await link(stagedPath, target).catch((error: unknown) => {
          if (isNodeError(error) && error.code === 'EEXIST') throw new ServerModsError('MOD_DUPLICATE', 'A mod or plugin with that filename already exists.')
          throw error
        })
        const linkedStat = await lstat(target)
        installedIdentity = { dev: linkedStat.dev, ino: linkedStat.ino }
        await unlink(stagedPath)
        await chmod(target, 0o600)
        await this.audit(server.id, actorUserId, 'mod-uploaded', 'success', { fileName: originalName, sizeBytes: size, sha256: hash.digest('hex'), metadataKind: metadata.metadataKind, metadataState: metadata.metadataState })
        this.markRestartRequired(server.id, running)
      } catch (error) {
        if (installedIdentity) {
          const current = await lstat(target).catch(() => null)
          if (current?.dev === installedIdentity.dev && current.ino === installedIdentity.ino) await unlink(target).catch(() => undefined)
        }
        await unlink(stagedPath).catch(() => undefined)
        throw error
      }
      void serverPath
    })
  }

  // Opaque preflight credentials bind the exact candidate bytes and existing inode
  // to this server and authenticated actor. No uploaded drafts are retained.
  private readonly uploadKey = randomBytes(32)

  async reviewUpload(serverId: string, actorUserId: string, name: string, stream: NodeJS.ReadableStream, truncated: () => boolean, signal?: AbortSignal, finish?: () => Promise<void>): Promise<ServerJarUploadPreview> {
    return this.withJarUpload(serverId, name, async (serverPath, loadPath, disabledPath) =>
      this.withStagedJar(serverPath, stream, truncated, signal, finish, async (staged) => {
        const review = await this.inspectUploadTarget(loadPath, disabledPath, name, staged.metadata.modId)
        const token = this.uploadToken(serverId, actorUserId, name, staged.digest, review.target)
        return { token, modId: staged.metadata.modId, conflict: review.target
          ? { fileName: review.target.fileName, state: review.target.state } : null, modIdConflicts: review.modIdConflicts }
      }))
  }

  async installReviewedUpload(serverId: string, actorUserId: string, name: string, stream: NodeJS.ReadableStream, truncated: () => boolean, decision: ServerJarUploadInstallQuery, signal?: AbortSignal, finish?: () => Promise<void>): Promise<{ installed: true; restartRequired: boolean }> {
    const action = decision.decision === 'replace' ? 'mod-replaced' : 'mod-uploaded'
    try {
      return await this.withJarUpload(serverId, name, async (serverPath, loadPath, disabledPath, running) =>
        this.withStagedJar(serverPath, stream, truncated, signal, finish, async (staged) => {
          const { target, modIdConflicts } = await this.inspectUploadTarget(loadPath, disabledPath, name, staged.metadata.modId)
          if (decision.decision === 'add' && target) throw new ServerModsError('MOD_DUPLICATE', 'A mod or plugin with that filename already exists.')
          if ((decision.decision === 'replace' && !target) || this.uploadToken(serverId, actorUserId, name, staged.digest, target) !== decision.token) {
            throw new ServerModsError('MOD_UPLOAD_CHANGED', 'The selected JAR or existing file changed. Review the upload again.')
          }
          if (modIdConflicts.length) throw new ServerModsError('MOD_ID_CONFLICT', 'Another JAR uses the same ID. No file was replaced.')
          const directory = target?.path ?? loadPath
          await mkdir(directory, { mode: 0o700, recursive: true })
          await this.assertRealDirectory(directory)
          const recoveryDirectory = target ? await this.privatePath(serverPath, 'mod-recovery', true) : null
          // Repeat the filename scan immediately before publishing, not just during preview.
          const current = await this.findUploadTarget(loadPath, disabledPath, name)
          if (this.uploadToken(serverId, actorUserId, name, staged.digest, current) !== decision.token) {
            throw new ServerModsError('MOD_UPLOAD_CHANGED', 'The selected JAR or existing file changed. Review the upload again.')
          }
          signal?.throwIfAborted()
          const targetPath = join(directory, target?.storageName ?? name)
          const recoverPath = recoveryDirectory && join(recoveryDirectory, `${randomUUID()}--${target!.fileName}.bak`)
          let restartRequired = running
          this.publishJar(staged.path, targetPath, staged.stat, target, recoverPath, () => {
            this.db.transaction((tx) => {
              const at = new Date(this.now()).toISOString()
              tx.insert(localServerEvents).values({ serverId, actorUserId, action, outcome: 'success', occurredAt: at,
                detail: JSON.stringify({ fileName: target?.fileName ?? name, state: target?.state ?? 'enabled',
                  sizeBytes: staged.stat.size, sha256: staged.digest, metadataKind: staged.metadata.metadataKind, metadataState: staged.metadata.metadataState,
                  ...(target ? { originalSizeBytes: target.stat.size } : {}) }) }).run()
              if (running) tx.update(localServerRuntime).set({ restartRequired: true, updatedAt: at }).where(eq(localServerRuntime.serverId, serverId)).run()
              restartRequired ||= tx.select({ restartRequired: localServerRuntime.restartRequired }).from(localServerRuntime).where(eq(localServerRuntime.serverId, serverId)).get()?.restartRequired ?? false
            })
          })
          return { installed: true, restartRequired }
        }))
    } catch (error) {
      // The public API already preauthorizes administrators. Invalid server IDs
      // or database failures must not hide the original error.
      await this.audit(serverId, actorUserId, action, 'failure', { code: error instanceof ServerModsError ? error.code : 'MOD_OPERATION_FAILED' }).catch(() => undefined)
      throw error
    }
  }

  private publishJar(stagedPath: string, path: string, stagedStat: Stats, old: JarUploadTarget | null, recovery: string | null, record: () => void): void {
    let saved = false
    let published = false
    const directory = resolve(path, '..')
    try {
      const staged = lstatSync(stagedPath)
      if (!sameJar(stagedStat, staged) || staged.ctimeMs !== stagedStat.ctimeMs || staged.nlink !== 1) {
        throw new ServerModsError('MOD_UPLOAD_CHANGED', 'The selected JAR or existing file changed. Review the upload again.')
      }
      if (old && recovery) {
        const before = lstatSync(path)
        if (!sameJar(old.stat, before) || old.stat.ctimeMs !== before.ctimeMs || before.nlink !== 1) {
          throw new ServerModsError('MOD_UPLOAD_CHANGED', 'The selected JAR or existing file changed. Review the upload again.')
        }
        // Keep the previous inode at a private non-loadable name. Both operations
        // require the same filesystem and fail closed before losing the old path.
        linkSync(path, recovery)
        saved = true
        syncDirectory(resolve(recovery, '..'))
        syncDirectory(resolve(recovery, '../..'))
        const backup = lstatSync(recovery)
        const current = lstatSync(path)
        if (!sameJar(old.stat, backup) || !sameJar(old.stat, current) || current.nlink !== 2) {
          throw new ServerModsError('MOD_UPLOAD_CHANGED', 'The selected JAR or existing file changed. Review the upload again.')
        }
        renameSync(stagedPath, path)
      } else {
        try { linkSync(stagedPath, path) } catch (error) {
          if (isNodeError(error) && error.code === 'EEXIST') throw new ServerModsError('MOD_DUPLICATE', 'A mod or plugin with that filename already exists.')
          throw error
        }
      }
      published = true
      syncDirectory(directory)
      record()
    } catch (error) {
      if (published) {
        try {
          if (!sameJar(stagedStat, lstatSync(path))) throw new Error('Published JAR changed.')
          if (saved && recovery) {
            renameSync(recovery, path)
            saved = false
          } else unlinkSync(path)
          syncDirectory(directory)
        } catch {
          // Deliberately retain any old bytes under mod-recovery. Never erase a
          // concurrent third-party update just to put our old inode back.
          throw new ServerModsError('MOD_ROLLBACK_REQUIRED', saved ? 'The replacement could not be rolled back automatically. The previous JAR was kept in recovery storage.'
            : 'The installation could not be rolled back automatically. Refresh the JAR inventory before retrying.')
        }
      }
      if (saved && recovery) {
        try { unlinkSync(recovery) } catch { /* Leave a recoverable original. */ }
      }
      throw error
    }
    if (saved && recovery) {
      try { unlinkSync(recovery) } catch { /* The new JAR is committed; retain the old copy on cleanup failure. */ }
    }
  }

  private async withJarUpload<T>(serverId: string, name: string, perform: (serverPath: string, loadPath: string, disabledPath: string, running: boolean) => Promise<T>): Promise<T> {
    if (!safeJarName(name)) throw new ServerModsError('INVALID_FILENAME', 'Choose a JAR file with a simple filename (letters, numbers, spaces, dot, underscore, plus or hyphen).')
    return this.processes.withServerFileMutation(serverId, async (running) => {
      const server = this.serverRow(serverId)
      const software = server.loader ?? server.software
      const loader = software === 'paper' ? 'plugins' : ['fabric', 'forge', 'neoforge'].includes(software) ? 'mods' : null
      if (!loader) throw new ServerModsError('MODS_UNSUPPORTED', 'File management supports Fabric, Forge and NeoForge mods, plus Paper plugins.')
      if (server.source !== 'created' || !server.managed) throw new ServerModsError('SERVER_NOT_PANEL_MANAGED', 'Imported server folders are read only.')
      const serverPath = await this.serverPath(server)
      return perform(serverPath, await this.loadPath(serverPath, loader, false),
        await this.privatePath(serverPath, join('disabled-mods', software), false), running)
    })
  }

  private async withStagedJar<T>(serverPath: string, stream: NodeJS.ReadableStream, truncated: () => boolean, signal: AbortSignal | undefined, finish: (() => Promise<void>) | undefined,
    work: (staged: { path: string; digest: string; metadata: JarMetadata; stat: Stats }) => Promise<T>): Promise<T> {
    const temp = await this.privatePath(serverPath, 'mod-upload', true)
    const path = join(temp, `${randomUUID()}.part`)
    const hash = createHash('sha256')
    let size = 0
    const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
    const created = await handle.stat()
    const writer = new Writable({ write(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength
      if (size > MAX_MOD_JAR_BYTES) { callback(new ServerModsError('MOD_TOO_LARGE', 'A mod or plugin JAR may not exceed 128 MiB.')); return }
      hash.update(chunk)
      void (async () => {
        for (let offset = 0; offset < chunk.length;) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
          if (bytesWritten <= 0) throw new Error('The staged JAR could not be written.')
          offset += bytesWritten
        }
      })().then(() => callback(), (error: Error) => callback(error))
    } })
    try {
      await pipeline(stream, writer, { signal })
      if (truncated()) throw new ServerModsError('MOD_TOO_LARGE', 'The upload exceeded the 128 MiB limit.')
      await finish?.()
      if (!size) throw new ServerModsError('INVALID_ARCHIVE', 'The uploaded JAR is empty.')
      signal?.throwIfAborted()
      const stat = await handle.stat()
      const metadata = await inspectModJarHandle(handle)
      const digest = hash.digest('hex')
      const diskHash = createHash('sha256')
      const buffer = Buffer.alloc(Math.min(size, 1024 * 1024))
      for (let position = 0; position < size;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
        if (!bytesRead) throw new ServerModsError('UNSAFE_FILE', 'The staged upload is not a regular file.')
        diskHash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      const checked = await handle.stat()
      if (!sameJar(stat, checked) || stat.ctimeMs !== checked.ctimeMs || checked.nlink !== 1 || checked.size !== size || diskHash.digest('hex') !== digest) {
        throw new ServerModsError('UNSAFE_FILE', 'The staged upload is not a regular file.')
      }
      await handle.sync()
      return await work({ path, digest, metadata, stat })
    } finally {
      await handle.close().catch(() => undefined)
      try {
        const current = lstatSync(path)
        if (current.dev === created.dev && current.ino === created.ino) unlinkSync(path)
      } catch { /* Already moved, or cleanup must not hide the operation result. */ }
    }
  }

  private async findUploadTarget(active: string, disabled: string, name: string): Promise<JarUploadTarget | null> {
    const matches: JarUploadTarget[] = []
    for (const [path, state] of [[active, 'enabled'], [disabled, 'disabled']] as const) {
      for (const storageName of await this.listLoadNames(path)) {
        const fileName = state === 'enabled' ? storageName : storageName.replace(/^disabled-[a-f0-9]{8}--/i, '')
        if (fileName.toLowerCase() !== name.toLowerCase()) continue
        const stat = await lstat(join(path, storageName)).catch(() => null)
        if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_MOD_JAR_BYTES
          || (state === 'disabled' && storageName !== this.disabledName(fileName))) {
          throw new ServerModsError('UNSAFE_FILE', 'The existing JAR cannot be safely replaced.')
        }
        matches.push({ path, storageName, fileName, state, stat })
      }
    }
    if (matches.length > 1) throw new ServerModsError('MOD_AMBIGUOUS_CONFLICT', 'More than one existing JAR matches this filename. Resolve the names before uploading.')
    return matches[0] ?? null
  }

  private async inspectUploadTarget(active: string, disabled: string, name: string, modId: string | null) {
    const target = await this.findUploadTarget(active, disabled, name)
    const modIdConflicts: ServerJarUploadPreview['modIdConflicts'] = []
    if (modId !== null) {
      for (const [path, state] of [[active, 'enabled'], [disabled, 'disabled']] as const) {
        const inventory = await this.readJarDirectory(path, state, '', state === 'disabled')
        if (inventory.truncated) throw new ServerModsError('MOD_DIRECTORY_LIMIT', 'The mod directory has too many entries to mutate safely.')
        for (const entry of inventory.items) {
          if (entry.fileName.toLowerCase() !== name.toLowerCase() && entry.modId?.toLowerCase() === modId.toLowerCase()) {
            modIdConflicts.push({ fileName: entry.fileName, state })
          }
        }
      }
    }
    return { target, modIdConflicts }
  }

  private uploadToken(serverId: string, actorUserId: string, name: string, digest: string, target: JarUploadTarget | null): string {
    return createHmac('sha256', this.uploadKey).update(JSON.stringify([serverId, actorUserId, name, digest, target && [
      target.path, target.storageName, target.state, target.stat.dev, target.stat.ino, target.stat.size, target.stat.mtimeMs, target.stat.ctimeMs,
    ]])).digest('hex')
  }

  async setEnabled(serverId: string, actorUserId: string, fileName: string, enabled: boolean): Promise<ServerModsInventory> {
    if (!safeJarName(fileName)) throw new ServerModsError('INVALID_FILENAME', 'The selected mod filename is invalid.')
    return this.mutate(serverId, actorUserId, enabled ? 'mod-enabled' : 'mod-disabled', async (server, serverPath, loadPath, running) => {
      const software = server.loader ?? server.software
      const source = enabled ? await this.privatePath(serverPath, join('disabled-mods', software), true) : loadPath
      const targetDirectory = enabled ? loadPath : await this.privatePath(serverPath, join('disabled-mods', software), true)
      const sourceName = enabled ? this.findDisabledName(await this.listLoadNames(source), fileName) : fileName
      if (!sourceName) throw new ServerModsError('MOD_NOT_FOUND', 'The selected mod or plugin was not found.')
      await this.safeMove(source, sourceName, targetDirectory, enabled ? fileName : this.disabledName(fileName))
      await this.audit(server.id, actorUserId, enabled ? 'mod-enabled' : 'mod-disabled', 'success', { fileName, state: enabled ? 'enabled' : 'disabled' })
      this.markRestartRequired(server.id, running)
    })
  }

  async quarantine(serverId: string, actorUserId: string, fileName: string): Promise<ServerModsInventory> {
    if (!safeJarName(fileName)) throw new ServerModsError('INVALID_FILENAME', 'The selected mod filename is invalid.')
    return this.mutate(serverId, actorUserId, 'mod-quarantined', async (server, serverPath, loadPath, running) => {
      const activeNames = await this.listLoadNames(loadPath)
      const disabledPath = await this.privatePath(serverPath, join('disabled-mods', server.loader ?? server.software), true)
      const disabledNames = await this.listLoadNames(disabledPath)
      const source = activeNames.includes(fileName) ? loadPath : disabledNames.includes(this.disabledName(fileName)) ? disabledPath : null
      const sourceName = source === disabledPath ? this.disabledName(fileName) : fileName
      if (!source) throw new ServerModsError('MOD_NOT_FOUND', 'The selected mod or plugin was not found.')
      const quarantinePath = await this.privatePath(serverPath, join('quarantine', 'mods'), true)
      const archiveName = `${randomUUID()}--${fileName}`
      const stat = await lstat(join(source, sourceName))
      const sha256 = await hashFile(join(source, sourceName), stat)
      await this.safeMove(source, sourceName, quarantinePath, archiveName)
      await this.audit(server.id, actorUserId, 'mod-quarantined', 'success', { fileName, sizeBytes: stat.size, sha256 })
      this.markRestartRequired(server.id, running)
    })
  }

  async restoreQuarantine(serverId: string, actorUserId: string, id: string): Promise<ServerModsInventory> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ServerModsError('MOD_NOT_FOUND', 'The quarantine item was not found.')
    return this.mutate(serverId, actorUserId, 'mod-restored', async (server, serverPath, loadPath, running) => {
      const quarantinePath = await this.privatePath(serverPath, join('quarantine', 'mods'), true)
      const names = await this.listLoadNames(quarantinePath)
      const archiveName = names.find((name) => name.startsWith(`${id}--`))
      if (!archiveName) throw new ServerModsError('MOD_NOT_FOUND', 'The quarantine item was not found.')
      const fileName = archiveName.slice(38)
      if (!safeJarName(fileName)) throw new ServerModsError('UNSAFE_FILE', 'The quarantined filename is invalid.')
      const activeNames = await this.listLoadNames(loadPath)
      const disabledPath = await this.privatePath(serverPath, join('disabled-mods', server.loader ?? server.software), true)
      const disabledNames = await this.listLoadNames(disabledPath)
      if ([...activeNames, ...disabledNames].some((name) => name.toLowerCase() === fileName.toLowerCase() || name.endsWith(`--${fileName}`))) throw new ServerModsError('MOD_DUPLICATE', 'A file with the original name already exists. Resolve the collision before restoring.')
      await this.safeMove(quarantinePath, archiveName, loadPath, fileName)
      await this.audit(server.id, actorUserId, 'mod-restored', 'success', { fileName, quarantineId: id })
      this.markRestartRequired(server.id, running)
    })
  }

  private async mutate(serverId: string, actorUserId: string, action: string, operation: (server: typeof localServers.$inferSelect, serverPath: string, loadPath: string, running: boolean) => Promise<void>): Promise<ServerModsInventory> {
    const server = this.serverRow(serverId)
    const software = server.loader ?? server.software
    const loader = software === 'paper' ? 'plugins' : ['fabric', 'forge', 'neoforge'].includes(software) ? 'mods' : null
    if (!loader) throw new ServerModsError('MODS_UNSUPPORTED', 'File management supports Fabric, Forge and NeoForge mods, plus Paper plugins.')
    if (server.source !== 'created' || !server.managed) throw new ServerModsError('SERVER_NOT_PANEL_MANAGED', 'Imported server folders are read only.')
    try {
      await this.processes.withServerFileMutation(serverId, async (running) => {
        const serverPath = await this.serverPath(server)
        const loadPath = await this.loadPath(serverPath, loader, true)
        await operation(server, serverPath, loadPath, running)
      })
    } catch (error) {
      await this.audit(server.id, actorUserId, action, 'failure', { code: error instanceof ServerModsError ? error.code : 'MOD_OPERATION_FAILED' }).catch(() => undefined)
      throw error
    }
    return this.list(serverId)
  }

  private async serverPath(server: typeof localServers.$inferSelect): Promise<string> {
    const candidate = resolve(server.directory)
    const stat = await lstat(candidate).catch(() => null)
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new ServerModsError('SERVER_DIRECTORY_UNSAFE', 'The registered server directory is unavailable or unsafe.')
    const canonical = await realpath(candidate)
    if (candidate !== canonical) throw new ServerModsError('SERVER_DIRECTORY_UNSAFE', 'The registered server directory resolves through a symbolic link.')
    if (server.source === 'created' && server.managed) {
      const root = await realpath(this.servers.managedRoot).catch(() => '')
      const rel = root ? relative(root, candidate) : ''
      if (!root || !isWithin(root, candidate) || !rel || rel.includes(sep)) throw new ServerModsError('SERVER_DIRECTORY_UNSAFE', 'The server is outside the direct child of the managed server root.')
    }
    return canonical
  }

  private async loadPath(serverPath: string, name: string, create: boolean): Promise<string> {
    const path = join(serverPath, name)
    if (create) await mkdir(path, { recursive: true, mode: 0o700 })
    try { await this.assertRealDirectory(path) } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT' && !create) return path
      throw error
    }
    return path
  }

  private async privatePath(serverPath: string, relativePath: string, create: boolean): Promise<string> {
    const root = join(serverPath, '.mmsmanager')
    if (create) await mkdir(root, { recursive: true, mode: 0o700 })
    try { await this.assertRealDirectory(root) } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT' && !create) return join(root, relativePath)
      throw error
    }
    const target = join(root, relativePath)
    if (create) await mkdir(target, { recursive: true, mode: 0o700 })
    try { await this.assertRealDirectory(target) } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT' && !create) return target
      throw error
    }
    if (!isWithin(root, await realpath(target))) throw new ServerModsError('UNSAFE_DIRECTORY', 'The private mod storage resolved outside its managed directory.')
    return target
  }

  private async assertRealDirectory(path: string): Promise<void> {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ServerModsError('UNSAFE_DIRECTORY', 'A mod storage folder is not a safe directory.')
    if (await realpath(path) !== resolve(path)) throw new ServerModsError('UNSAFE_DIRECTORY', 'A mod storage folder resolved through a symbolic link.')
  }

  private async readJarDirectory(path: string, state: ServerModEntry['state'], software: string, prefixed = false): Promise<{ items: ServerModEntry[]; truncated: boolean }> {
    const items: ServerModEntry[] = []
    let truncated = false
    let directory
    try { directory = await opendir(path) } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return { items, truncated }
      throw new ServerModsError('MOD_DIRECTORY_UNAVAILABLE', 'The mod directory could not be read safely.')
    }
    let count = 0
    for await (const entry of directory) {
      count += 1
      if (count > MAX_DIRECTORY_ENTRIES) { truncated = true; break }
      if (!entry.isFile()) continue
      const isJar = prefixed ? /^(?:disabled-[a-f0-9]{8}|[0-9a-f-]{36})--.+\.jar$/i.test(entry.name) : safeJarName(entry.name)
      if (!isJar) continue
      if (items.length >= MAX_JARS) { truncated = true; break }
      const storedName = entry.name
      const fileName = prefixed ? storedName.replace(/^(?:disabled-[a-f0-9]{8}|[0-9a-f-]{36})--/i, '') : storedName
      if (!safeJarName(fileName)) continue
      const filePath = join(path, storedName)
      const fileStat = await lstat(filePath)
      if (!fileStat.isFile() || fileStat.nlink !== 1 || fileStat.isSymbolicLink() || fileStat.size > MAX_MOD_JAR_BYTES) continue
      let metadata: JarMetadata
      try { metadata = await inspectModJar(filePath) } catch {
        metadata = { metadataKind: 'unknown', metadataState: 'unknown', modId: null, name: null, artifactVersion: null, minecraftConstraint: null, loaderConstraint: null, dependencies: null }
      }
      const quarantineId = state === 'quarantined' ? storedName.slice(0, 36) : null
      items.push({ id: quarantineId ?? fileName, fileName, sizeBytes: fileStat.size, state, ...metadata })
    }
    void software
    return { items, truncated }
  }

  private async listLoadNames(path: string): Promise<string[]> {
    const names: string[] = []
    try {
      await this.assertRealDirectory(path)
      for await (const entry of await opendir(path)) {
        if (names.length >= MAX_DIRECTORY_ENTRIES) throw new ServerModsError('MOD_DIRECTORY_LIMIT', 'The mod directory has too many entries to mutate safely.')
        names.push(entry.name)
      }
      return names
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return []
      throw error
    }
  }

  private findDisabledName(names: string[], fileName: string): string | null {
    const expected = this.disabledName(fileName)
    return names.includes(expected) ? expected : null
  }
  private disabledName(fileName: string): string { return `disabled-${createHash('sha256').update(fileName).digest('hex').slice(0, 8)}--${fileName}` }

  private async safeMove(sourceDirectory: string, sourceName: string, targetDirectory: string, targetName: string): Promise<void> {
    if (!safeJarName(sourceName.replace(/^(?:disabled-[a-f0-9]{8}|[0-9a-f-]{36})--/, '')) && !/^[0-9a-f-]{36}--.+\.jar$/.test(sourceName)) throw new ServerModsError('INVALID_FILENAME', 'The selected file name is invalid.')
    if (!safeJarName(targetName) && !/^[0-9a-f-]{36}--.+\.jar$/.test(targetName)) throw new ServerModsError('INVALID_FILENAME', 'The target file name is invalid.')
    const source = join(sourceDirectory, sourceName)
    const target = join(targetDirectory, targetName)
    const before = await lstat(source).catch(() => null)
    if (!before?.isFile() || before.nlink !== 1 || before.isSymbolicLink() || before.size > MAX_MOD_JAR_BYTES) throw new ServerModsError('MOD_NOT_FOUND', 'The selected mod or plugin file is missing or unsafe.')
    await link(source, target).catch((error: unknown) => {
      if (isNodeError(error) && error.code === 'EEXIST') throw new ServerModsError('MOD_DUPLICATE', 'A file with the target name already exists.')
      throw error
    })
    const [linked, current] = await Promise.all([lstat(target), lstat(source).catch(() => null)])
    const sameFile = current && before.dev === linked.dev && before.ino === linked.ino && current.dev === before.dev && current.ino === before.ino
    if (!linked.isFile() || linked.isSymbolicLink() || !sameFile || linked.size !== before.size) {
      await unlink(target).catch(() => undefined)
      throw new ServerModsError('FILE_CHANGED', 'The selected mod changed during the operation. No replacement was applied.')
    }
    await chmod(target, 0o600)
    const confirmed = await lstat(source).catch(() => null)
    if (!confirmed || confirmed.dev !== before.dev || confirmed.ino !== before.ino) {
      await unlink(target).catch(() => undefined)
      throw new ServerModsError('FILE_CHANGED', 'The selected mod changed before it could be moved.')
    }
    await unlink(source)
  }

  private markRestartRequired(serverId: string, running: boolean): void {
    if (!running) return
    const at = new Date(this.now()).toISOString()
    this.db.update(localServerRuntime).set({ restartRequired: true, updatedAt: at }).where(eq(localServerRuntime.serverId, serverId)).run()
  }

  private async audit(serverId: string, actorUserId: string, action: string, outcome: 'success' | 'failure', metadata: Record<string, string | number>): Promise<void> {
    this.db.insert(localServerEvents).values({ serverId, actorUserId, action, outcome, occurredAt: new Date(this.now()).toISOString(), detail: JSON.stringify(metadata) }).run()
  }

  private serverRow(serverId: string) {
    const server = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    if (!server) throw new ServerModsError('SERVER_NOT_FOUND', 'The registered server was not found.')
    return server
  }
}

async function hashFile(path: string, expected: FileIdentity): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const actual = await handle.stat()
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size || actual.mtimeMs !== expected.mtimeMs) throw new ServerModsError('FILE_CHANGED', 'The selected mod changed during the operation.')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path, { fd: handle.fd, autoClose: false })) hash.update(chunk as Buffer)
    const after = await handle.stat()
    if (after.size !== expected.size || after.mtimeMs !== expected.mtimeMs) throw new ServerModsError('FILE_CHANGED', 'The selected mod changed while it was being inspected.')
    return hash.digest('hex')
  } finally { await handle.close() }
}
