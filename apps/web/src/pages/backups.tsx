import { TourInvitation } from '../onboarding/invitation'
import { currentLocale, translateText } from '../i18n/catalog'
import { useCallback, useEffect, useState } from 'react'
import { Archive, ArrowRight, HardDrive, RefreshCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { ServerBackup } from '@mmsmanager/shared'
import { Badge, Button, Card, EmptyNote, PageHeading } from '../components/ui'
import { formatBytes } from '../lib/format'
import { getLocalServers, getServerBackups, type ManagedFilesTarget } from '../api/servers'
import { useAuth } from '../state/use-auth'
import { useDeployment } from '../state/deployment'
import { useRemoteText } from '../lib/use-remote-servers'
import { ApiRequestError, apiErrorMessage } from '../api/client'
import { ArchivedBackups } from '../components/archived-backups'
import { BackupDeletion } from '../components/backup-deletion'
import { getRuntimeNodes, type RuntimeNode } from '../api/remote-servers'

type BackupServer = { key: string; name: string; target: ManagedFilesTarget; href: string; nodeId: string; nodeName?: string; reachable: boolean }
const rowId = (server: BackupServer, backup: ServerBackup) => server.key + ':' + backup.id
const tr = (value: string) => translateText(value, currentLocale())

export function BackupsPage() {
  const { snapshot } = useAuth()
  const isAdmin = snapshot?.user.role === 'administrator'
  const deployment = useDeployment()
  const localRuntime = deployment.localRuntime
  const t = useRemoteText()
  const [servers, setServers] = useState<BackupServer[]>([])
  const [items, setItems] = useState<{ server: BackupServer; backup: ServerBackup }[]>([])
  const [failedServers, setFailedServers] = useState<{ server: BackupServer; message: string; code: string | null; requestId: string | null }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [nodes, setNodes] = useState<RuntimeNode[]>([])
  const [nodeError, setNodeError] = useState(false)
  const [nodeFilter, setNodeFilter] = useState('all')
  const [selected, setSelected] = useState<string[]>([])
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!snapshot) { setLoading(false); return }
    setLoading(true)
    try {
      const [registered, nodeResult] = await Promise.all([isAdmin && localRuntime ? getLocalServers(signal) : Promise.resolve([]), getRuntimeNodes(signal).catch(() => null)])
      if (signal?.aborted) return
      setNodeError(nodeResult === null)
      setNodes((nodeResult ?? []).filter(node=>isAdmin || node.servers.some(s=>s.permissions?.viewBackups)))
      const local: BackupServer[] = registered.filter((server) => server.source === 'created' && server.managed).map((server) => ({
        key: server.id, name: server.name, target: server.id, href: `/servers/${server.id}/backups`, nodeId: 'local', reachable: true,
      }))
      const remote: BackupServer[] = (nodeResult ?? []).flatMap((node) => node.servers.filter((server) => server.managed && (isAdmin || server.permissions?.viewBackups)).map((server) => ({
        key: node.id + ':' + server.id, name: server.name, target: { serverId: server.id, nodeId: node.id },
        href: `/servers/nodes/${node.id}/${server.id}/backups`, nodeId: node.id, nodeName: node.name, reachable: node.online && node.worldsOnline === true,
      })))
      const eligible = [...local, ...remote].filter((server) => nodeFilter === 'all' || server.nodeId === nodeFilter)
      setServers(eligible)
      if(!isAdmin)setItems(prev=>prev.filter(item=>eligible.some(s=>s.key===item.server.key)))
      const inventories: { server: BackupServer; items: ServerBackup[] }[] = []
      const failures: { server: BackupServer; message: string; code: string | null; requestId: string | null }[] = []
      let next = 0
      const workers = Array.from({ length: Math.min(4, eligible.length) }, async () => {
        while (next < eligible.length) {
          const server = eligible[next++]!
          try {
            if (!server.reachable) {
              failures.push({ server, message: tr('Node data unavailable'), code: null, requestId: null })
              continue
            }
            const inventory = await getServerBackups(server.target, signal)
            inventories.push({ server, items: inventory.items })
          } catch (issue) {
            if (issue instanceof DOMException && issue.name === 'AbortError') throw issue
            failures.push({
              server,
              message: apiErrorMessage(issue, 'This server’s backup inventory could not be loaded.'),
              code: issue instanceof ApiRequestError ? issue.code : null,
              requestId: issue instanceof ApiRequestError ? issue.requestId : null,
            })
          }
        }
      })
      await Promise.all(workers)
      if (signal?.aborted) return
      setItems(inventories.flatMap(({ server, items: backups }) => backups.map((backup) => ({ server, backup }))).sort((a, b) => b.backup.createdAt.localeCompare(a.backup.createdAt)))
      setFailedServers(failures)
      setError(null)
    } catch (issue) {
      if (!signal?.aborted && !(issue instanceof DOMException && issue.name === 'AbortError')) {
        setError(apiErrorMessage(issue, 'The server inventory could not be loaded.'))
        setItems([])
        setFailedServers([])
      }
    } finally { if (!signal?.aborted) setLoading(false) }
  }, [snapshot, isAdmin, nodeFilter,localRuntime])
  useEffect(()=>{ if(!localRuntime && nodeFilter==='local') setNodeFilter('all') },[nodeFilter,localRuntime])
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const load=async()=>{await refresh(controller.signal);if(!isAdmin&&!controller.signal.aborted)timer=setTimeout(()=>void load(),3000)}
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [refresh, reloadKey, isAdmin])

  return <div className="page-stack">{(isAdmin || servers.length>0) && <TourInvitation id="worlds"/>}<div data-guide-target={isAdmin || servers.length ? "backup-overview" : undefined}><PageHeading tourTarget={isAdmin || servers.length ? "page-backups" : undefined} title="Backups" description={localRuntime ? tr('Verified snapshots from the local machine and connected nodes.') : t('Verified snapshots stored on game nodes.','Проверенные снимки, сохранённые на игровых узлах.')}
    actions={isAdmin && <div data-guide-target="backup-admin-warning" className="backup-heading-actions"><BackupDeletion selected={(loading ? [] : items).filter((x) => selected.includes(rowId(x.server, x.backup))).map((x) => ({ serverId: x.server.target, backup: x.backup }))} onDone={() => { setSelected([]); setReloadKey((k) => k + 1) }} /></div>} /></div>
    {!isAdmin && servers.length===0 && !loading && !nodeError && !error ? <Card><EmptyNote icon={Archive} title="Administrator access required" detail="Backup inventory is restricted because snapshots can contain private server data." /></Card>
      : <>
        {nodes.length > 0 && <Card><label className="local-runtime-field"><span>{tr('Backup source')}</span>
          <select value={nodeFilter} onChange={(event) => { setSelected([]); setLoading(true); setNodeFilter(event.target.value) }}>
            <option value="all">{tr('All nodes')}</option>{localRuntime && <option value="local">{tr('Local machine')}</option>}
            {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
            {nodeFilter !== 'all' && nodeFilter !== 'local' && !nodes.some((node) => node.id === nodeFilter) &&
              <option value={nodeFilter}>{tr('Node data unavailable')}</option>}
          </select>
        </label></Card>}
        {nodeError && nodeFilter !== 'local' && <p role="status">{localRuntime?tr('Could not load the remote backup sources. Local backups are still available.'):t('Node backup sources are unavailable.','Источники резервных копий узлов недоступны.')}</p>}
        {(error || failedServers.length > 0) && <div className="monitor-offline-banner" role="alert"><span><HardDrive size={16} /><strong>{error ? 'Backup inventory could not be loaded' : `${failedServers.length} server ${failedServers.length === 1 ? 'inventory is' : 'inventories are'} unavailable`}</strong>{error ? <small>{error}</small> : <small>Available server inventories are still shown below.</small>}{failedServers.map(({ server, message, code, requestId }) => <small className="backup-inventory-error" key={server.key}><span data-no-translate>{server.name}</span>: {message}{code ? ` · ${code}` : ''}{requestId ? ` · Request ${requestId}` : ''}</small>)}</span><Button icon={RefreshCw} onClick={() => setReloadKey((key) => key + 1)}>Retry</Button></div>}
        {loading ? <Card><div className="local-server-empty"><span className="loading-pulse" /><span>Loading backup inventory…</span></div></Card>
          : items.length === 0 ? <Card data-guide-target="global-snapshots"><EmptyNote icon={Archive} title={nodeError || error || failedServers.length ? t('Backup inventory unavailable','Список резервных копий недоступен') : servers.length ? 'No backups saved yet' : 'No managed servers available'} detail={servers.length ? 'Create a verified snapshot from a managed server’s Backups tab. Imported folders are read only.' : 'Only servers created by MMSManager can be backed up. No sample records are shown here.'} />{servers[0] && <div className="empty-state-actions"><Link className="button button-secondary" to={servers[0].href}>Open {servers[0].name} backups <ArrowRight size={14} /></Link></div>}</Card>
            : <Card className="data-table-card"><div data-guide-target="global-snapshots" className="table-title-row"><div><h2>Recent snapshots</h2><p>{items.length} retained records shown</p></div><Badge>{servers.length} managed {servers.length === 1 ? 'server' : 'servers'}</Badge></div><div className="local-backup-list">{items.map(({ server, backup }) => <article className="workspace-backup-row" key={rowId(server, backup)}>
              {isAdmin && <input type="checkbox" aria-label={`${translateText('Select backup', currentLocale())} ${backup.id}`} checked={selected.includes(rowId(server, backup))} onChange={(e) => setSelected(e.target.checked ? [...selected, rowId(server, backup)] : selected.filter((id) => id !== rowId(server, backup)))} />}<div className="local-backup-icon"><Archive size={15} /></div><div className="local-backup-row-main"><strong><span data-no-translate>{server.name}</span>{server.nodeName && <> · <span data-no-translate>{server.nodeName}</span></>} · {new Intl.DateTimeFormat(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(backup.createdAt))}</strong><span><span data-no-translate>{formatBytes(backup.archiveSizeBytes)}</span> {translateText('archive ·', currentLocale())} <span data-no-translate>{backup.fileCount.toLocaleString(currentLocale())}</span> {translateText('files ·', currentLocale())} <span data-no-translate>{formatBytes(backup.totalFileBytes)}</span> {translateText('content', currentLocale())}</span><small><span data-no-translate>SHA-256 {backup.archiveSha256.slice(0, 16)}…</span> · {backup.excludedCount ? `${backup.excludedCount} ${translateText('excluded paths', currentLocale())}` : translateText('No excluded paths', currentLocale())}</small></div><Badge tone={backup.origin === 'manual' ? 'good' : 'neutral'}>{translateText(backup.origin === 'scheduled' ? 'Scheduled' : backup.origin === 'system' ? 'Safety snapshot' : 'Manual', currentLocale())}</Badge><Link className="button button-secondary" to={server.href}>{translateText('Open server backups', currentLocale())}</Link>
            </article>)}</div></Card>}
        {isAdmin && localRuntime && (nodeFilter === 'all' || nodeFilter === 'local') && <ArchivedBackups />}
      </>}
  </div>
}
