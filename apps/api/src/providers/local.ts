import type { AppDatabase } from '../db/client.js'
import type { ServerRegistry } from '../servers/registry.js'
import { ServerInventoryError } from '../servers/registry.js'
import type { JavaRuntimeRegistry } from '../servers/java.js'
import { ServerInstallService } from '../servers/install.js'
import { ServerProcessManager } from '../servers/processes.js'
import { ServerRuntimeSettingsService } from '../servers/runtime.js'
import { ServerStatusService } from '../servers/status.js'
import { ServerPropertiesManager } from '../servers/properties.js'
import { ServerFileService } from '../servers/files.js'
import { ServerModsService } from '../servers/mods.js'
import { ServerBackupService } from '../servers/backups.js'
import { ServerWorldOperations } from '../servers/world-operations.js'
import { ServerWorldTrash } from '../servers/world-trash.js'
import { ServerWorldService } from '../servers/worlds.js'
import { ServerSoftwareService } from '../servers/software.js'
import { ServerRemovalService } from '../servers/removals.js'
import { ServerZipImportService } from '../servers/zip-import.js'
import { ServerAutomationService } from '../servers/automation.js'
import type { ServerProvider } from './provider.js'
import { assertLocalBindings, LOCAL_PROVIDER_ID } from './bindings.js'

interface LocalOptions {
  db: AppDatabase
  servers: ServerRegistry
  javaRuntimes: JavaRuntimeRegistry
  processes?: ServerProcessManager
  installFetch?: typeof fetch
  now?: () => number
  timeZone: string
  nodeScope?: <T>(run:()=>Promise<T>)=>Promise<T>
}

/** One composition root for the local transport. Workers and request handlers share the very
 * same process ownership, filesystem locks, safety backups, journals and audit services.
 */
export async function createLocalProvider({ db, servers, javaRuntimes, processes: existingProcesses, installFetch, now, timeZone, nodeScope }: LocalOptions, pollMs: number) {
  assertLocalBindings(db)
  const installs = new ServerInstallService(db, servers, javaRuntimes, installFetch ? { fetch: installFetch } : {})
  await installs.prepare()
  const processes = existingProcesses ?? new ServerProcessManager(db, servers, now, {}, javaRuntimes)
  if (nodeScope) processes.requirePositiveStoppedEvidence()
  await processes.prepare()
  const status = new ServerStatusService(db, now, undefined, servers)
  status.configurePollInterval(pollMs)
  const prepareNodeData = nodeScope ?? (<T>(fn:()=>Promise<T>)=>fn())
  const backups = new ServerBackupService(db, servers, processes, now)
  await prepareNodeData(()=>backups.prepare())
  const worldOperations = new ServerWorldOperations(db, servers, processes, backups, now)
  await worldOperations.prepare()
  const worldTrash = new ServerWorldTrash(db, servers, processes, backups, now)
  await prepareNodeData(()=>worldTrash.prepare())
  const removals = new ServerRemovalService(db, servers, processes, now,backups)
  await removals.prepare()
  const zipImports = new ServerZipImportService(db, servers, javaRuntimes, now)
  await zipImports.prepare()
  const automation = new ServerAutomationService(db, backups, timeZone, now, processes, nodeScope)
  await automation.prepare()

  const lifecycleAction = (action: 'start' | 'stop' | 'restart') => async (id: string, actor: string) => {
    const result = await processes[action](id, actor)
    status.invalidate(id)
    return result
  }
  const properties = new ServerPropertiesManager(db, servers, processes, now)
  const worlds = new ServerWorldService(db, servers, backups)
  const provider: ServerProvider = {
    id: LOCAL_PROVIDER_ID,
    operations: {
      runtime: processes,
      lifecycle: { start: lifecycleAction('start'), stop: lifecycleAction('stop'), restart: lifecycleAction('restart'), confirmStopped: processes.confirmStopped.bind(processes) },
      consoleRead: processes, consoleWrite: processes, status, players: processes, playerActions: processes,
      runtimeSettings: new ServerRuntimeSettingsService(db, servers, processes, javaRuntimes, now),
      files: new ServerFileService(db, servers, processes, now),
      mods: new ServerModsService(db, servers, processes, now),
      properties,
      worlds,
      worldRename: worldOperations, worldTrash,
      backups: {
        list: backups.list.bind(backups), create: backups.create.bind(backups), preview: backups.preview.bind(backups),
        deleteBackup: backups.deleteBackup.bind(backups), getPolicy: backups.getPolicy.bind(backups),
        policyPreview: backups.policyPreview.bind(backups), updatePolicy: backups.updatePolicy.bind(backups), restore: backups.restore.bind(backups),
        async openDownload(id, backupId) {
          const download = await backups.openDownload(id, backupId)
          try {
            const stream = download.handle.createReadStream({ start: 0, autoClose: true })
            stream.once('close', download.release)
            return { sizeBytes: download.sizeBytes, stream }
          } catch (error) {
            try { await download.handle.close() } finally { download.release() }
            throw error
          }
        },
      },
      automation, software: new ServerSoftwareService(db, servers, processes, backups, installs, now), registrations: removals,
      nativeLoader: {
        async inspect(id) {
          const result = await servers.inspectManagedNativeLoader(id)
          const version = await installs.minecraftVersionForLoader(result.detection.software, result.detection.loaderVersion)
          if (!version) throw new ServerInventoryError('version-unavailable', 'The detected loader build could not be matched to an official Minecraft release.')
          const { launch, software, loaderVersion } = result.detection
          return {
            serverId: result.serverId, name: result.name, currentSoftware: result.currentSoftware,
            software, version, loaderVersion, launchStrategy: launch.kind,
            jarName: launch.kind === 'jar' ? launch.jarName : null,
            argsFile: launch.kind === 'argfile' ? launch.argsFile : null,
          }
        },
        async correct(id, input, actor) {
          const detected = await servers.inspectManagedNativeLoader(id)
          const version = await installs.minecraftVersionForLoader(detected.detection.software, detected.detection.loaderVersion)
          if (!version || input.software !== detected.detection.software || input.loaderVersion !== detected.detection.loaderVersion || input.version !== version) {
            throw new ServerInventoryError('loader-changed', 'The confirmed loader details do not match the current files. Check them again before retrying.')
          }
          await servers.correctManagedNativeLoader({ serverId: id, actorUserId: actor, software: detected.detection.software, version, loaderVersion: detected.detection.loaderVersion, launch: detected.detection.launch })
          return { serverId: id, software: detected.detection.software, version }
        },
      },
    },
  }
  return {
    provider,
    // These are panel-local provisioning/settings or batch jobs, not per-server dispatch ports.
    inventory: servers, installs, zipImports, removals: { list: removals.list.bind(removals), listUnregistered: removals.listUnregistered.bind(removals), retry: removals.retry.bind(removals) },
    backups: { inventory: backups.inventory.bind(backups), settingsOverview: backups.settingsOverview.bind(backups), updateSettings: backups.updateSettings.bind(backups) },
    nodeData: {
      requireClearForRemoval:removals.requireClearForRemoval.bind(removals),
      withRemoval:processes.withServerRemoval.bind(processes),
      safety:backups.createWorldSafetyLocked.bind(backups),
      verifyRecovery:backups.verifyRecoveryArchiveLocked.bind(backups),
      manifest:backups.verifiedServerRemovalManifest.bind(backups),
      scheduledLifecycle:processes.scheduledLifecycle.bind(processes),
      guard: processes.setDataRecoveryGuard.bind(processes),
      openArchive: backups.openDownload.bind(backups),
      async switchWorld(id:string,actor:string,destination:string,expectedSha:string,intent:(old:string,next:string,safety:string)=>void){
        return processes.withStoppedServerOperation(id,async()=>{
          const inventory=await worlds.get(id)
          const target=inventory.entries.find(w=>w.path===destination)
          if(inventory.status!=='available'||!inventory.levelName||inventory.levelName===destination ||
             !target||target.state!=='available'||target.dimension!=='custom'||/_(?:nether|the_end)$/i.test(destination))
            throw Object.assign(new Error('Select an existing, separate world.'),{code:'WORLD_GROUP_UNSAFE'})
          if((await properties.get(id)).sha256!==expectedSha)throw Object.assign(new Error('Properties changed.'),{code:'PROPERTY_SAVE_CONFLICT'})
          const safetyBackupId=await backups.createWorldSafetyLocked(id,actor)
          await worldTrash.verifySwitchTargetLocked(id,destination,safetyBackupId)
          await properties.switchLevelLocked(id,actor,destination,expectedSha,(old,next)=>intent(old,next,safetyBackupId))
          return {safetyBackupId}
        })
      },
    },
    activeProfile:processes.launchProfile.bind(processes),
    processSession: processes.ownedSession.bind(processes),
    ownedTelemetry: (id: string) => processes.get(id, true),
    listStatuses: processes.listPublicStatuses.bind(processes), playerSummary: status.getPlayerSummary.bind(status),
    setPollMs: status.configurePollInterval.bind(status),
    start() { automation.start(); servers.startPortMonitor() },
    async stop() { servers.stopPortMonitor(); await automation.stop(); await processes.shutdown() },
  }
}
