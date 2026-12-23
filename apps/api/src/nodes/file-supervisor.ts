import { nodeRootHints } from './root-directory-hints.js'
import {readWorkspace} from './workspace.js'
import type { NodeData } from './data-supervisor.js'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { portPreflightInput, type PortPreflightResult, z,memberTextPath } from '@mmsmanager/shared/file-link'
import { fileRequest, FILE_FRAME, transferStart, type FileRequest } from '@mmsmanager/shared/file-link'
import {
  serverFileCreateSchema,
  serverFileMoveSchema,
  serverFileRenameSchema,
  serverFileWriteSchema,
  serverFilePathQuerySchema,
  serverFileReadQuerySchema,
  serverPropertiesUpdateRequestSchema,
  serverJarFilenameSchema,
  serverJarUploadInstallQuerySchema,
} from '@mmsmanager/shared'
import type { AppDatabase } from '../db/client.js'
import { localServers } from '../db/schema.js'
import type { ServerProviderRegistry } from '../providers/provider.js'
import { FileSpool, refused } from './file-spool.js'
import { inFileScope } from '../servers/scoped-filesystem.js'
import { normalizeRulePath } from '../auth/file-access.js'
const sid = z.object({ id: z.uuid() }).strict()
const uploadInput = z.object({ id: z.uuid(), body: z.unknown() }).strict()
const nameInput = z.object({ name: serverJarFilenameSchema }).strict()
const actor = 'runtime-service'
const publicError = (e: unknown) =>
  e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && /^[A-Z_0-9]{1,80}$/.test(e.code)
    ? e.code
    : 'INVALID_FILE_OPERATION'

async function trustedJar(dir: string, hash: string) {
  const filename = join(dir, 'trusted-jars.sha256')
  const fd = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => null)
  if (!fd) throw refused('JAR_NOT_TRUSTED_ON_NODE')
  try {
    const before = await fd.stat()
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size > 128 * 1024 ||
      before.mode & 0o077 ||
      before.uid !== process.getuid?.()
    )
      throw refused('JAR_NOT_TRUSTED_ON_NODE')
    const buf = Buffer.alloc(before.size + 1)
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0)
    const after = await fd.stat()
    if (
      bytesRead !== before.size ||
      after.nlink !== 1 ||
      before.ctimeMs !== after.ctimeMs ||
      !buf
        .subarray(0, bytesRead)
        .toString('ascii')
        .split(/\r?\n/)
        .some((line) => line === hash)
    )
      throw refused('JAR_NOT_TRUSTED_ON_NODE')
  } finally {
    await fd.close()
  }
}
export async function serveFiles(
  dir: string,
  node: string,
  managedRoot: string,
  db: AppDatabase,
  provider: ServerProviderRegistry,
  lease: (s: string) => boolean,
  data?:NodeData,
  preflightPort?: (port:number) => Promise<PortPreflightResult>,
) {
  if (process.platform !== 'linux') throw refused('FILE_PLATFORM_UNSUPPORTED')
  const spoolRoot = join(dir, 'file-transfers')
  await mkdir(spoolRoot, { recursive: true, mode: 0o700 })
  const st = await lstat(spoolRoot)
  if (
    !st.isDirectory() ||
    st.mode & 0o077 ||
    st.uid !== process.getuid?.() ||
    (await realpath(spoolRoot)) !== spoolRoot
  )
    throw refused('FILE_STORAGE_UNSAFE')
  // Only process-owned staging names in the private directory. The regular path exists
  // solely between open(O_EXCL) and unlink; after unlink the fd owns the bytes.
  for (const name of await readdir(spoolRoot))
    if (/^[0-9a-f-]{36}\.part$/.test(name)) {
      const p = join(spoolRoot, name),
        s = await lstat(p)
      if (s.isFile() && s.nlink === 1 && s.uid === st.uid) await unlink(p)
    }
  const spool = new FileSpool(spoolRoot)
  // Isolated private mailbox; no Unix/TCP listener and no bulk records in the registry DB.
  const mailbox = join(spoolRoot, 'ipc.sqlite'),
    generation = randomUUID()
  for (const name of [mailbox, mailbox + '-wal', mailbox + '-shm', mailbox + '-journal']) {
    const stat = await lstat(name).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
      return undefined
    })
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== st.uid || stat.mode & 0o077))
      throw refused('FILE_STORAGE_UNSAFE')
  }
  const ipc = new Database(mailbox, { timeout: 100 })
  ipc.exec(`PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    PRAGMA wal_autocheckpoint=32; PRAGMA journal_size_limit=1048576; PRAGMA max_page_count=8192;
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), node TEXT NOT NULL, generation TEXT NOT NULL, seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS frames(id TEXT PRIMARY KEY,generation TEXT NOT NULL,deadline INTEGER NOT NULL,phase INTEGER NOT NULL,body TEXT NOT NULL CHECK(length(body)<=2097152));
    CREATE TRIGGER IF NOT EXISTS bounded BEFORE INSERT ON frames WHEN (SELECT count(*) FROM frames)>=8 BEGIN SELECT RAISE(ABORT,'frame limit'); END;
    DELETE FROM frames;`)
  ipc.exec('CREATE TABLE IF NOT EXISTS port_preflight_capability(generation TEXT PRIMARY KEY); DELETE FROM port_preflight_capability')
  if (preflightPort) ipc.prepare('INSERT INTO port_preflight_capability VALUES(?)').run(generation)
  ipc.exec('CREATE TABLE IF NOT EXISTS inventory_v2_capability(generation TEXT PRIMARY KEY); DELETE FROM inventory_v2_capability')
  ipc.prepare('INSERT INTO inventory_v2_capability VALUES(?)').run(generation)
  ipc.exec('CREATE TABLE IF NOT EXISTS root_hints_capability(generation TEXT PRIMARY KEY); DELETE FROM root_hints_capability')
  ipc.prepare('INSERT INTO root_hints_capability VALUES(?)').run(generation)
  ipc.exec('DROP TABLE IF EXISTS workspace_capability; CREATE TABLE workspace_capability(version INTEGER NOT NULL); INSERT INTO workspace_capability VALUES(1)')
  ipc.exec('CREATE TABLE IF NOT EXISTS lifecycle_capability(generation TEXT PRIMARY KEY); DELETE FROM lifecycle_capability')
  if(data?.config?.lifecycle)ipc.prepare('INSERT INTO lifecycle_capability VALUES(?)').run(generation)
  ipc.exec('CREATE TABLE IF NOT EXISTS delegated_launch_capability(generation TEXT PRIMARY KEY); DELETE FROM delegated_launch_capability')
  if(data?.config)ipc.prepare('INSERT INTO delegated_launch_capability VALUES(?)').run(generation)
  ipc.exec('CREATE TABLE IF NOT EXISTS config_capability(generation TEXT PRIMARY KEY);DELETE FROM config_capability')
  if(data?.config)ipc.prepare('INSERT INTO config_capability VALUES(?)').run(generation)
  ipc.exec('DROP TABLE IF EXISTS data_capability; CREATE TABLE data_capability(version INTEGER NOT NULL)')
  if(data)ipc.prepare('INSERT INTO data_capability VALUES(1)').run()
  ipc.prepare('INSERT OR REPLACE INTO owner VALUES(1,?,?,?)').run(node, generation, Date.now())
  let active = 0,
    closing = false
  async function perform(r: FileRequest) {
    const fresh = () => {
      if (r.node !== node || r.deadline < Date.now() || r.deadline > Date.now() + 120000 || !lease(r.session))
        throw refused('FILE_SESSION_EXPIRED')
    }
    fresh()
    if (r.method === 'portPreflight') {
      if (!preflightPort || r.server !== node) throw refused('NODE_PORT_CHECK_UNSUPPORTED')
      const result = await preflightPort(portPreflightInput.parse(r.input).port)
      fresh()
      return result
    }
    const server = db.select().from(localServers).where(eq(localServers.id, r.server)).get()
    const input=r.input as {kind?:string}|null
    const lifecycle=r.method==='dataGet'||r.method==='dataReserve'||r.method==='dataList'||
      r.method==='dataRead'&&input?.kind==='lifecycle'||r.method==='dataSubmit'&&['serverRestore','serverUnregister','serverRename'].includes(input?.kind??'')
    if(!server||(!lifecycle && (
      !server.managed ||
      server.source !== 'created' ||
      server.removedAt ||
      dirname(resolve(server.directory)) !== managedRoot
    )))
      throw refused('MANAGED_SERVER_REQUIRED')
    const scope = [node, r.actor, r.server].join(':'),
      s = r.server,
      a = r.input
    if(r.method==='configCancel'){
      if(!data?.config)throw refused('CONFIG_UNAVAILABLE')
      return data.config.cancel(s,sid.parse(a).id)
    }
    if(['dataRead','dataReserve','dataSubmit','dataGet','dataList','backupDownload','backupReady','previewBegin','previewReady'].includes(r.method)){
      if(!data)throw refused('REMOTE_DATA_UNAVAILABLE')
      switch(r.method){
        case 'dataRead':return data.read(s,a)
        case 'dataReserve':return data.reserve(s,scope)
        case 'dataSubmit':return data.submit(s,scope,a)
        case 'dataGet':return data.get(s,sid.parse(a).id)
        case 'dataList':return data.list(s)
        case 'backupDownload':return data.beginDownload(s,scope,sid.parse(a).id)
        case 'backupReady':return data.ready(scope,sid.parse(a).id)
        case 'previewBegin':return data.beginPreview(s,scope,sid.parse(a).id)
        case 'previewReady':return data.previewReady(scope,sid.parse(a).id)
      }
    }
    return inFileScope(
      [server.directory, join(dir, 'server-file-recoveries'), join(dir, 'properties-backups')],
      async () => {
        switch (r.method) {
          case 'wsSessions': case 'wsLogs': case 'wsPlayers': case 'wsLists': return readWorkspace(provider,s,server.directory,r.method,a)
          case 'list': {
            const adminList=serverFilePathQuerySchema.extend({inventoryVersion:z.literal(2)}).strict().safeParse(a)
            if(adminList.success) return provider.call(s,'files','list',adminList.data.path,actor,2)
            if (z.object({path:z.literal(''),rootHints:z.literal(true)}).strict().safeParse(a).success) {
              const list = await provider.call(s,'files','list','',actor)
              return {...list,protectedRoots:await nodeRootHints(server.directory)}
            }
            return provider.call(s, 'files', 'list', serverFilePathQuerySchema.parse(a).path, actor)
          }
          case 'read':
            return provider.call(s, 'files', 'read', serverFileReadQuerySchema.parse(a).path, actor)
          case 'create': {
            const d = serverFileCreateSchema.parse(a)
            return provider.call(s, 'files', 'create', actor, d.path, d.kind, d.text)
          }
          case 'memberText': {
            const d=serverFileWriteSchema.parse(a)
            if(!memberTextPath.safeParse(d.path).success)throw refused('MEMBER_TEXT_NOT_GRANTED')
            return provider.call(s,'files','writeText',actor,d.path,d.text,d.expectedSha256,'member-text')
          }
          case 'write': {
            const d = serverFileWriteSchema.parse(a)
            return provider.call(s, 'files', 'writeText', actor, d.path, d.text, d.expectedSha256)
          }
          case 'rename': {
            const d = serverFileRenameSchema.parse(a)
            return provider.call(s, 'files', 'rename', actor, d.path, d.newName)
          }
          case 'move': {
            const d = serverFileMoveSchema.parse(a)
            return provider.call(s, 'files', 'move', actor, d.sourcePath, d.destinationDirectory)
          }
          case 'delete': {
            const d = z
              .object({ path: z.string().min(1).max(2048), confirm: z.literal(true) })
              .strict()
              .parse(a)
            return provider.call(s, 'files', 'trash', actor, d.path)
          }
          case 'copy': {
            const d = serverFileMoveSchema.parse(a)
            const inv = await provider.call(s, 'files', 'list', d.destinationDirectory, actor)
            if (!inv.canUpload) throw refused('FILE_PROTECTED')
            const src = await provider.call(s, 'files', 'download', d.sourcePath, actor),
              tmp = await spool.snapshot(scope, d.sourcePath, src)
            try {
              return await provider.call(
                s,
                'files',
                'upload',
                actor,
                d.destinationDirectory,
                basename(d.sourcePath),
                (async function* () {
                  for (let i = 0; i < tmp.size; ) {
                    fresh()
                    const b = Buffer.from((await spool.pull(scope, tmp.id, i)).data, 'base64')
                    i += b.length
                    yield b
                  }
                })(),
                () => false,
              )
            } finally {
              spool.cancel(scope, tmp.id)
            }
          }
          case 'propertiesGet':
            return { properties: { ...(await provider.call(s, 'properties', 'get')), backups: [] } }
          case 'propertiesSet': {
            const {
              expectedSha256,
              advancedProperties,
              confirmOnlineModeChange,
              confirmLevelNameChange,
              confirmWorldGenerationChange,
              confirmResourcePackChange,
              confirmGamePortChange,
              ...update
            } = serverPropertiesUpdateRequestSchema.parse(a)
            if (advancedProperties) {
              const current = await provider.call(s, 'properties', 'get')
              for (const k of ['level-name', 'generate-structures', 'level-seed', 'level-type', 'generator-settings'])
                if (advancedProperties[k] !== undefined && advancedProperties[k] !== current.advancedProperties[k])
                  throw refused('REMOTE_WORLD_PROTECTED')
            }
            return {
              properties: {
                ...(await provider.call(s, 'properties', 'update', actor, update, {
                  expectedSha256,
                  advancedProperties,
                  confirmOnlineModeChange,
                  confirmLevelNameChange,
                  confirmWorldGenerationChange,
                  confirmResourcePackChange,
                  confirmGamePortChange,
                })),
                backups: [],
              },
            }
          }
          case 'mods':
            return { mods: await provider.call(s, 'mods', 'list') }
          case 'enable':
          case 'disable':
            return {
              mods: await provider.call(s, 'mods', 'setEnabled', actor, nameInput.parse(a).name, r.method === 'enable'),
            }
          case 'quarantine':
            return { mods: await provider.call(s, 'mods', 'quarantine', actor, nameInput.parse(a).name) }
          case 'restoreMod':
            return { mods: await provider.call(s, 'mods', 'restoreQuarantine', actor, sid.parse(a).id) }
          case 'begin': {
            if (a && typeof a === 'object' && 'size' in a && typeof a.size === 'number' && a.size > 128 * 1024 ** 2)
              throw refused('FILE_TOO_LARGE')
            const d = transferStart.parse(a)
            if (d.purpose === 'jar') {
              serverJarFilenameSchema.parse(d.path)
              if (!(await provider.call(s, 'mods', 'list')).supported) throw refused('UNSUPPORTED_SOFTWARE')
            } else {
              normalizeRulePath(d.path)
              await provider.call(s, 'files', 'checkUpload', actor, d.path, d.size)
            }
            return spool.start(scope, d)
          }
          case 'chunk': {
            const d = uploadInput.parse(a)
            return spool.chunk(scope, d.id, d.body)
          }
          case 'inspect':
            return spool.inspect(scope, sid.parse(a).id)
          case 'release':
          case 'cancel':
            return data?.has(sid.parse(a).id)?data.release(scope,sid.parse(a).id):spool.cancel(scope,sid.parse(a).id)
          case 'finish':
          case 'install': {
            const d = uploadInput.parse(a),
              install = r.method === 'install'
            return spool.publish(scope, d.id, install, async (meta, stream): Promise<unknown> => {
              fresh()
              if (meta.purpose === 'file') {
                const p = dirname(meta.path)
                return provider.call(
                  s,
                  'files',
                  'upload',
                  actor,
                  p === '.' ? '' : p,
                  basename(meta.path),
                  stream,
                  () => false,
                )
              }
              if (!install) return provider.call(s, 'mods', 'reviewUpload', actor, meta.path, stream, () => false)
              await trustedJar(dir, meta.sha256)
              return provider.call(
                s,
                'mods',
                'installReviewedUpload',
                actor,
                meta.path,
                stream,
                () => false,
                serverJarUploadInstallQuerySchema.parse(d.body),
                undefined,
                async () => {
                  fresh()
                  await trustedJar(dir, meta.sha256)
                },
              )
            })
          }
          case 'download': {
            const { path } = serverFileReadQuerySchema.parse(a)
            return spool.snapshot(scope, path, await provider.call(s, 'files', 'download', path, actor))
          }
          case 'pull': {
            const d = z.object({ id: z.uuid(), offset: z.number().int().nonnegative() }).strict().parse(a)
            return data?.has(d.id)?data.pull(scope,d.id,d.offset):spool.pull(scope, d.id, d.offset)
          }
        }
      },
    )
  }
  const next = ipc.prepare('SELECT id,body FROM frames WHERE phase=0 AND generation=? AND deadline>=? LIMIT 2')
  const claim = ipc.prepare("UPDATE frames SET phase=1,body='' WHERE id=? AND generation=? AND phase=0")
  const reply = ipc.prepare('UPDATE frames SET phase=2,body=? WHERE id=? AND generation=? AND phase=1')
  let lastActive = 0
  function poll() {
    if (closing) return
    try {
      if (active < 5)
        for (const row of next.all(generation, Date.now()) as { id: string; body: string }[]) {
          if (active >= 5 || !claim.run(row.id, generation).changes) continue
          active++
          lastActive = Date.now()
          void (async () => {
            let out: string
            try {
              const r = fileRequest.parse(JSON.parse(row.body))
              if (r.id !== row.id) throw refused('FILE_SESSION_EXPIRED')
              const value = await perform(r)
              out = JSON.stringify({ id: r.id, ok: true, value })
              if (Buffer.byteLength(out) > FILE_FRAME) throw refused('FILE_FRAME_LIMIT')
            } catch (e) {
              out = JSON.stringify({ id: row.id, ok: false, code: publicError(e) })
            }
            if (!closing) reply.run(out, row.id, generation)
          })()
            .catch(() => {
              /* Lost receipt stays ambiguous, never re-execute a claimed operation. */
            })
            .finally(() => {
              active--
            })
        }
    } catch {
      /* Retry reads only. */
    }
    if (!closing) setTimeout(poll, Date.now() - lastActive < 2000 ? 8 : 80).unref()
  }
  poll()
  const clock = setInterval(() => {
    try {
      data?.sweep()
      ipc.prepare('UPDATE owner SET seen=? WHERE generation=?').run(Date.now(), generation)
      ipc.prepare('DELETE FROM frames WHERE deadline<?').run(Date.now())
      if (!active) ipc.pragma('wal_checkpoint(PASSIVE)')
    } catch {
      /* fail closed */
    }
  }, 1000)
  clock.unref()
  return () => {
    closing = true
    clearInterval(clock)
    data?.sweep(true)
    spool.close()
    ipc.close()
  }
}
