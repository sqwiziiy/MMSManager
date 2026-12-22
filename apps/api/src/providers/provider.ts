import { providerCapabilitySchema, serverProviderIdSchema, type ProviderCapability } from '@mmsmanager/shared'
import type { NativeLoaderCorrectionRequest, NativeLoaderCorrectionPreview } from '@mmsmanager/shared'
import type { Readable } from 'node:stream'
import type { ServerProcessManager } from '../servers/processes.js'
import type { ServerRuntimeSettingsService } from '../servers/runtime.js'
import type { ServerStatusService } from '../servers/status.js'
import type { ServerFileService } from '../servers/files.js'
import type { ServerModsService } from '../servers/mods.js'
import type { ServerWorldService } from '../servers/worlds.js'
import type { ServerWorldOperations } from '../servers/world-operations.js'
import type { ServerWorldTrash } from '../servers/world-trash.js'
import type { ServerBackupService } from '../servers/backups.js'
import type { ServerAutomationService } from '../servers/automation.js'
import type { ServerSoftwareService } from '../servers/software.js'
import type { ServerRemovalService } from '../servers/removals.js'
import type { ServerPropertiesManager } from '../servers/properties.js'

/** Structural ports reuse the established operation signatures, never concrete instances, DBs or paths.
 * A transport may provide independent groups (e.g. consoleWrite but not lifecycle).
 * Every method takes the server ID first. Its remaining arguments never select a transport.
 */
interface PortSignatures {
  nodeOverview: { get(id: string): import('@mmsmanager/shared/agent').AgentNode }
  runtime: Pick<ServerProcessManager, 'get'>
  lifecycle: Pick<ServerProcessManager, 'start' | 'stop' | 'restart' | 'confirmStopped'>
  consoleRead: Pick<ServerProcessManager, 'console' | 'consoleSessions'>
  consoleWrite: Pick<ServerProcessManager, 'sendCommand'>
  status: Pick<ServerStatusService, 'get'>
  players: Pick<ServerProcessManager, 'players'>
  playerActions: Pick<ServerProcessManager, 'playerAction'>
  runtimeSettings: Pick<ServerRuntimeSettingsService, 'get' | 'update'>
  files: Pick<ServerFileService, 'checkUpload' | 'list' | 'read' | 'download' | 'exportZip' | 'upload' | 'uploadBatch'
    | 'create' | 'move' | 'rename' | 'trash' | 'listTrash' | 'restoreTrash' | 'writeText' | 'listRecoveries' | 'restoreRecovery'>
  mods: Pick<ServerModsService, 'list' | 'upload' | 'reviewUpload' | 'installReviewedUpload' | 'setEnabled' | 'quarantine' | 'restoreQuarantine'>
  properties: Pick<ServerPropertiesManager, 'get' | 'update' | 'previewRestore' | 'restore'>
  worlds: Pick<ServerWorldService, 'get'>
  worldRename: Pick<ServerWorldOperations, 'renameWorld'>
  worldTrash: Pick<ServerWorldTrash, 'list' | 'move' | 'restore' | 'purge' | 'recover'>
  backups: Pick<ServerBackupService, 'list' | 'create' | 'preview' | 'deleteBackup' | 'getPolicy' | 'policyPreview' | 'updatePolicy' | 'restore'> & {
    openDownload(serverId: string, backupId: string): Promise<{ stream: Readable; sizeBytes: number }>
  }
  automation: Pick<ServerAutomationService, 'get' | 'update' | 'updateRestart' | 'acknowledge'>
  software: Pick<ServerSoftwareService, 'inspect' | 'correctRegistration' | 'replace' | 'rollback'>
  nativeLoader: {
    inspect(serverId: string): Promise<NativeLoaderCorrectionPreview>
    correct(serverId: string, input: NativeLoaderCorrectionRequest, actor: string): Promise<{ serverId: string; software: string; version: string }>
  }
  registrations: Pick<ServerRemovalService, 'restoreUnregistered' | 'discardUnregisteredRegistration' | 'remove'>
}
type Inputs<F> = F extends (serverId: string, ...args: infer P) => unknown ? P : never
type Value<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never
type Port<C extends ProviderCapability> = {
  [M in keyof PortSignatures[C]]: (id: string, ...args: Inputs<PortSignatures[C][M]>) => Value<PortSignatures[C][M]> | Promise<Value<PortSignatures[C][M]>>
}
export interface ServerProvider {
  readonly id: string
  readonly operations: { readonly [C in ProviderCapability]?: Port<C> }
}
export class ServerProviderError extends Error {
  constructor(readonly code: 'SERVER_NOT_FOUND' | 'SERVER_PROVIDER_UNAVAILABLE' | 'PROVIDER_CAPABILITY_UNSUPPORTED', message: string, readonly capability?: ProviderCapability) { super(message) }
}

export class ServerProviderRegistry {
  private readonly providers = new Map<string, ServerProvider>()
  constructor(private readonly binding: (id: string) => string | undefined, providers: readonly ServerProvider[]) {
    for (const provider of providers) {
      if (!serverProviderIdSchema.safeParse(provider.id).success || this.providers.has(provider.id)) {
        throw new Error('Invalid or duplicate server provider registration.')
      }
      this.providers.set(provider.id, provider)
    }
  }

  private resolve(serverId: string, capability?: ProviderCapability): ServerProvider {
    const id = this.binding(serverId)
    if (id === undefined) throw new ServerProviderError('SERVER_NOT_FOUND', 'The registered server was not found.', capability)
    const provider = this.providers.get(id)
    if (!provider) throw new ServerProviderError('SERVER_PROVIDER_UNAVAILABLE', 'The provider for this server is not available.')
    return provider
  }

  describe(serverId: string) {
    const provider = this.resolve(serverId)
    return { id: provider.id, capabilities: providerCapabilitySchema.options.filter(capability => provider.operations[capability] !== undefined) }
  }

  /** Resolve the stored binding on every call; pass that same server ID to the selected service.
   * This is a transport capability check, not an authorization or server-state check.
   */
  async call<C extends ProviderCapability, M extends keyof PortSignatures[C]>(serverId: string, capability: C, method: M,
    ...args: Inputs<PortSignatures[C][M]>): Promise<Value<PortSignatures[C][M]>> {
    const port: Port<C> | undefined = this.resolve(serverId, capability).operations[capability]
    if (!port) throw new ServerProviderError('PROVIDER_CAPABILITY_UNSUPPORTED', 'The provider does not support this operation.')
    return port[method](serverId, ...args)
  }
}
