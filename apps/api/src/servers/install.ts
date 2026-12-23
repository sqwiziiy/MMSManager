import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, open, lstat, realpath, statfs } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { and, eq, desc, isNull } from 'drizzle-orm'
import { installPort, type PortPreflightResult } from '@mmsmanager/shared/file-link'
import type { AppDatabase } from '../db/client.js'
import { localServerEvents, localServerRuntime, localServers, serverInstallOperations } from '../db/schema.js'
import type { JavaRuntimeRegistry } from './java.js'
import type { ServerRegistry } from './registry.js'
import type { InstallOperation, InstallSoftware, ServerInstallRequest, ServerSoftwareChangeRequest } from '@mmsmanager/shared'
import { generatedStartScript } from './runtime.js'
import { detectNativeLoader, resolveNativeLaunch, type ServerLaunchConfiguration } from './native-loader.js'
import { loaderInstallerWorkName, publishLoaderInstallerOutput, runOfficialLoaderInstaller, type LoaderInstallRunner } from './loader-installer.js'

import { checkDomain, isRecord, MAX_ARTIFACT_BYTES, OfficialSoftwareCatalog, REDIRECT_LIMIT, ServerInstallError, type Artifact, type FetchLike } from './official-software-catalog.js'
export { ServerInstallError } from './official-software-catalog.js'

const MIN_FREE_BYTES = 64 * 1024 * 1024

// The generated server.properties binds exactly IPv4 loopback. Never dial an
// address, accept a host argument or leave a listener/reservation behind.
async function probeInstallPort(port: number): Promise<'available'|'in-use'|'unavailable'> {
  if (!installPort.safeParse(port).success) return 'unavailable'
  return new Promise(resolve => {
    const server = createServer(socket => socket.destroy())
    server.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'EADDRINUSE' ? 'in-use' : 'unavailable'))
    server.listen({host: '127.0.0.1', port, exclusive:true}, () => server.close(err => resolve(err ? 'unavailable' : 'available')))
  })
}

export async function isLoopbackPortAvailable(port: number): Promise<boolean> {
  return await probeInstallPort(port) === 'available'
}

export class ServerInstallService extends OfficialSoftwareCatalog {
  private readonly active = new Set<string>()
  private readonly creatingPorts = new Set<number>()
  private readonly abortControllers = new Map<string, AbortController>()
  private readonly runLoaderInstaller: LoaderInstallRunner

  constructor(
    private readonly db: AppDatabase,
    private readonly servers: ServerRegistry,
    private readonly javaRuntimes: JavaRuntimeRegistry,
    options: { fetch?: FetchLike; now?: () => number; env?: NodeJS.ProcessEnv; runLoaderInstaller?: LoaderInstallRunner } = {},
  ) {
    super(options)
    this.runLoaderInstaller = options.runLoaderInstaller ?? runOfficialLoaderInstaller
  }

  async prepare(): Promise<void> {
    const at = new Date(this.now()).toISOString()
    this.db.update(serverInstallOperations).set({
      status: 'failed', phase: 'interrupted', errorCode: 'API_RESTARTED',
      errorMessage: 'The API restarted before this installation completed. Its partial directory was preserved for review.', updatedAt: at,
    }).where(eq(serverInstallOperations.status, 'pending')).run()
    this.db.update(serverInstallOperations).set({
      status: 'failed', phase: 'interrupted', errorCode: 'API_RESTARTED',
      errorMessage: 'The API restarted before this installation completed. Its partial directory was preserved for review.', updatedAt: at,
    }).where(eq(serverInstallOperations.status, 'downloading')).run()
    this.db.update(serverInstallOperations).set({
      status: 'failed', phase: 'interrupted', errorCode: 'API_RESTARTED',
      errorMessage: 'The API restarted before this installation completed. Its partial directory was preserved for review.', updatedAt: at,
    }).where(eq(serverInstallOperations.status, 'validating')).run()
  }

  get(operationId: string): InstallOperation | null {
    const row = this.db.select().from(serverInstallOperations).where(eq(serverInstallOperations.id, operationId)).get()
    return row ? this.toPublic(row) : null
  }

  cancel(operationId: string): InstallOperation {
    const operation = this.get(operationId)
    if (!operation) throw new ServerInstallError('INSTALL_NOT_FOUND', 'The installation operation was not found.')
    if (!['pending', 'downloading', 'validating'].includes(operation.status)) {
      throw new ServerInstallError('INSTALL_NOT_RUNNING', 'This installation is no longer running.')
    }
    const controller = this.abortControllers.get(operationId)
    if (!controller) throw new ServerInstallError('INSTALL_NOT_RUNNING', 'The running installation cannot be cancelled from this API process.')
    controller.abort()
    return this.get(operationId)!
  }

  list(): InstallOperation[] {
    return this.db.select().from(serverInstallOperations).orderBy(desc(serverInstallOperations.createdAt)).limit(50).all().map((row) => this.toPublic(row))
  }

  async preflightPort(port: number): Promise<PortPreflightResult> {
    installPort.parse(port)
    if (this.creatingPorts.has(port)) return {port,available:false,reason:'registered'}
    return this.inspectPort(port)
  }

  private async inspectPort(port:number):Promise<PortPreflightResult> {
    const registered = await this.servers.inspectInstallPort(port)
    const reason = registered === 'clear' ? await probeInstallPort(port) : registered
    return {port, available: reason === 'available', reason}
  }

  async requireAvailablePort(port:number):Promise<void> {
    const {reason} = await this.inspectPort(port)
    if (reason === 'registered') throw new ServerInstallError('PORT_CONFLICT', 'Another game is registered on this port.')
    if (reason === 'in-use') throw new ServerInstallError('PORT_IN_USE', 'The selected game port is already in use.')
    if (reason === 'unavailable') throw new ServerInstallError('PORT_CHECK_UNAVAILABLE', 'The game port could not be verified.')
  }

  async create(input: ServerInstallRequest, actorUserId: string): Promise<InstallOperation> {
    if (this.active.size >= 2) throw new ServerInstallError('INSTALL_LIMIT', 'Two installations are already running. Wait for one to finish before retrying.')
    if (this.creatingPorts.has(input.port)) throw new ServerInstallError('PORT_CONFLICT', 'Another installation already uses this game port.')
    const id = randomUUID()
    const at = new Date(this.now()).toISOString()
    this.db.insert(serverInstallOperations).values({
      id, actorUserId, serverId: null, name: input.name, directoryName: input.directoryName,
      software: input.software === 'forge' || input.software === 'neoforge' ? 'vanilla' : input.software,
      loader: input.software === 'forge' || input.software === 'neoforge' ? input.software : null,
      version: input.version, requestJson: JSON.stringify(input),
      status: 'pending', progress: 1, phase: 'queued', artifactUrl: null, artifactSize: null,
      artifactSha1: null, artifactSha256: null, errorCode: null, errorMessage: null,
      partialDirectory: null, createdAt: at, updatedAt: at,
    }).run()
    this.creatingPorts.add(input.port)
    this.active.add(id)
    const controller = new AbortController()
    this.abortControllers.set(id, controller)
    void this.run(id, input, actorUserId, controller.signal).finally(() => {
      this.creatingPorts.delete(input.port)
      this.active.delete(id)
      this.abortControllers.delete(id)
    })
    return this.get(id)!
  }

  /** Installs and validates a new core in an empty private stage without registering a second server. */
  async stageSoftwareChange(input: ServerSoftwareChangeRequest, server: { id: string; name: string; directory: string; javaPath: string | null; javaMajor: number | null; minMemoryMb: number; maxMemoryMb: number; port: number | null }, stageDirectory: string, actorUserId: string, watch?:{signal:AbortSignal; started:(id:string)=>void}): Promise<{ operationId: string; software: InstallSoftware; version: string; requiredJavaMajor: number; launch: ServerLaunchConfiguration; jarName: string | null }> {
    if (this.active.size >= 2) throw new ServerInstallError('INSTALL_LIMIT', 'Two installations are already running. Wait for one to finish before retrying.')
    if (!server.javaPath) throw new ServerInstallError('JAVA_NOT_VERIFIED', 'Choose and verify a Java runtime for this server before changing its software.')
    const id = randomUUID()
    const at = new Date(this.now()).toISOString()
    const request: ServerInstallRequest = {
      name: server.name, directoryName: basename(server.directory), software: input.software, version: input.version,
      ...(input.loaderVersion ? { loaderVersion: input.loaderVersion } : {}),
      ...(input.installerVersion ? { installerVersion: input.installerVersion } : {}),
      ...(input.paperBuild ? { paperBuild: input.paperBuild } : {}),
      ...(input.experimentalAcknowledged ? { experimentalAcknowledged: true } : {}),
      javaPath: server.javaPath, minMemoryMb: server.minMemoryMb, maxMemoryMb: server.maxMemoryMb,
      port: server.port ?? 25565, eulaAccepted: true,
    }
    this.db.insert(serverInstallOperations).values({
      id, actorUserId, serverId: server.id, name: server.name, directoryName: basename(server.directory),
      software: input.software === 'forge' || input.software === 'neoforge' ? 'vanilla' : input.software,
      loader: input.software === 'forge' || input.software === 'neoforge' ? input.software : null,
      version: input.version, requestJson: JSON.stringify({ ...input, purpose: 'existing-server-software-change' }),
      status: 'pending', progress: 1, phase: 'preparing-private-stage', installerLog: '', artifactUrl: null, artifactSize: null,
      artifactSha1: null, artifactSha256: null, artifactChecksumType: null, errorCode: null, errorMessage: null,
      partialDirectory: stageDirectory, createdAt: at, updatedAt: at,
    }).run()
    this.active.add(id)
    try {
      watch?.started(id); watch?.signal.throwIfAborted()
      const runtime = this.javaRuntimes.list().find((candidate) => candidate.path === server.javaPath)
      if (!runtime) throw new ServerInstallError('JAVA_NOT_VERIFIED', 'Scan or probe this Java runtime before changing server software.')
      const artifact = await this.resolveArtifact(request,watch?.signal)
      if (runtime.major < artifact.javaMajor) throw new ServerInstallError('JAVA_VERSION_UNSUPPORTED', `Minecraft ${input.version} requires Java ${artifact.javaMajor} or newer; this server is configured for Java ${runtime.major}.`)
      const javaStat = await lstat(runtime.path)
      if (!javaStat.isFile() && !javaStat.isSymbolicLink()) throw new ServerInstallError('JAVA_NOT_EXECUTABLE', 'The configured Java runtime is no longer a regular executable.')
      await access(runtime.path, constants.X_OK)

      let launch: ServerLaunchConfiguration = { kind: 'jar', jarName: 'server.jar' }
      let jarName: string | null = 'server.jar'
      if (artifact.loaderInstaller) {
        if (input.software !== 'forge' && input.software !== 'neoforge') throw new ServerInstallError('INSTALL_STRUCTURE_INVALID', 'The loader installer selection is invalid.')
        const loaderWorkDirectory = join(stageDirectory, loaderInstallerWorkName(id))
        await mkdir(loaderWorkDirectory, { mode: 0o700 })
        await this.update(id, { status: 'downloading', progress: 10, phase: 'downloading', artifactUrl: artifact.url, artifactSize: artifact.expectedSize })
        const artifactPath = join(loaderWorkDirectory, 'loader-installer.jar.part')
        const download = await this.downloadArtifact(id, artifact, artifactPath, watch?.signal)
        const installerPath = join(loaderWorkDirectory, 'loader-installer.jar')
        await (await import('node:fs/promises')).rename(artifactPath, installerPath)
        await this.update(id, { status: 'validating', progress: 88, phase: 'running-official-installer', artifactSha1: download.sha1, artifactSha256: download.sha256, artifactChecksumType: artifact.checksumType })
        try {
          await this.runLoaderInstaller({ javaPath: runtime.path, installerPath, workDirectory: loaderWorkDirectory, signal: watch?.signal ?? new AbortController().signal, onOutput: (text) => this.appendInstallerLog(id, text) })
        } catch (error) {
          if (error instanceof Error && 'code' in error && typeof error.code === 'string') throw new ServerInstallError(error.code, error.message)
          throw error
        }
        await (await import('node:fs/promises')).unlink(installerPath)
        const detected = await detectNativeLoader(loaderWorkDirectory, input.software)
        if (!detected) throw new ServerInstallError('INSTALL_STRUCTURE_INVALID', 'The official loader installer did not produce a verified native launch configuration.')
        launch = detected.launch
        await publishLoaderInstallerOutput(loaderWorkDirectory, stageDirectory)
        jarName = launch.kind === 'jar' ? launch.jarName : null
        const publishedLaunch = await resolveNativeLaunch(stageDirectory, input.software, jarName)
        if (JSON.stringify(publishedLaunch) !== JSON.stringify(launch)) throw new ServerInstallError('INSTALL_STRUCTURE_INVALID', 'The staged loader launch configuration failed final verification.')
      } else {
        await this.update(id, { status: 'downloading', progress: 10, phase: 'downloading', artifactUrl: artifact.url, artifactSize: artifact.expectedSize })
        const artifactPath = join(stageDirectory, 'server.jar.part')
        const download = await this.downloadArtifact(id, artifact, artifactPath, watch?.signal)
        const { rename } = await import('node:fs/promises')
        await rename(artifactPath, join(stageDirectory, 'server.jar'))
        await this.update(id, { status: 'validating', progress: 94, phase: 'checking-server-jar', artifactSha1: download.sha1, artifactSha256: download.sha256, artifactChecksumType: artifact.checksumType })
      }
      const completedAt = new Date(this.now()).toISOString()
      this.db.update(serverInstallOperations).set({ status: 'completed', progress: 100, phase: 'core-staged', partialDirectory: null, updatedAt: completedAt }).where(eq(serverInstallOperations.id, id)).run()
      return { operationId: id, software: input.software, version: input.version, requiredJavaMajor: artifact.javaMajor, launch, jarName }
    } catch (error) {
      const failure = error instanceof ServerInstallError ? error : new ServerInstallError('INSTALL_FAILED', error instanceof Error ? error.message.slice(0, 500) : 'The software installation failed.')
      this.db.update(serverInstallOperations).set({ status: 'failed', phase: 'failed', errorCode: failure.code, errorMessage: failure.message, updatedAt: new Date(this.now()).toISOString() }).where(eq(serverInstallOperations.id, id)).run()
      throw failure
    } finally {
      this.active.delete(id)
    }
  }

  private async run(id: string, input: ServerInstallRequest, actorUserId: string, signal: AbortSignal): Promise<void> {
    let partialDirectory: string | null = null
    try {
      await this.update(id, { status: 'pending', progress: 4, phase: 'validating-selection' })
      const runtime = this.javaRuntimes.list().find((candidate) => candidate.path === input.javaPath)
      if (!runtime) throw new ServerInstallError('JAVA_NOT_VERIFIED', 'Scan or probe this Java runtime before selecting it.')
      const artifact = await this.resolveArtifact(input, signal)
      if (runtime.major !== artifact.javaMajor && runtime.major < artifact.javaMajor) {
        throw new ServerInstallError('JAVA_VERSION_UNSUPPORTED', `Minecraft ${input.version} requires Java ${artifact.javaMajor} or newer; the selected runtime is Java ${runtime.major}.`)
      }
      const javaStat = await lstat(runtime.path)
      if (!javaStat.isFile() && !javaStat.isSymbolicLink()) throw new ServerInstallError('JAVA_NOT_EXECUTABLE', 'The selected Java runtime is no longer a regular executable.')
      await access(runtime.path, constants.X_OK)
      await this.requireAvailablePort(input.port)
      const root = await realpath(this.servers.managedRoot)
      const finalDirectory = resolve(root, input.directoryName)
      if (dirname(finalDirectory) !== root) throw new ServerInstallError('DIRECTORY_REJECTED', 'Choose a single directory name inside the configured managed root.')
      try {
        await lstat(finalDirectory)
        throw new ServerInstallError('DIRECTORY_EXISTS', 'That directory already exists. Choose a new dedicated server folder; existing files are never overwritten.')
      } catch (error) {
        if (error instanceof ServerInstallError) throw error
        if (!isNodeFsError(error) || error.code !== 'ENOENT') throw error
      }
      const available = await statfs(root)
      const availableBytes = Number(available.bavail) * Number(available.bsize)
      const requiredReserve = artifact.loaderInstaller ? 2 * 1024 * 1024 * 1024 : MIN_FREE_BYTES
      if (availableBytes < (artifact.expectedSize ?? MAX_ARTIFACT_BYTES) + requiredReserve) {
        throw new ServerInstallError('DISK_SPACE_LOW', 'There is not enough available space under the managed server root for this installation.')
      }
      await mkdir(finalDirectory, { mode: 0o700 })
      partialDirectory = finalDirectory
      const directoryStat = await lstat(finalDirectory)
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || await realpath(finalDirectory) !== finalDirectory) {
        throw new ServerInstallError('DIRECTORY_REJECTED', 'The new server directory did not remain a safe direct child of the managed root.')
      }
      const loaderWorkDirectory = artifact.loaderInstaller ? join(finalDirectory, loaderInstallerWorkName(id)) : null
      if (loaderWorkDirectory) await mkdir(loaderWorkDirectory, { mode: 0o700 })
      await this.update(id, {
        status: 'downloading', progress: 10, phase: 'downloading', artifactUrl: artifact.url,
        artifactSize: artifact.expectedSize,
      })
      const artifactPath = loaderWorkDirectory ? join(loaderWorkDirectory, 'loader-installer.jar.part') : join(finalDirectory, 'server.jar.part')
      const download = await this.downloadArtifact(id, artifact, artifactPath, signal)
      if (signal.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled. Created files were preserved for review.')
      await this.update(id, { status: 'validating', progress: 86, phase: 'validating-artifact', artifactSha1: download.sha1, artifactSha256: download.sha256 })
      let launch: ServerLaunchConfiguration
      let jarName: string | null
      if (loaderWorkDirectory) {
        const { rename, unlink } = await import('node:fs/promises')
        const installerPath = join(loaderWorkDirectory, 'loader-installer.jar')
        await rename(artifactPath, installerPath)
        await this.update(id, { status: 'validating', progress: 88, phase: 'running-official-installer' })
        try {
          await this.runLoaderInstaller({
            javaPath: runtime.path, installerPath, workDirectory: loaderWorkDirectory, signal,
            onOutput: (text) => this.appendInstallerLog(id, text),
          })
        } catch (error) {
          if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
            throw new ServerInstallError(error.code, error.message)
          }
          throw error
        }
        if (signal.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled. Partial installer output remains for review.')
        await unlink(installerPath)
        await this.update(id, { status: 'validating', progress: 93, phase: 'checking-loader-layout' })
        try {
          const detected = await detectNativeLoader(loaderWorkDirectory, input.software)
          if (detected) launch = detected.launch
          else {
            const { readdir, lstat } = await import('node:fs/promises')
            const candidates = (await readdir(loaderWorkDirectory, { withFileTypes: true }))
              .filter((entry) => entry.isFile() && /^(?:server|minecraft_server|forge|neoforge)[A-Za-z0-9._ -]*\.jar$/i.test(entry.name))
              .map((entry) => entry.name)
            const safeCandidates: string[] = []
            for (const candidate of candidates) {
              const stat = await lstat(join(loaderWorkDirectory, candidate))
              if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) safeCandidates.push(candidate)
            }
            if (safeCandidates.length !== 1) throw new ServerInstallError('INSTALL_STRUCTURE_INVALID', 'The official loader installer did not produce one unambiguous server JAR or native launch argument file.')
            launch = { kind: 'jar', jarName: safeCandidates[0]! }
          }
        } catch (error) {
          if (error instanceof ServerInstallError) throw error
          throw new ServerInstallError('INSTALL_STRUCTURE_INVALID', 'The official loader installer output could not be verified safely.')
        }
        await publishLoaderInstallerOutput(loaderWorkDirectory, finalDirectory)
        jarName = launch.kind === 'jar' ? launch.jarName : null
        try {
          if (input.software !== 'forge' && input.software !== 'neoforge') throw new Error('This install is not a native loader.')
          const publishedLaunch = await resolveNativeLaunch(finalDirectory, input.software, jarName)
          if (JSON.stringify(publishedLaunch) !== JSON.stringify(launch)) throw new Error('Published loader launch configuration did not match the verified installer output.')
        } catch {
          throw new ServerInstallError('INSTALL_STRUCTURE_INVALID', 'The published loader output failed its final launch-structure verification.')
        }
      } else {
        const { rename } = await import('node:fs/promises')
        await rename(artifactPath, join(finalDirectory, 'server.jar'))
        launch = { kind: 'jar', jarName: 'server.jar' }
        jarName = 'server.jar'
      }
      const properties = [
        '# Generated by MMSManager. Edit through the local server properties screen.',
        `server-port=${input.port}`,
        'server-ip=127.0.0.1',
        'motd=A local Minecraft server',
        'max-players=20',
        'online-mode=true',
        'pvp=true',
        'difficulty=normal',
        'gamemode=survival',
        'white-list=false',
        'spawn-protection=16',
        'view-distance=10',
        'simulation-distance=10',
        '',
      ].join('\n')
      await this.writeExclusive(join(finalDirectory, 'server.properties'), properties, 0o600)
      await this.writeExclusive(join(finalDirectory, 'eula.txt'), `# Human acceptance recorded by MMSManager\neula=${input.eulaAccepted ? 'true' : 'false'}\n`, 0o600)
      const startScript = generatedStartScript(runtime.path, {
        minMemoryMb: input.minMemoryMb, maxMemoryMb: input.maxMemoryMb,
        jvmOptions: { collector: 'default', maxGCPauseMs: null, parallelGcThreads: null, alwaysPreTouch: false, disableExplicitGc: false },
      }, jarName ?? 'server.jar', launch)
      await this.writeExclusive(join(finalDirectory, 'start.sh'), startScript, 0o700)

      const serverId = randomUUID()
      const at = new Date(this.now()).toISOString()
      // A settings edit, import or an unrelated listener can appear during the download.
      // Recheck, then serialize the final registry comparison+insert in one SQLite transaction.
      const configured = await this.servers.inspectInstallPort(input.port)
      if (configured === 'registered') throw new ServerInstallError('PORT_CONFLICT_PARTIAL_PRESERVED', 'Another server is configured to use this game port. The incomplete installation directory was preserved.')
      if (configured === 'unavailable') throw new ServerInstallError('PORT_CHECK_UNAVAILABLE_PARTIAL_PRESERVED', 'The existing game port configuration could not be verified. The incomplete installation directory was preserved.')
      const bind = await probeInstallPort(input.port)
      if (bind !== 'available') throw new ServerInstallError(bind === 'in-use' ? 'PORT_IN_USE_PARTIAL_PRESERVED' : 'PORT_CHECK_UNAVAILABLE_PARTIAL_PRESERVED', 'The game port is not available. The incomplete installation directory was preserved.')
      this.db.transaction((tx) => {
        if (tx.select({id:localServers.id}).from(localServers).where(and(isNull(localServers.removedAt),eq(localServers.port,input.port))).get())
          throw new ServerInstallError('PORT_CONFLICT_PARTIAL_PRESERVED', 'Another server is configured to use this game port. The incomplete installation directory was preserved.')
        tx.insert(localServers).values({
          id: serverId, name: input.name, directory: finalDirectory, source: 'created',
          software: input.software === 'forge' || input.software === 'neoforge' ? 'unknown' : input.software,
          loader: input.software === 'forge' || input.software === 'neoforge' ? input.software : null,
          version: input.version, jarName, javaPath: runtime.path,
          javaMajor: runtime.major, javaSelectionMode: 'auto', requiredJavaMajor: artifact.javaMajor,
          minMemoryMb: input.minMemoryMb, maxMemoryMb: input.maxMemoryMb,
          jvmOptionsJson: '{"collector":"default","maxGCPauseMs":null,"parallelGcThreads":null,"alwaysPreTouch":false,"disableExplicitGc":false}',
          startScriptSha256: createHash('sha256').update(startScript).digest('hex'),
          port: input.port, eula: input.eulaAccepted ? 'accepted' : 'not-accepted', managed: true,
          worldFolders: '[]', createdBy: actorUserId, createdAt: at, updatedAt: at,
        }).run()
        tx.insert(localServerRuntime).values({serverId,status:'stopped',updatedAt:at}).run()
        tx.insert(localServerEvents).values({
          serverId, actorUserId, action: 'server-installed', outcome: 'success', occurredAt: at,
          detail: JSON.stringify({ operationId: id, provider: artifact.provider, version: input.version, loaderVersion: input.loaderVersion ?? null, artifactUrl: artifact.url, size: download.size, checksumType: artifact.checksumType, providerChecksum: artifact.checksum, sha1: download.sha1, sha256: download.sha256, eulaAccepted: input.eulaAccepted }),
        }).run()
        tx.update(serverInstallOperations).set({
          serverId, status: 'completed', progress: 100, phase: 'complete', artifactSize: download.size,
          artifactSha1: download.sha1, artifactSha256: download.sha256,
          artifactChecksumType: artifact.checksumType, partialDirectory: null, updatedAt: at,
        }).where(eq(serverInstallOperations.id, id)).run()
      })
    } catch (error) {
      const failure = signal.aborted
        ? new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled. Any files already created were preserved for review.')
        : error instanceof ServerInstallError
        ? error
        : new ServerInstallError('INSTALL_FAILED', (() => {
          const cause = error instanceof Error
            ? [...error.message].map((character) => { const code = character.charCodeAt(0); return code < 32 || code === 127 ? ' ' : character }).join('').trim().slice(0, 500)
            : ''
          return `The installation failed. Any panel-created partial directory was preserved for inspection.${cause ? ` Cause: ${cause}` : ''}`
        })())
      const at = new Date(this.now()).toISOString()
      this.db.update(serverInstallOperations).set({
        status: 'failed', phase: 'failed', errorCode: failure.code, errorMessage: failure.message,
        partialDirectory, updatedAt: at,
      }).where(eq(serverInstallOperations.id, id)).run()
      this.db.insert(localServerEvents).values({
        serverId: null, actorUserId, action: failure.code === 'INSTALL_CANCELLED' ? 'server-install-cancelled' : 'server-install-failed',
        outcome: failure.code === 'INSTALL_CANCELLED' ? 'success' : 'failure', occurredAt: at,
        detail: JSON.stringify({ operationId: id, software: input.software, version: input.version, code: failure.code, partialDirectory }),
      }).run()
    }
  }

  private async downloadArtifact(id: string, artifact: Artifact, path: string, signal?: AbortSignal): Promise<{ size: number; sha1: string; sha256: string }> {
    const hosts = artifact.provider === 'Mojang' ? ['piston-data.mojang.com', 'launcher.mojang.com']
      : artifact.provider === 'Fabric Meta' ? ['meta.fabricmc.net']
      : artifact.provider === 'PaperMC Downloads Service v3' ? ['fill-data.papermc.io', 'fill.papermc.io']
      : artifact.provider === 'MinecraftForge Maven' ? ['maven.minecraftforge.net'] : ['maven.neoforged.net']
    let current = artifact.url
    let response: Response | null = null
    for (let redirects = 0; redirects <= REDIRECT_LIMIT; redirects += 1) {
      checkDomain(current, hosts)
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000)
      response = await this.fetchImpl(current, { headers: { Accept: 'application/java-archive, application/octet-stream', ...(artifact.provider === 'PaperMC Downloads Service v3' ? { 'User-Agent': this.paperUserAgent() } : {}) }, signal: requestSignal, redirect: 'manual' })
      if (signal?.aborted) throw new ServerInstallError('INSTALL_CANCELLED', 'The installation was cancelled.')
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || redirects === REDIRECT_LIMIT) throw new ServerInstallError('DOWNLOAD_REDIRECT_REJECTED', 'The artifact download returned too many redirects.')
        current = new URL(location, current).toString()
        continue
      }
      break
    }
    if (!response?.ok) throw new ServerInstallError('DOWNLOAD_FAILED', `The official artifact download returned HTTP ${response?.status ?? 'no response'}.`)
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!['application/java-archive', 'application/octet-stream', 'application/zip', 'application/x-java-archive'].includes(contentType)) {
      throw new ServerInstallError('ARTIFACT_TYPE_REJECTED', 'The provider response was not a Java archive download.')
    }
    const lengthHeader = response.headers.get('content-length')
    const length = lengthHeader && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null
    if (length !== null && (length > MAX_ARTIFACT_BYTES || artifact.expectedSize !== null && length !== artifact.expectedSize)) {
      throw new ServerInstallError('ARTIFACT_SIZE_MISMATCH', 'The artifact size did not match official metadata or exceeded the 256 MiB limit.')
    }
    if (!response.body) throw new ServerInstallError('DOWNLOAD_EMPTY', 'The provider returned an empty artifact.')
    const handle = await open(path, 'wx', 0o600)
    const sha1 = createHash('sha1')
    const sha256 = createHash('sha256')
    const firstBytes: number[] = []
    let size = 0
    try {
      const reader = response.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          size += value.byteLength
          if (size > MAX_ARTIFACT_BYTES || artifact.expectedSize !== null && size > artifact.expectedSize) {
            await reader.cancel()
            throw new ServerInstallError('ARTIFACT_SIZE_MISMATCH', 'The artifact exceeded its official size or the 256 MiB limit.')
          }
          if (firstBytes.length < 4) firstBytes.push(...value.subarray(0, 4 - firstBytes.length))
          sha1.update(value)
          sha256.update(value)
          let offset = 0
          while (offset < value.byteLength) {
            const written = await handle.write(value, offset, value.byteLength - offset, size - value.byteLength + offset)
            offset += written.bytesWritten
          }
          const progress = length ? Math.min(82, 10 + Math.floor(size / length * 72)) : Math.min(80, 10 + Math.floor(size / (64 * 1024 * 1024) * 16))
          await this.update(id, { status: 'downloading', progress, phase: 'downloading' })
        }
      } finally {
        if (signal?.aborted) await reader.cancel().catch(() => undefined)
      }
      if (size === 0 || firstBytes.join(',') !== '80,75,3,4') throw new ServerInstallError('ARTIFACT_TYPE_REJECTED', 'The downloaded file does not have a valid Java archive header.')
      if (length !== null && length !== size || artifact.expectedSize !== null && artifact.expectedSize !== size) throw new ServerInstallError('ARTIFACT_SIZE_MISMATCH', 'The completed artifact length did not match provider metadata.')
      await handle.sync()
      const digest1 = sha1.digest('hex')
      const digest256 = sha256.digest('hex')
      if (artifact.checksumType === 'sha1' && digest1 !== artifact.checksum || artifact.checksumType === 'sha256' && digest256 !== artifact.checksum) {
        throw new ServerInstallError('CHECKSUM_MISMATCH', 'The downloaded artifact checksum did not match the official provider metadata.')
      }
      return { size, sha1: digest1, sha256: digest256 }
    } finally {
      await handle.close()
    }
  }

  private async writeExclusive(path: string, contents: string, mode: number): Promise<void> {
    const handle = await open(path, 'wx', mode)
    try { await handle.writeFile(contents); await handle.sync() } finally { await handle.close() }
  }

  private appendInstallerLog(id: string, output: string): void {
    const row = this.db.select({ installerLog: serverInstallOperations.installerLog })
      .from(serverInstallOperations).where(eq(serverInstallOperations.id, id)).get()
    if (!row) return
    this.db.update(serverInstallOperations).set({
      installerLog: `${row.installerLog}${output}`.slice(-24_000),
      updatedAt: new Date(this.now()).toISOString(),
    }).where(eq(serverInstallOperations.id, id)).run()
  }

  private async update(id: string, fields: Partial<typeof serverInstallOperations.$inferInsert>): Promise<void> {
    this.db.update(serverInstallOperations).set({ ...fields, updatedAt: new Date(this.now()).toISOString() }).where(eq(serverInstallOperations.id, id)).run()
  }

  private toPublic(row: typeof serverInstallOperations.$inferSelect): InstallOperation {
    let loaderVersion: string | null = null
    try {
      const request = JSON.parse(row.requestJson) as unknown
      if (isRecord(request) && typeof request['loaderVersion'] === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}$/.test(request['loaderVersion'])) {
        loaderVersion = request['loaderVersion']
      }
    } catch { /* A historical or damaged request record has no public loader version. */ }
    return {
      id: row.id, name: row.name, directoryName: row.directoryName, software: row.loader ?? row.software, version: row.version, loaderVersion,
      status: row.status, progress: row.progress, phase: row.phase, installerLog: row.installerLog, serverId: row.serverId,
      artifactUrl: row.artifactUrl, artifactSize: row.artifactSize, artifactSha256: row.artifactSha256,
      checksumType: row.artifactChecksumType,
      error: row.errorCode && row.errorMessage ? { code: row.errorCode, message: row.errorMessage } : null,
      partialDirectory: row.partialDirectory, createdAt: row.createdAt, updatedAt: row.updatedAt,
    }
  }
}

function isNodeFsError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}
