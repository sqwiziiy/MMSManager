import {NodeLifecycle} from './lifecycle.js'
import {corroboratePlayer} from './workspace.js'
import {inFileScope} from '../servers/scoped-filesystem.js'
import {NodeConfiguration} from './configuration.js'
import {DataLedger} from './data-ledger.js'
import {NodeData} from './data-supervisor.js'
/** Private node-side process. Only this process holds game handles/stdin. The network
 * agent can be replaced without detaching games or reacquiring any PID. */
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { nodeIdSchema } from '@mmsmanager/shared/agent'
import { withProcessOperation } from '../servers/process-exit.js'
import { delivery, runtimeInventory, type Delivery } from '@mmsmanager/shared/remote'
import { serverInstallRequestSchema } from '@mmsmanager/shared'
import { openDatabase } from '../db/client.js'
import { users, localServers, localServerRuntime } from '../db/schema.js'
import { ServerRegistry } from '../servers/registry.js'
import { JavaRuntimeRegistry } from '../servers/java.js'
import { selectAutomaticJavaRuntime } from '../servers/java-selection.js'
import { createLocalProvider } from '../providers/local.js'
import { serveFiles } from './file-supervisor.js'
import { GameTelemetry } from './game-telemetry.js'
import { prepareTelemetrySpool, TelemetrySampler } from './telemetry-sampler.js'
import { ServerProviderRegistry } from '../providers/provider.js'

const actor = 'runtime-service'
const failure = (code: string) => Object.assign(new Error(code), { code })
const errorCode = (e: unknown) =>
  typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' && /^[A-Z0-9_-]{1,80}$/i.test(e.code)
    ? e.code.toUpperCase()
    : 'RUNTIME_FAILED'
async function main() {
  process.umask(0o077)
  const stateRoot = process.env['MMS_AGENT_STATE_DIR']
  if (!process.argv[2] && !stateRoot) throw Error('Missing private runtime directory')
  const dir = resolve(process.argv[2] ?? join(stateRoot!, 'runtime'))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let registered: unknown = process.argv[3]
  if (!registered && stateRoot) {
    const path = join(stateRoot, 'identity.sqlite'),
      st = await lstat(path)
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || (process.getuid && st.uid !== process.getuid()))
      throw Error('Private identity unavailable')
    const identity = new Database(path, { readonly: true, fileMustExist: true })
    try {
      registered = (identity.prepare('SELECT node FROM identity WHERE id=1').get() as { node?: string } | undefined)
        ?.node
    } finally {
      identity.close()
    }
  }
  const node = nodeIdSchema.parse(registered)
  const state = await lstat(dir)
  if (
    state.isSymbolicLink() ||
    !state.isDirectory() ||
    state.mode & 0o077 ||
    (process.getuid && state.uid !== process.getuid()) ||
    (await realpath(dir)) !== dir
  )
    throw Error('Insecure runtime directory')
  // SQLite's separate OS-held lock survives neither exit nor reboot. No lock stealing/stale PID deletion.
  const owner = new Database(join(dir, 'supervisor-lock.sqlite'), { timeout: 0 })
  owner.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (node TEXT PRIMARY KEY)')
  const bound = owner.prepare('SELECT node FROM owner LIMIT 1').get() as { node: string } | undefined
  if (bound && bound.node !== node) throw Error('Already bound')
  owner.prepare('INSERT OR IGNORE INTO owner VALUES (?)').run(node)
  owner.exec('COMMIT; BEGIN EXCLUSIVE')
  const imports = join(dir, 'imports')
  await mkdir(imports, { mode: 0o700, recursive: true })
  const safeImports = async () => {
    const st = await lstat(imports)
    if (!st.isDirectory() || st.mode & 0o077 || st.uid !== state.uid || (await realpath(imports)) !== imports)
      throw failure('UNSAFE_IMPORT_ROOT')
  }
  await safeImports()
  const { native, db } = await openDatabase({ path: join(dir, 'registry.sqlite'), role: 'agent' })
  const boot = randomUUID()
  native.exec(`CREATE TABLE IF NOT EXISTS runtime_inbox(id TEXT PRIMARY KEY, digest TEXT NOT NULL, envelope TEXT NOT NULL, status TEXT NOT NULL, error TEXT, serverId TEXT, created INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, boot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runtime_link (id INTEGER PRIMARY KEY CHECK(id=1), session TEXT, seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS runtime_status (id INTEGER PRIMARY KEY CHECK(id=1), node TEXT NOT NULL, boot TEXT NOT NULL, seen INTEGER NOT NULL, inventory TEXT NOT NULL);
    UPDATE runtime_inbox SET status=CASE WHEN claimed=1 THEN 'unknown' ELSE 'expired' END,error='SUPERVISOR_INTERRUPTED',envelope='{}' WHERE status='received';
    DELETE FROM runtime_link;`)
  native.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_boot(singleton INTEGER PRIMARY KEY CHECK(singleton=1),boot TEXT NOT NULL)')
  native.prepare('INSERT OR REPLACE INTO runtime_workspace_boot VALUES(1,?)').run(boot)
  const at = new Date().toISOString()
  if (!db.select().from(users).where(eq(users.id, actor)).get())
    db.insert(users)
      .values({
        id: actor,
        username: actor,
        usernameKey: actor,
        displayName: 'Agent runtime',
        role: 'member',
        passwordHash: '!',
        enabled: false,
        createdAt: at,
        updatedAt: at,
        passwordChangedAt: at,
      })
      .run()
  const registry = new ServerRegistry(db, dir, { MMSMANAGER_IMPORT_ROOTS: imports }),
    java = new JavaRuntimeRegistry()
  await registry.prepare()
  await java.scan()
  prepareTelemetrySpool(native)
  const recovery=join(dir,'node-software-recovery')
  await mkdir(recovery,{recursive:true,mode:0o700})
  const rs=await lstat(recovery)
  if(!rs.isDirectory()||rs.uid!==state.uid||rs.mode&0o077||await realpath(recovery)!==recovery)throw failure('UNSAFE_RECOVERY_ROOT')
  const df=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
  try{await df.sync()}finally{await df.close()}
  const dataLedger=new DataLedger(native)
  const nodeScope=<T>(fn:()=>Promise<T>)=>inFileScope([registry.managedRoot,join(dir,'server-backups'),join(dir,'properties-backups'),join(dir,'node-software-recovery')],fn,1024)
  const local = await createLocalProvider({ db, servers: registry, javaRuntimes: java, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', nodeScope }, 1000)
  const provider = new ServerProviderRegistry(() => 'local', [local.provider])
  const config=new NodeConfiguration(native,provider,local,java,dataLedger,nodeScope)
  const lifecycle=new NodeLifecycle(native,local,dataLedger,dir)
  config.lifecycle=lifecycle
  await nodeScope(()=>config.recover())
  dataLedger.reconcile()
  local.nodeData.guard(id=>dataLedger.blocked(id)||lifecycle.blocked(id))
  const nodeData=new NodeData(dataLedger,provider,local.nodeData,dir,registry.managedRoot,config)
  await dataLedger.reconcileSwitches(s=>nodeData.scoped(async()=>(await provider.call(s,'properties','get')).sha256))
  local.start();config.tasks.start()
  // Bulk I/O uses a separate bounded same-UID mailbox; there is no node network listener.
  let stopFiles: (()=>void) | undefined
  try { stopFiles=await serveFiles(dir,node,registry.managedRoot,db,provider,(session)=>!!native.prepare('SELECT 1 FROM runtime_link WHERE session=? AND seen>?').get(session,Date.now()-4000),nodeData,port=>local.installs.preflightPort(port)) }
  catch { console.warn('Node file capability unavailable; runtime continues.') }
  const games: GameTelemetry = new GameTelemetry(
    () => registry.listPublic(),
    (id) => local.ownedTelemetry(id),
    (id) => provider.call(id, 'players', 'players'),
    (id, at, count) => sampler.recordPlayers(id, at, count),
  )
  const sampler: TelemetrySampler = new TelemetrySampler(native, (settings) => games.read(settings), dir)
  const telemetryTimer = setInterval(() => {
    void sampler.tick().catch(() => {
      /* sampling cannot tear down an owned game */
    })
  }, 250)
  telemetryTimer.unref()
  const inventory = async () =>
    runtimeInventory.parse(
      [...await Promise.all(
        (await registry.listPublic()).map(async (s) => {
          const r = await provider.call(s.id, 'runtime', 'get')
          const revision = db
            .select({ at: localServerRuntime.updatedAt })
            .from(localServerRuntime)
            .where(eq(localServerRuntime.serverId, s.id))
            .get()?.at
          return {
            id: s.id,
            name: s.name,
            software: s.software,
            version: s.version,
            port: s.port,
            state: r.status,
            lastExitCode: r.lastExitCode,
            managed: s.managed,
            generation: lifecycle.blocked(s.id) ? 'lifecycle:ambiguous'
              : r.status === 'running' && local.processSession(s.id) ? 'running:' + local.processSession(s.id)
              : (r.maintenancePending || dataLedger.blocked(s.id) ? 'maintenance:' : '') +
                [r.status, r.startedAt ?? '-', revision ?? '-'].join(':'),
          }
        }),
      ),...lifecycle.retained()].slice(0,128),
    )
  function fresh(d: Delivery) {
    const now = Date.now()
    const lease = native.prepare('SELECT 1 FROM runtime_link WHERE session=? AND seen>?').get(d.session, now - 3000)
    if (d.nodeId !== node || d.deadline < now || d.deadline > now + 30000 || !lease)
      throw failure('SESSION_OR_DEADLINE_EXPIRED')
  }
  let provisioning = false
  async function perform(d: Delivery): Promise<string | null> {
    if (d.action.type !== 'create' && d.action.type !== 'import') return execute(d)
    if (provisioning) throw failure('PROVISIONING_BUSY')
    provisioning = true
    try {
      return await execute(d)
    } finally {
      provisioning = false
    }
  }
  async function execute(d: Delivery): Promise<string | null> {
    const a = d.action
    if (a.type === 'create' || a.type === 'import') {
      if ((await registry.listPublic()).length >= 128) throw failure('NODE_SERVER_LIMIT')
      const choose = (required: number | null) => {
        const j =
          selectAutomaticJavaRuntime(required, java.list()).runtime ?? (required === null ? java.list()[0] : null)
        if (!j) throw failure('NO_COMPATIBLE_JAVA')
        return j.path
      }
      if (a.type === 'create') {
        const { type: _, ...input } = a
        void _
        await local.installs.requireAvailablePort(a.port)
        const javaPath = choose(await local.installs.requiredJavaForVersion(a.version))
        fresh(d)
        const operation = await local.installs.create(serverInstallRequestSchema.parse({ ...input, javaPath }), actor)
        for (;;) {
          const current = local.installs.get(operation.id)
          if (!current || current.status === 'failed') throw failure(current?.error?.code ?? 'INSTALL_FAILED')
          if (current.status === 'completed') return current.serverId
          await sleep(350)
        }
      }
      await safeImports()
      const path = join(imports, a.folder),
        st = await lstat(path)
      if (st.isSymbolicLink() || (await realpath(path)) !== path || st.uid !== state.uid || st.mode & 0o022)
        throw failure('UNSAFE_IMPORT')
      fresh(d)
      if (st.isDirectory())
        return (
          await registry.registerImport(
            { path, name: a.name, minMemoryMb: a.minMemoryMb, maxMemoryMb: a.maxMemoryMb },
            actor,
          )
        ).id
      if (
        !a.trustExecutable ||
        !a.acceptEula ||
        !a.folder.toLowerCase().endsWith('.zip') ||
        !st.isFile() ||
        st.nlink !== 1
      )
        throw failure('TRUSTED_LOCAL_ZIP_REQUIRED')
      const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const check = await fd.stat()
        if (check.dev !== st.dev || check.ino !== st.ino || check.nlink !== 1 || check.size !== st.size)
          throw failure('IMPORT_CHANGED')
        const preview = await local.zipImports.stage(
          a.folder,
          fd.createReadStream({ autoClose: false }),
          () => false,
          actor,
        )
        return (
          await local.zipImports.publish(
            {
              token: preview.token,
              name: a.name,
              minMemoryMb: a.minMemoryMb,
              maxMemoryMb: a.maxMemoryMb,
              acceptEula: true,
              trustExecutable: true,
              javaPath: choose(preview.requiredJavaMajor),
            },
            actor,
          )
        ).id
      } finally {
        await fd.close()
      }
    }
    const server = (await inventory()).find((s) => s.id === a.serverId)
    if (!server?.managed) throw failure('MANAGED_SERVER_REQUIRED')
    fresh(d)
    if (server.generation !== d.generation) throw failure('STATE_CHANGED')
    if(a.type==='minecraft'||a.type==='player'){
      const sid=local.processSession(a.serverId)
      if(!sid||a.generation!==d.generation||a.generation!=='running:'+sid)throw failure('STATE_CHANGED')
      if(a.type==='minecraft')await provider.call(a.serverId,'consoleWrite','sendCommand',actor,a.command,sid)
      else {
        const response=await provider.call(a.serverId,'playerActions','playerAction',actor,a.action,a.username??null,sid)
        const target=db.select({dir:localServers.directory}).from(localServers).where(eq(localServers.id,a.serverId)).get()
        const confirmed=response.state==='confirmed'&&target&&dirname(resolve(target.dir))===registry.managedRoot&&
          await inFileScope([target.dir],()=>corroboratePlayer(provider,a.serverId,target.dir,a.action,a.username??null)).catch(()=>false)
        if(!confirmed||local.processSession(a.serverId)!==sid)throw failure('GAME_RESULT_UNVERIFIED')
      }
    } else if (a.type === 'console') await provider.call(a.serverId, 'consoleWrite', 'sendCommand', actor, a.command)
    else await withProcessOperation({kind:'panel',action:a.type,id:d.id},()=>provider.call(a.serverId,'lifecycle',a.type,actor))
    return a.serverId
  }
  let live = 0,
    scanning = false
  async function publish() {
    if (scanning) return
    scanning = true
    try {
      const data = await inventory()
      native
        .prepare(
          'INSERT INTO runtime_status VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET node=excluded.node,boot=excluded.boot,seen=excluded.seen,inventory=excluded.inventory',
        )
        .run(node, boot, Date.now(), JSON.stringify(data))
    } finally {
      scanning = false
    }
  }
  await publish()
  // Keep the exclusive owner connection reachable; only this process consumes commands.
  async function finish(id: string, status: string, code: string | null, serverId: string | null) {
    // If SQLite is temporarily full, keep the known outcome in memory and the durable
    // claimed receipt on disk. Do not retry the side effect, drop ownership, or crash.
    for (;;) {
      try {
        native
          .prepare("UPDATE runtime_inbox SET status=?,error=?,serverId=coalesce(?,serverId),envelope='{}' WHERE id=?")
          .run(status, code, serverId, id)
        return
      } catch {
        await sleep(1000)
      }
    }
  }
  const poll = () => {
    if (!owner.inTransaction) throw Error('Runtime ownership lost')
    const rows = native
      .prepare("SELECT id,envelope FROM runtime_inbox WHERE status='received' AND claimed=0 ORDER BY created LIMIT 4")
      .all() as { id: string; envelope: string }[]
    for (const row of rows) {
      if (live >= 4) break
      const d = delivery.parse(JSON.parse(row.envelope)),
        now = Date.now()
      const valid = native.prepare('SELECT 1 FROM runtime_link WHERE session=? AND seen>?').get(d.session, now - 3000)
      if (!valid || d.nodeId !== node || now > d.deadline || d.deadline > now + 30000) {
        native
          .prepare("UPDATE runtime_inbox SET status='expired',error='SESSION_OR_DEADLINE_EXPIRED',envelope='{}' WHERE id=?")
          .run(row.id)
        continue
      }
      const claim = native
        .prepare("UPDATE runtime_inbox SET claimed=1 WHERE id=? AND boot=? AND claimed=0 AND status='received'")
        .run(row.id, boot)
      if (!claim.changes) continue
      live++
      void perform(d)
        .then(
          (id) => finish(d.id, 'succeeded', null, id),
          (e) => {
            const code = errorCode(e)
            return finish(
              d.id,
              code==='GAME_RESULT_UNVERIFIED' ? 'succeeded' : code.startsWith('SQLITE') || (code==='COMMAND_WRITE_FAILED'||code==='STDIN_WRITTEN_AUDIT_UNAVAILABLE') ? 'unknown' : code === 'SESSION_OR_DEADLINE_EXPIRED' ? 'expired' : 'failed',
              code,
              null,
            )
          },
        )
        .finally(() => {
          live--
          void publish().catch(() => {})
        })
    }
  }
  // Transient DB contention or unavailability suspends dispatch, not game processes.
  const worker = setInterval(() => {
    try {
      poll()
    } catch {
      /* next tick retries the read */
    }
  }, 70)
  worker.ref()
  setInterval(() => {
    void publish().catch(() => {})
  }, 700)
  const gc = setInterval(() => {
    try {
      native
        .prepare("DELETE FROM runtime_inbox WHERE created<? AND status NOT IN ('received','unknown')")
        .run(Date.now() - 30 * 86400000)
    } catch {
      // Retention is optional: keep the old receipts and all live Java handles.
    }
  }, 86400000)
  gc.unref()
  let closing = false
  const stop = async () => {
    if (closing) return
    closing = true
    clearInterval(worker)
    stopFiles?.()
    // An intentional *supervisor* service stop is a graceful local shutdown.
    // Replacing/stopping only the transport never runs this hook.
    try {
      await config.tasks.stop();await local.stop()
    } finally {
      process.exit(0)
    }
  }
  process.once('SIGTERM', () => {
    void stop()
  })
  process.once('SIGINT', () => {
    void stop()
  })
}
main().catch(() => {
  console.error('Private runtime supervisor unavailable; no process was adopted.')
  process.exitCode = 1
})
