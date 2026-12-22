import { RemoteDataReceipts } from '../components/remote-data-receipts'
import { useDataReceipts } from '../state/use-data-receipts'
import { currentLocale, translateText } from '../i18n/catalog'
import { LocalServerBackups } from './local-server-backups'
import { LocalServerAutomation } from './local-server-automation'
import { LocalWorlds } from './local-worlds'
import type { OperationId } from '@mmsmanager/shared'
import type { WorkspacePermissions } from '../api/remote-access'
import { LockedDetail } from './server-locked'

export function RemoteServerData({ nodeId, serverId, serverName, section, configuration, available, runtimeStatus,administrator,permissions,can }: {
  nodeId: string; serverId: string; serverName: string; section: string; configuration?:boolean; available: boolean; runtimeStatus: string;administrator:boolean;permissions?:WorkspacePermissions;can?:(id:OperationId,legacy?:boolean)=>boolean
}) {
  const receipt = useDataReceipts(nodeId, serverId, available && administrator)
  const tr = (value: string) => translateText(value, currentLocale())
  return <div className="page-stack">
    {administrator&&<RemoteDataReceipts operations={receipt.operations} stale={receipt.stale} />}
    {!available ? <LockedDetail title={tr('Node data unavailable')} text={tr('Reconnect to an updated agent to manage worlds and backups.')} />
      : section === 'worlds' ? <LocalWorlds serverId={serverId} remoteNodeId={nodeId} isAdmin={administrator} delegated={{manage:can?.('worlds.manage',permissions?.manageWorlds===true)??false,trash:can?.('worlds.trash',permissions?.manageWorlds===true)??false,restore:can?.('worlds.restore',permissions?.manageWorlds===true)??false,purge:can?.('worlds.purge',permissions?.manageWorlds===true)??false}} managed runtimeStatus={runtimeStatus}
        operationsRevision={receipt.revision} operationRunning={receipt.running} />
        : section === 'automation' ? <LocalServerAutomation configuration={configuration} serverId={serverId} remoteNodeId={nodeId} isAdmin={administrator} canView={administrator||permissions?.viewAutomation===true} managed />
          : <LocalServerBackups serverId={serverId} remoteNodeId={nodeId} serverName={serverName} isAdmin={administrator} managed canView canCreate={administrator||permissions?.createBackups===true} canDownload={can?.('backups.download',permissions?.downloadBackups===true) ?? (administrator||permissions?.downloadBackups===true)} canRestore={can?.('backups.restore')} canDelete={can?.('backups.delete')} runtimeStatus={runtimeStatus}
            operationsRevision={receipt.revision} operationRunning={receipt.running} />}
  </div>
}
