import {planCore,publishCore,undoCore} from './software-publication.js'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync } from 'node:fs'
import {realpath} from 'node:fs/promises'
import {lstat,mkdir,open,readdir,rename,rm,openSync} from './scoped-filesystem.js'
import { join, relative, resolve, sep } from 'node:path'
import yauzl from 'yauzl'
import {crc32} from 'node:zlib'
import type { Entry, ZipFile } from 'yauzl'
import { and, desc, eq, isNull, or } from 'drizzle-orm'
import { minecraftVersionIdSchema, type ServerSoftwareChangeRequest, type ServerSoftwareCorrectionRequest, type ServerSoftwareDetection } from '@mmsmanager/shared'
import type { AppDatabase } from '../db/client.js'
import { localServerEvents, localServers, serverInstallOperations } from '../db/schema.js'
import type { ServerBackupService } from './backups.js'
import type { ServerProcessManager } from './processes.js'
import type { ServerRegistry } from './registry.js'
import { ServerInstallError, ServerInstallService } from './install.js'
import { detectNativeLoader, nativeLoaderMinecraftVersion, resolveNativeLaunch } from './native-loader.js'
import type { ServerLaunchConfiguration } from './native-loader.js'
import { generatedStartScript } from './runtime.js'
import { jvmOptionsSchema } from '@mmsmanager/shared'

const CORE_PATHS = ['server.jar', 'libraries', 'versions', 'start.sh'] as const
const PRIVATE_DIRECTORY = '.mmsmanager'
const SOFTWARE_ROLLBACK_DIRECTORY = 'software-rollback'
type ServerRow = typeof localServers.$inferSelect
type DetectedSoftware = { software: 'vanilla' | 'fabric' | 'paper' | 'forge' | 'neoforge'; version: string | null; loaderVersion: string | null; launch: ServerLaunchConfiguration }
type CoreIdentity = { name: string; dev: number; ino: number; directory: boolean }

export class ServerSoftwareError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && 'code' in error }
async function optionalLstat(path: string) {
  try { return await lstat(path) }
  catch (error) { if (isNodeError(error) && error.code === 'ENOENT') return null; throw error }
}
function isDirectChild(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolutePath(path) && !path.includes(sep)
}
function isAbsolutePath(path: string): boolean { return path.startsWith(sep) }
function isSoftware(value: string): value is 'vanilla' | 'fabric' | 'paper' | 'forge' | 'neoforge' {
  return value === 'vanilla' || value === 'fabric' || value === 'paper' || value === 'forge' || value === 'neoforge'
}
function registeredSoftware(row: ServerRow): string { return row.loader ?? row.software }

type JarEvidence = { mainClass: string | null; version: string | null; fabricVersion: string | null; fabricLoader: string | null }

async function jarEvidence(path: string): Promise<JarEvidence | null> {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) } catch { return null }
  let zip: ZipFile | null = null
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > 512 * 1024 * 1024) return null
    zip = await new Promise<ZipFile>((resolveZip, reject) => yauzl.fromFd(fd, {
      lazyEntries: true, autoClose: false, decodeStrings: true, strictFileNames: true, validateEntrySizes: true,
    }, (error, file) => error ? reject(error) : file ? resolveZip(file) : reject(new Error('Invalid JAR.'))))
    const archive = zip
    return await new Promise<JarEvidence>((resolveEvidence, reject) => {
      const result: JarEvidence = { mainClass: null, version: null, fabricVersion: null, fabricLoader: null }
      const seen = new Set<string>()
      let entries = 0
      archive.once('error', reject)
      archive.once('end', () => resolveEvidence(result))
      archive.on('entry', (entry: Entry) => {
        if (++entries > 20_000) { reject(new Error('JAR entry limit exceeded.')); return }
        const name = entry.fileName.toLowerCase()
        if (name !== 'meta-inf/manifest.mf' && name !== 'version.json' && name !== 'install.properties') { archive.readEntry(); return }
        if (seen.has(name) || entry.uncompressedSize > 64 * 1024) { reject(new Error('Ambiguous or oversized JAR metadata.')); return }
        seen.add(name)
        archive.openReadStream(entry, (error, stream) => {
          if (error || !stream) { reject(error ?? new Error('Invalid JAR metadata.')); return }
          const chunks: Buffer[] = []
          let size = 0
          stream.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > 64 * 1024) stream.destroy(new Error('JAR metadata exceeded the safe limit.'))
            else chunks.push(chunk)
          })
          stream.once('error', reject)
          stream.once('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            if (name === 'meta-inf/manifest.mf') {
              result.mainClass = /^Main-Class:\s*(.+)$/im.exec(text.replace(/\r?\n /g, ''))?.[1]?.trim() ?? null
            } else if (name === 'install.properties') {
              const game = /^game-version=([^\r\n]+)$/m.exec(text)?.[1]?.trim()
              const loader = /^fabric-loader-version=([^\r\n]+)$/m.exec(text)?.[1]?.trim()
              const parsed = minecraftVersionIdSchema.safeParse(game)
              if (parsed.success) result.fabricVersion = parsed.data
              if (loader && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/.test(loader) && !loader.includes('..')) result.fabricLoader = loader
            } else {
              try {
                const parsed = JSON.parse(text) as { id?: unknown }
                const id = minecraftVersionIdSchema.safeParse(parsed?.id)
                if (id.success) result.version = id.data
              } catch { /* No verifiable version in this JAR. */ }
            }
            archive.readEntry()
          })
        })
      })
      archive.readEntry()
    })
  } catch { return null }
  finally { if (zip) zip.close(); else closeSync(fd) }
}

// Read every member sequentially with yauzl's declared-size validation and CRC.
async function verifyCompleteJar(file:string,signal:AbortSignal){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW)
  const zip=await new Promise<ZipFile>((ok,bad)=>yauzl.fromFd(fd,{lazyEntries:true,autoClose:false,strictFileNames:true,validateEntrySizes:true},(e,z)=>e||!z?bad(e):ok(z))).catch(e=>{closeSync(fd);throw e})
  try{
    await new Promise<void>((ok,bad)=>{
      let total=0,count=0,manifest=false
      zip.on('error',bad).once('end',()=>manifest?ok():bad(new ServerSoftwareError('SOFTWARE_STAGE_INVALID','JAR manifest missing.')))
      zip.on('entry',(entry:Entry)=>{
        if(signal.aborted||++count>100000||(total+=entry.uncompressedSize)>1024*1024*1024)return bad(new ServerSoftwareError('SOFTWARE_STAGE_INVALID','JAR verification stopped.'))
        if(entry.fileName.toUpperCase()==='META-INF/MANIFEST.MF')manifest=true
        zip.openReadStream(entry,(err,stream)=>{
          if(err||!stream)return bad(err)
          let crc=0
          stream.on('data',(b:Buffer)=>{crc=crc32(b,crc);if(signal.aborted)stream.destroy(new Error('Cancelled'))})
          stream.once('error',bad).once('end',()=>{if(crc!==(entry.crc32>>>0))bad(new ServerSoftwareError('SOFTWARE_STAGE_INVALID','JAR checksum mismatch.'));else zip.readEntry()})
        })
      })
      zip.readEntry()
    })
  }finally{zip.close()}
}
export type SoftwareWatch={signal:AbortSignal; started:(id:string)=>void; publishing:()=>void}
export class ServerSoftwareService {
  constructor(
    private readonly db: AppDatabase,
    private readonly servers: ServerRegistry,
    private readonly processes: ServerProcessManager,
    private readonly backups: ServerBackupService,
    private readonly installs: ServerInstallService,
    private readonly now: () => number = Date.now,
  ) {}

  async inspect(serverId: string): Promise<ServerSoftwareDetection> {
    const row = this.serverRow(serverId)
    const detected = await this.detect(row)
    return {
      serverId,
      registeredSoftware: isSoftware(registeredSoftware(row)) ? registeredSoftware(row) as ServerSoftwareDetection['registeredSoftware'] : 'unknown',
      registeredVersion: row.version,
      detectedSoftware: detected?.software ?? null,
      detectedVersion: detected?.version ?? null,
      loaderVersion: detected?.loaderVersion ?? null,
      launchStrategy: detected?.launch.kind ?? null,
      jarName: detected?.launch.kind === 'jar' ? detected.launch.jarName : null,
      registrationMatches: Boolean(detected?.version && detected.software === registeredSoftware(row) && detected.version === row.version
        && (detected.launch.kind !== 'jar' || row.jarName === detected.launch.jarName)),
      rollbackAvailable: ['server-software-replaced', 'server-software-recovery-required'].includes(this.latestSoftwareOperation(serverId)?.action ?? ''),
    }
  }

  async correctRegistration(serverId: string, input: ServerSoftwareCorrectionRequest, actorUserId: string) {
    return this.processes.withStoppedServerOperation(serverId, async () => {
      const row = this.serverRow(serverId)
      this.requireAdminManaged(row)
      if (row.name !== input.confirmation) throw new ServerSoftwareError('SERVER_NAME_CONFIRMATION_MISMATCH', 'Type the exact server name to confirm this action.')
      const detected = await this.detect(row)
      if (!detected || detected.software !== input.software || detected.version !== input.version || detected.loaderVersion !== input.loaderVersion) {
        throw new ServerSoftwareError('SOFTWARE_FILES_CHANGED', 'The detected software files changed. Run detection again before correcting the registration.')
      }
      const at = new Date(this.now()).toISOString()
      const requiredJavaMajor = await this.installs.requiredJavaForVersion(input.version)
      this.db.transaction((tx) => {
        tx.update(localServers).set({
          software: input.software === 'forge' || input.software === 'neoforge' ? 'unknown' : input.software,
          loader: input.software === 'forge' || input.software === 'neoforge' ? input.software : null,
          version: input.version, requiredJavaMajor, jarName: detected.launch.kind === 'jar' ? detected.launch.jarName : null, updatedAt: at,
        }).where(and(eq(localServers.id, serverId), isNull(localServers.removedAt))).run()
        tx.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-software-registration-corrected', outcome: 'success', occurredAt: at,
          detail: JSON.stringify({ software: input.software, version: input.version, loaderVersion: input.loaderVersion, launchStrategy: detected.launch.kind }) }).run()
      })
      return { serverId, software: input.software, version: input.version }
    })
  }

  async replace(serverId: string, input: ServerSoftwareChangeRequest, actorUserId: string, watch?:SoftwareWatch) {
    let row = this.serverRow(serverId)
    this.requireAdminManaged(row)
    if (row.name !== input.confirmation) throw new ServerSoftwareError('SERVER_NAME_CONFIRMATION_MISMATCH', 'Type the exact server name to confirm this action.')
    if (!input.compatibilityAcknowledged) throw new ServerSoftwareError('SOFTWARE_WARNING_REQUIRED', 'Confirm that mods, plugins and worlds may not be compatible with the selected server software.')
    if (!row.javaPath || !row.javaMajor) throw new ServerSoftwareError('JAVA_NOT_VERIFIED', 'Choose and verify a Java runtime before changing server software.')

    // Keep the stopped-server gate from the snapshot through registry commit. Never
    // release it between verification and publication of a new core.
    const stageId = randomUUID()
    return this.processes.withStoppedServerOperation(serverId, async () => {
      row = this.serverRow(serverId)
      this.requireAdminManaged(row)
      const backup = {id:await this.backups.createWorldSafetyLocked(serverId,actorUserId,watch?.signal)}
      const verified=await this.backups.preview(serverId,backup.id,!!watch,!!watch)
      if(!verified.integrityValid || (watch && !verified.canRestore))throw new ServerSoftwareError('SOFTWARE_BACKUP_VERIFY_FAILED','The complete verified pre-change backup is unavailable.')
      if(watch)await this.backups.requireCoreDisjoint(serverId,backup.id,row.jarName)
      watch?.signal.throwIfAborted()
      if (row.name !== input.confirmation) throw new ServerSoftwareError('SERVER_NAME_CONFIRMATION_MISMATCH', 'The server name changed before replacement. Review the confirmation and retry.')
      const directory = await this.safeManagedDirectory(row)
      const rollback = watch ? await this.createNodeRollback(serverId,stageId) : await this.createRollbackDirectory(directory, stageId)
      const stage = watch?join(rollback,'.stage'):join(directory, `.mmsmanager-software-stage-${stageId}`)
      await mkdir(stage, { mode: 0o700 })
      const movedOld: string[] = []
      const movedNew: string[] = []
      let durable:unknown
      let startScriptInstalled = false
      let stagedJarName: string | null = null
      let stagedOperationId: string | null = null
      const oldCoreManifest: CoreIdentity[] = []
      try {
        const result = await this.installs.stageSoftwareChange(input, row, stage, actorUserId, watch)
        stagedJarName = result.jarName
        stagedOperationId = result.operationId
        for (const installerHelper of ['run.sh', 'run.bat', 'user_jvm_args.txt']) {
          const helper = await optionalLstat(join(stage, installerHelper))
          if (!helper) continue
          if (!helper.isFile() || helper.isSymbolicLink()) throw new ServerSoftwareError('SOFTWARE_STAGE_UNSAFE', 'The official installer produced an unsafe helper file.')
          await rm(join(stage, installerHelper), { force: false })
        }
        await this.verifyStage(stage, input.software, result.jarName)
        if(watch){
          if(row.jarName && !/^[^/\\]+\.jar$/i.test(row.jarName))throw new ServerSoftwareError('SOFTWARE_CORE_UNSAFE','Invalid registered core name.')
          if(result.jarName)await verifyCompleteJar(join(stage,result.jarName),watch.signal)
          if(input.software==='fabric'){
            const evidence=await jarEvidence(join(stage,'server.jar'))
            if(evidence?.mainClass!=='net.fabricmc.installer.ServerLauncher'||evidence.fabricVersion!==input.version||evidence.fabricLoader!==input.loaderVersion)
              throw new ServerSoftwareError('SOFTWARE_STAGE_INVALID','The Fabric launcher does not match the selected release.')
          }
        }
        const currentCorePaths = [...new Set([...CORE_PATHS, ...(row.jarName && !row.jarName.includes('/') && !row.jarName.includes('\\') ? [row.jarName] : []), ...(result.jarName && !result.jarName.includes('/') && !result.jarName.includes('\\') ? [result.jarName] : [])])]
        for (const name of currentCorePaths) {
          const source = join(directory, name)
          const stat = await optionalLstat(source)
          if (!stat) continue
          if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new ServerSoftwareError('SOFTWARE_CORE_UNSAFE', `The existing ${name} server file cannot be safely replaced.`)
          oldCoreManifest.push({ name, dev: stat.dev, ino: stat.ino, directory: stat.isDirectory() })
        }
        if(watch){
          const opts=jvmOptionsSchema.parse(JSON.parse(row.jvmOptionsJson))
          const script=generatedStartScript(row.javaPath!,{minMemoryMb:row.minMemoryMb,maxMemoryMb:row.maxMemoryMb,jvmOptions:opts},result.jarName??'server.jar',result.launch)
          const oldScript=await optionalLstat(join(directory,'start.sh'))
          // An untracked/custom launcher is operator data. It is not executed by MMSManager.
          let tracked=!oldScript
          if(oldScript&&row.startScriptSha256&&oldScript.isFile()&&oldScript.nlink===1&&oldScript.size<=32768){
            const f=await open(join(directory,'start.sh'),constants.O_RDONLY|constants.O_NOFOLLOW)
            try{tracked=createHash('sha256').update(await f.readFile()).digest('hex')===row.startScriptSha256}finally{await f.close()}
          }
          if(tracked){const f=await open(join(stage,'start.sh'),'wx',0o700);try{await f.writeFile(script)}finally{await f.close()}}
          const plan=await planCore(directory,rollback,stage,currentCorePaths.filter(n=>tracked||n!=='start.sh'),watch.signal)
          watch.signal.throwIfAborted()
          const old={software:row.software,loader:row.loader,version:row.version,jarName:row.jarName,requiredJavaMajor:row.requiredJavaMajor,startScriptSha256:row.startScriptSha256}
          const detail=JSON.stringify({rollbackId:stageId,backupId:backup.id,operationId:result.operationId,old,next:{software:input.software,version:input.version,jarName:result.jarName},oldCoreManifest,remotePublication:plan})
          watch.publishing()
          this.db.insert(localServerEvents).values({serverId,actorUserId,action:'server-software-recovery-required',outcome:'failure',occurredAt:new Date(this.now()).toISOString(),detail}).run()
          durable=plan
          await publishCore(directory,rollback,stage,plan)
          const at=new Date(this.now()).toISOString()
          this.db.transaction(tx=>{
            const n=tx.update(localServers).set({software:input.software==='forge'||input.software==='neoforge'?'unknown':input.software,
              loader:input.software==='forge'||input.software==='neoforge'?input.software:null,version:input.version,jarName:result.jarName,requiredJavaMajor:result.requiredJavaMajor,
              startScriptSha256:tracked?createHash('sha256').update(script).digest('hex'):null,updatedAt:at}).where(and(eq(localServers.id,serverId),isNull(localServers.removedAt))).run()
            if(n.changes!==1)throw new ServerSoftwareError('SERVER_NOT_FOUND','The registration changed.')
            tx.insert(localServerEvents).values({serverId,actorUserId,action:'server-software-replaced',outcome:'success',occurredAt:at,detail}).run()
          })
          // Only the empty staging directory is disposable after durable commit.
          return {serverId,software:input.software,version:input.version,backupId:backup.id,operationId:result.operationId}
        }
        for(const entry of oldCoreManifest){
          const name=entry.name,source=join(directory,name)
          const same=await lstat(source)
          if(same.dev!==entry.dev||same.ino!==entry.ino)throw new ServerSoftwareError('SOFTWARE_RECOVERY_REQUIRED','Core identity changed before publication.')
          await rename(source, join(rollback, name))
          movedOld.push(name)
        }
        const stagedCorePaths = [...new Set(['server.jar', 'libraries', 'versions', ...(result.jarName ? [result.jarName] : [])])]
        for (const name of stagedCorePaths) {
          const source = join(stage, name)
          const stat = await optionalLstat(source)
          if (!stat) continue
          if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new ServerSoftwareError('SOFTWARE_STAGE_UNSAFE', 'The staged server core contains an unsafe file.')
          await rename(source, join(directory, name))
          movedNew.push(name)
        }
        const launch = result.launch.kind === 'argfile' || input.software === 'forge' || input.software === 'neoforge'
          ? await resolveNativeLaunch(directory, input.software as 'forge' | 'neoforge', result.jarName)
          : result.launch
        const parsedOptions = jvmOptionsSchema.safeParse(JSON.parse(row.jvmOptionsJson))
        if (!parsedOptions.success) throw new ServerSoftwareError('SOFTWARE_SETTINGS_INVALID', 'The saved JVM options are invalid. Correct the runtime settings before replacing this server software.')
        const startScript = generatedStartScript(row.javaPath!, {
          minMemoryMb: row.minMemoryMb, maxMemoryMb: row.maxMemoryMb,
          jvmOptions: parsedOptions.data,
        }, result.jarName ?? 'server.jar', launch)
        const tempScript = join(stage, 'start.sh')
        const handle = await open(tempScript, 'wx', 0o700)
        try { await handle.writeFile(startScript); await handle.sync() } finally { await handle.close() }
        await rename(tempScript, join(directory, 'start.sh'))
        startScriptInstalled = true

        await rm(stage, { recursive: true, force: false })
        const at = new Date(this.now()).toISOString()
        const newSoftware = input.software === 'forge' || input.software === 'neoforge' ? 'unknown' : input.software
        const serverBackupId = backup.id
        this.db.transaction((tx) => {
          const changed = tx.update(localServers).set({ software: newSoftware, loader: input.software === 'forge' || input.software === 'neoforge' ? input.software : null,
            version: input.version, jarName: result.jarName, requiredJavaMajor: result.requiredJavaMajor, startScriptSha256: createHash('sha256').update(startScript).digest('hex'), updatedAt: at })
            .where(and(eq(localServers.id, serverId), isNull(localServers.removedAt))).run()
          if (changed.changes !== 1) throw new ServerSoftwareError('SERVER_NOT_FOUND', 'The registered server changed before the software replacement could be recorded.')
          tx.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-software-replaced', outcome: 'success', occurredAt: at,
            detail: JSON.stringify({ rollbackId: stageId, backupId: serverBackupId, operationId: result.operationId,
              old: { software: row.software, loader: row.loader, version: row.version, jarName: row.jarName, requiredJavaMajor: row.requiredJavaMajor, startScriptSha256: row.startScriptSha256 },
              next: { software: input.software, version: input.version, jarName: result.jarName }, oldCoreManifest, modsAndWorldsKept: true }) }).run()
        })
        return { serverId, software: input.software, version: input.version, backupId: serverBackupId, operationId: result.operationId }
      } catch (error) {
        if(watch&&durable){
          try{
            await undoCore(directory,rollback,durable)
            this.db.insert(localServerEvents).values({serverId,actorUserId,action:'server-software-rolled-back',outcome:'success',occurredAt:new Date(this.now()).toISOString(),detail:JSON.stringify({rollbackId:stageId})}).run()
          }catch{throw new ServerSoftwareError('SOFTWARE_RECOVERY_REQUIRED','Review the retained journal, previous core and verified safety snapshot on this node.')}
          throw new ServerSoftwareError('INTERRUPTED_ROLLED_BACK','The uncommitted software change was rolled back.')
        }
        if(watch){
          // Nothing in the active directory has been mutated before the durable intent.
          // Keep the private stage, including partially written files, out of game data.
          this.db.update(serverInstallOperations).set({partialDirectory:null}).where(eq(serverInstallOperations.partialDirectory, stage)).run()
          if(watch.signal.aborted)throw new ServerSoftwareError('INSTALL_CANCELLED','Software change cancelled before publication.')
          if(error instanceof ServerSoftwareError||error instanceof ServerInstallError)throw error
          throw new ServerSoftwareError('SOFTWARE_CHANGE_FAILED','Staging failed. The original software and recovery snapshot were retained.')
        }
        let recoveryFailed = false
        try {
          if (startScriptInstalled) await rm(join(directory, 'start.sh'), { force: true })
          for (const name of movedNew.reverse()) await rm(join(directory, name), { recursive: true, force: true })
          for (const name of movedOld.reverse()) await rename(join(rollback, name), join(directory, name))
        } catch { recoveryFailed = true }
        await rm(stage, { recursive: true, force: true }).catch(() => undefined)
        this.db.update(serverInstallOperations).set({ partialDirectory: null }).where(eq(serverInstallOperations.partialDirectory, stage)).run()
        if (!recoveryFailed) await rm(rollback, { recursive: true, force: true }).catch(() => undefined)
        if (recoveryFailed) {
          const at = new Date(this.now()).toISOString()
          this.db.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-software-recovery-required', outcome: 'failure', occurredAt: at,
            detail: JSON.stringify({ rollbackId: stageId, backupId: backup.id, operationId: stagedOperationId,
              old: { software: row.software, loader: row.loader, version: row.version, jarName: row.jarName, requiredJavaMajor: row.requiredJavaMajor, startScriptSha256: row.startScriptSha256 },
              next: { software: input.software, version: input.version, jarName: stagedJarName }, oldCoreManifest }) }).run()
          throw new ServerSoftwareError('SOFTWARE_RECOVERY_REQUIRED', 'Software installation failed and the previous core needs recovery. Its verified pre-change backup remains available; do not start this server until recovery is reviewed.')
        }
        if (error instanceof ServerSoftwareError || error instanceof ServerInstallError) throw error
        throw new ServerSoftwareError('SOFTWARE_CHANGE_FAILED', error instanceof Error ? error.message : 'The server software could not be changed. The previous core was restored.')
      }
    })
  }

  async rollback(serverId: string, confirmation: string, actorUserId: string) {
    return this.processes.withStoppedServerOperation(serverId, async () => {
      const row = this.serverRow(serverId)
      this.requireAdminManaged(row)
      if (row.name !== confirmation) throw new ServerSoftwareError('SERVER_NAME_CONFIRMATION_MISMATCH', 'Type the exact server name to confirm this action.')
      const latest = this.latestSoftwareOperation(serverId)
      if (!latest || !['server-software-replaced', 'server-software-recovery-required'].includes(latest.action)) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'There is no unapplied previous server core available for rollback.')
      const data = this.parseReplacementDetail(latest.detail)
      const directory = await this.safeManagedDirectory(row)
      const journal=JSON.parse(latest.detail) as {remotePublication?:unknown}
      const rollback = journal.remotePublication
        ? join(this.servers.dataDirectory,'node-software-recovery',serverId,data.rollbackId)
        : join(await this.requirePrivateDirectory(directory), SOFTWARE_ROLLBACK_DIRECTORY, data.rollbackId)
      const rollbackStat = await lstat(rollback).catch(() => null)
      if (!rollbackStat?.isDirectory() || rollbackStat.isSymbolicLink() || await realpath(rollback).catch(() => '') !== rollback) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved previous core is missing or unsafe; no files were changed.')
      if(journal.remotePublication){
        if(latest.action!=='server-software-recovery-required')throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE','A completed node upgrade is not automatically reverted after a possible world-format change.')
        await undoCore(directory,rollback,journal.remotePublication)
        // The replacement registry and success event commit together. With an intent
        // still outstanding, registry metadata is the prior profile.
        this.db.insert(localServerEvents).values({serverId,actorUserId,action:'server-software-rolled-back',outcome:'success',occurredAt:new Date(this.now()).toISOString(),detail:JSON.stringify({rollbackId:data.rollbackId})}).run()
        return {serverId,rolledBackTo:data.old.loader??data.old.software,version:data.old.version}
      }
      const forward = join(rollback, 'forward-core')
      await mkdir(forward, { recursive: true, mode: 0o700 })
      const forwardStat = await lstat(forward)
      if (!forwardStat.isDirectory() || forwardStat.isSymbolicLink() || await realpath(forward).catch(() => '') !== forward) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The forward-core recovery folder is unsafe; no files were changed.')
      const movedCurrent: Array<{ name: string; storedName: string }> = []
      const restoredOld: string[] = []
      try {
        const currentCorePaths = [...new Set([...CORE_PATHS, ...(row.jarName && !row.jarName.includes('/') && !row.jarName.includes('\\') ? [row.jarName] : []), ...(data.nextJarName && !data.nextJarName.includes('/') && !data.nextJarName.includes('\\') ? [data.nextJarName] : [])])]
        const previousCorePaths = [...new Set([...CORE_PATHS, ...(data.old.jarName && !data.old.jarName.includes('/') && !data.old.jarName.includes('\\') ? [data.old.jarName] : [])])]
        const oldIdentityByName = new Map(data.oldCoreManifest.map((entry) => [entry.name, entry]))
        for (const name of currentCorePaths) {
          const current = join(directory, name)
          const stat = await optionalLstat(current)
          if (!stat) continue
          if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new ServerSoftwareError('SOFTWARE_CORE_UNSAFE', `The current ${name} file cannot be safely replaced.`)
          const oldIdentity = oldIdentityByName.get(name)
          if (oldIdentity && stat.dev === oldIdentity.dev && stat.ino === oldIdentity.ino && stat.isDirectory() === oldIdentity.directory) continue
          const forwardPath = join(forward, name)
          const existingForward = await optionalLstat(forwardPath)
          const storedName = existingForward ? `${name}.${randomUUID()}` : name
          await rename(current, join(forward, storedName)); movedCurrent.push({ name, storedName })
        }
        for (const name of previousCorePaths) {
          const current = join(directory, name)
          const currentStat = await optionalLstat(current)
          const oldIdentity = oldIdentityByName.get(name)
          if (oldIdentity && currentStat && currentStat.dev === oldIdentity.dev && currentStat.ino === oldIdentity.ino && currentStat.isDirectory() === oldIdentity.directory) continue
          const previous = join(rollback, name)
          const stat = await optionalLstat(previous)
          if (!stat) {
            if (oldIdentity) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', `The original ${name} core file is missing from the rollback area.`)
            continue
          }
          if(oldIdentity && (oldIdentity.dev!==stat.dev||oldIdentity.ino!==stat.ino||oldIdentity.directory!==stat.isDirectory()))throw new ServerSoftwareError('SOFTWARE_RECOVERY_REQUIRED','The original core identity could not be verified.')
          if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new ServerSoftwareError('SOFTWARE_CORE_UNSAFE', `The saved ${name} core file cannot be safely restored.`)
          await rename(previous, join(directory, name)); restoredOld.push(name)
        }
        const old = data.old
        const at = new Date(this.now()).toISOString()
        this.db.transaction((tx) => {
          tx.update(localServers).set({ software: old.software, loader: old.loader, version: old.version, jarName: old.jarName,
            requiredJavaMajor: old.requiredJavaMajor, startScriptSha256: old.startScriptSha256, updatedAt: at }).where(eq(localServers.id, serverId)).run()
          tx.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-software-rolled-back', outcome: 'success', occurredAt: at,
            detail: JSON.stringify({ replacedEventId: latest.id, rollbackId: data.rollbackId }) }).run()
        })
        return { serverId, rolledBackTo: old.loader ?? old.software, version: old.version }
      } catch (error) {
        try {
          for (const name of restoredOld.reverse()) await rename(join(directory, name), join(rollback, name))
          for (const item of movedCurrent.reverse()) await rename(join(forward, item.storedName), join(directory, item.name))
          await rm(forward, { recursive: true, force: true })
        } catch {
          const at = new Date(this.now()).toISOString()
          this.db.insert(localServerEvents).values({ serverId, actorUserId, action: 'server-software-recovery-required', outcome: 'failure', occurredAt: at, detail: latest.detail }).run()
          throw new ServerSoftwareError('SOFTWARE_RECOVERY_REQUIRED', 'Rollback did not finish cleanly. The current and previous core files were retained for recovery.')
        }
        throw error
      }
    })
  }

  private async detect(row: ServerRow): Promise<DetectedSoftware | null> {
    const directoryStat = await lstat(row.directory).catch(() => null)
    if (!directoryStat?.isDirectory() || directoryStat.isSymbolicLink() || await realpath(row.directory).catch(() => '') !== resolve(row.directory)) return null
    const native = await detectNativeLoader(row.directory).catch(() => null)
    if (native) {
      const version = nativeLoaderMinecraftVersion(native.software, native.loaderVersion)
      if (version) return { software: native.software, version, loaderVersion: native.loaderVersion, launch: native.launch }
    }
    const rootFiles = await readdir(row.directory, { withFileTypes: true }).catch(() => [])
    const candidates = rootFiles.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jar')).map((entry) => entry.name)
    if (candidates.length > 128) return null
    const detected: DetectedSoftware[] = []
    for (const candidate of candidates) {
      const evidence = await jarEvidence(join(row.directory, candidate))
      const mainClass = evidence?.mainClass
      const software = mainClass?.startsWith('net.fabricmc.loader.') || mainClass === 'net.fabricmc.installer.ServerLauncher' ? 'fabric'
        : mainClass?.startsWith('io.papermc.paperclip.') || mainClass?.startsWith('com.destroystokyo.paperclip.') ? 'paper'
          : mainClass === 'net.minecraft.server.Main' || mainClass === 'net.minecraft.bundler.Main' ? 'vanilla' : null
      if (software && evidence) detected.push({ software,
        version: software === 'fabric' ? evidence.fabricVersion : evidence.version,
        loaderVersion: software === 'fabric' ? evidence.fabricLoader : null,
        launch: { kind: 'jar', jarName: candidate },
      })
    }
    if (detected.length === 1) return detected[0]!

    return null
  }

  private async verifyStage(stage: string, software: ServerSoftwareChangeRequest['software'], jarName: string | null) {
    const entries = await readdir(stage)
    const allowed = new Set(['server.jar', 'libraries', 'versions', ...(jarName ? [jarName] : [])])
    if (entries.some((name) => !allowed.has(name))) throw new ServerSoftwareError('SOFTWARE_STAGE_UNSAFE', 'The staged installation contains unexpected files and was not published.')
    if (software === 'forge' || software === 'neoforge') {
      try { await resolveNativeLaunch(stage, software, jarName) }
      catch { throw new ServerSoftwareError('SOFTWARE_STAGE_INVALID', 'The staged Forge or NeoForge launch files could not be verified.') }
    } else {
      const stat = await optionalLstat(join(stage, 'server.jar'))
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new ServerSoftwareError('SOFTWARE_STAGE_INVALID', 'The downloaded server JAR is missing or invalid.')
    }
  }

  private async safeManagedDirectory(row: ServerRow): Promise<string> {
    const root = await realpath(this.servers.managedRoot).catch(() => '')
    const directory = await realpath(row.directory).catch(() => '')
    const [rootStat, directoryStat] = await Promise.all([root ? lstat(root).catch(() => null) : null, directory ? lstat(directory).catch(() => null) : null])
    if (!root || !directory || directory !== resolve(row.directory) || !rootStat?.isDirectory() || !directoryStat?.isDirectory() || directoryStat.isSymbolicLink() || directoryStat.dev !== rootStat.dev || !isDirectChild(root, directory)) {
      throw new ServerSoftwareError('SOFTWARE_PATH_UNSAFE', 'The managed server folder changed or is outside the configured server root.')
    }
    return directory
  }

  private async requirePrivateDirectory(directory: string): Promise<string> {
    const path = join(directory, PRIVATE_DIRECTORY)
    await mkdir(path, { recursive: true, mode: 0o700 })
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path).catch(() => '') !== path) throw new ServerSoftwareError('SOFTWARE_PATH_UNSAFE', 'The private MMSManager folder is not safe for software rollback data.')
    return path
  }

  private async createNodeRollback(serverId:string,id:string){
    const root=join(this.servers.dataDirectory,'node-software-recovery',serverId)
    await mkdir(root,{mode:0o700,recursive:true})
    if(await realpath(root)!==root)throw new ServerSoftwareError('SOFTWARE_PATH_UNSAFE','Invalid private recovery directory.')
    if((await readdir(root)).length>=16)throw new ServerSoftwareError('SOFTWARE_RECOVERY_LIMIT','Review and archive prior recovery copies on this node before another upgrade.')
    const rollback=join(root,id)
    await mkdir(rollback,{mode:0o700})
    return rollback
  }

  private async createRollbackDirectory(directory: string, id: string): Promise<string> {
    const privateRoot = await this.requirePrivateDirectory(directory)
    const root = join(privateRoot, SOFTWARE_ROLLBACK_DIRECTORY)
    await mkdir(root, { recursive: true, mode: 0o700 })
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(root).catch(() => '') !== root) throw new ServerSoftwareError('SOFTWARE_PATH_UNSAFE', 'The server software rollback area is unsafe.')
    const rollback = join(root, id)
    await mkdir(rollback, { mode: 0o700 })
    return rollback
  }

  private latestSoftwareOperation(serverId: string) {
    return this.db.select().from(localServerEvents).where(and(eq(localServerEvents.serverId, serverId), or(
      eq(localServerEvents.action, 'server-software-replaced'), eq(localServerEvents.action, 'server-software-rolled-back'),
      eq(localServerEvents.action, 'server-software-recovery-required'),
    ))).orderBy(desc(localServerEvents.occurredAt), desc(localServerEvents.id)).limit(1).get() ?? null
  }

  private parseReplacementDetail(detail: string): { rollbackId: string; nextJarName: string | null; oldCoreManifest: CoreIdentity[]; old: { software: 'vanilla' | 'fabric' | 'paper' | 'unknown'; loader: 'forge' | 'neoforge' | null; version: string | null; jarName: string | null; requiredJavaMajor: number | null; startScriptSha256: string | null } } {
    let parsed: unknown
    try { parsed = JSON.parse(detail) } catch { throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved software change history could not be read safely.') }
    if (typeof parsed !== 'object' || parsed === null || !('rollbackId' in parsed) || typeof parsed.rollbackId !== 'string' || !/^[0-9a-f-]{36}$/i.test(parsed.rollbackId)
      || !('old' in parsed) || typeof parsed.old !== 'object' || parsed.old === null) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved software change history is incomplete.')
    const old = parsed.old as Record<string, unknown>
    if (!['vanilla', 'fabric', 'paper', 'unknown'].includes(String(old['software'])) || !(old['loader'] === null || old['loader'] === 'forge' || old['loader'] === 'neoforge')
      || !(old['version'] === null || typeof old['version'] === 'string') || !(old['jarName'] === null || typeof old['jarName'] === 'string')
      || !(old['requiredJavaMajor'] === null || typeof old['requiredJavaMajor'] === 'number') || !(old['startScriptSha256'] === null || typeof old['startScriptSha256'] === 'string')) {
      throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved previous software details are invalid.')
    }
    let nextJarName: string | null = null
    if ('next' in parsed && typeof parsed.next === 'object' && parsed.next !== null && 'jarName' in parsed.next) {
      const next = parsed.next as Record<string, unknown>
      if (!(next['jarName'] === null || typeof next['jarName'] === 'string')) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved replacement core details are invalid.')
      nextJarName = next['jarName'] as string | null
    }
    const oldCoreManifest: CoreIdentity[] = []
    if ('oldCoreManifest' in parsed) {
      if (!Array.isArray(parsed.oldCoreManifest)) throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved previous core inventory is invalid.')
      for (const value of parsed.oldCoreManifest) {
        if (typeof value !== 'object' || value === null || !('name' in value) || typeof value.name !== 'string'
          || value.name !== value.name.split(/[\\/]/).at(-1) || value.name === '.' || value.name === '..'
          || !('dev' in value) || typeof value.dev !== 'number' || !Number.isSafeInteger(value.dev) || value.dev < 0
          || !('ino' in value) || typeof value.ino !== 'number' || !Number.isSafeInteger(value.ino) || value.ino < 0
          || !('directory' in value) || typeof value.directory !== 'boolean') {
          throw new ServerSoftwareError('SOFTWARE_ROLLBACK_UNAVAILABLE', 'The saved previous core inventory is invalid.')
        }
        oldCoreManifest.push({ name: value.name, dev: value.dev, ino: value.ino, directory: value.directory })
      }
    }
    return { rollbackId: parsed.rollbackId, nextJarName, oldCoreManifest, old: old as { software: 'vanilla' | 'fabric' | 'paper' | 'unknown'; loader: 'forge' | 'neoforge' | null; version: string | null; jarName: string | null; requiredJavaMajor: number | null; startScriptSha256: string | null } }
  }

  private requireAdminManaged(row: ServerRow): void {
    if (row.removedAt) throw new ServerSoftwareError('SERVER_NOT_FOUND', 'The registered server was not found.')
    if (row.source !== 'created' || !row.managed) throw new ServerSoftwareError('SERVER_NOT_MANAGED', 'Server software can be replaced only on folders created and managed by MMSManager.')
  }

  private serverRow(serverId: string): ServerRow {
    const row = this.db.select().from(localServers).where(eq(localServers.id, serverId)).get()
    if (!row) throw new ServerSoftwareError('SERVER_NOT_FOUND', 'The registered server was not found.')
    return row
  }
}
