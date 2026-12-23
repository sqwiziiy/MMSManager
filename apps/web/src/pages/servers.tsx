import { ChooseServerNotice } from '../onboarding/invitation'
import { currentLocale, pluralCount, translateText } from '../i18n/catalog'
import { serverPortIssueText } from '../lib/server-port'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertTriangle, Archive, ChevronRight, FolderSearch, Plus, RefreshCw, RotateCcw, Search, Server, Trash2, Wifi } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { LocalServerSummary, ServerRemovalOperation, UnregisteredServer } from '@mmsmanager/shared'
import { Badge, Button, Card, Field, PageHeading } from '../components/ui'
import { discardUnregisteredRegistration, getLocalServers, getServerInventory, getServerRemovalHistory, getUnregisteredServers, restoreUnregisteredServer, retryServerRemoval } from '../api/servers'
import type { ServerInventory } from '@mmsmanager/shared'
import { useAuth } from '../state/use-auth'
import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from '../components/chunk-boundary'
import { SoftwareIdentity } from '../components/software-identity'
import { apiErrorMessage } from '../api/client'
import { useDeployment } from '../state/deployment'
import { fleetInventory, inventoryCountText, registrationCountText, visibleNodeServers } from '../lib/fleet-inventory'
import { RemoteImportDialog, RemoteServerSection } from '../components/remote-server-ui'
import { useRuntimeNodes, useRemoteText } from '../lib/use-remote-servers'

const ImportServerDialog = lazyChunk(() => import('../components/import-server-dialog').then((m) => ({ default: m.ImportServerDialog })))

type ServerFilter = 'All servers' | 'Running' | 'Other'
type RegistryScope = { userId: string | null; isAdmin: boolean }
type RegistryState = {
  scope: RegistryScope
  servers: LocalServerSummary[]
  inventory: ServerInventory | null
  status: 'loading' | 'ready' | 'unavailable'
  error: string | null
}
const emptyServers: LocalServerSummary[] = []

export function ServersPage({ onCreate }: { onCreate: () => void }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ServerFilter>('All servers')
  const [registry, setRegistry] = useState<RegistryState | null>(null)
  const deployment = useDeployment()
  const localEnabled = deployment.localRuntime
  const [nodeImportOpen, setNodeImportOpen] = useState(false)
  const [selectedNode, setSelectedNode] = useState('all')
  const [importOpen, setImportOpen] = useState(false)
  const [removalHistory, setRemovalHistory] = useState<ServerRemovalOperation[]>([])
  const [unregisteredServers, setUnregisteredServers] = useState<UnregisteredServer[]>([])
  const [unregisteredError, setUnregisteredError] = useState<string | null>(null)
  const [restoringServerId, setRestoringServerId] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [discardingRegistration, setDiscardingRegistration] = useState<UnregisteredServer | null>(null)
  const [discardConfirmation, setDiscardConfirmation] = useState('')
  const [discardError, setDiscardError] = useState<string | null>(null)
  const [discardBusy, setDiscardBusy] = useState(false)
  const [retryingRemoval, setRetryingRemoval] = useState<ServerRemovalOperation | null>(null)
  const [retryConfirmation, setRetryConfirmation] = useState('')
  const [retryError, setRetryError] = useState<string | null>(null)
  const [retryBusy, setRetryBusy] = useState(false)
  const { snapshot } = useAuth()
  const isAdmin = snapshot?.user.role === 'administrator'
  const userId = snapshot?.user.id ?? null
  const localScope = useMemo((): RegistryScope => ({ userId, isAdmin }), [userId, isAdmin])
  const activeRegistry = useRef<{ scope: RegistryScope; request?: AbortController } | null>(null)
  // Never reuse one user's or role's inventory while another context is loading.
  const currentRegistry = registry?.scope === localScope ? registry : null
  const localServers = currentRegistry?.servers ?? emptyServers
  const inventory = isAdmin ? currentRegistry?.inventory : null
  const loadingLocal = !currentRegistry || currentRegistry.status === 'loading'
  const localError = currentRegistry?.error ?? null
  const unavailableLocal = currentRegistry?.status === 'unavailable'
  const t=useRemoteText()
  const remote = useRuntimeNodes(Boolean(snapshot))
  const visibleNodes = remote.nodes.filter(node => selectedNode === 'all' || selectedNode === node.id)
  const onlineNodes = remote.failed ? [] : remote.nodes.filter(node => node.online)
  const includeLocal = localEnabled && (selectedNode === 'all' || selectedNode === 'local')
  const inventoryKnown = !remote.loading && !remote.failed && deployment.status === 'ready'
  const counts = fleetInventory(visibleNodes, includeLocal ? localServers.map(s=>s.runtimeStatus) : [], {
    inventoryKnown, localKnown: !includeLocal || (!loadingLocal && !unavailableLocal),
  })
  const anyOffline = visibleNodes.some(node => !node.online)
  const loadLocal = useCallback(async () => {
    const lifetime = activeRegistry.current
    // Delayed continuations from import/restore/cleanup must not become the latest
    // request after the page unmounts or its user/role changes.
    if (!localEnabled || !lifetime || lifetime.scope !== localScope || !localScope.userId) return
    const request = new AbortController()
    const previous = lifetime.request
    lifetime.request = request
    previous?.abort()
    const isCurrent = () => activeRegistry.current === lifetime && lifetime.request === request && !request.signal.aborted
    setRegistry(state => ({
      scope: localScope,
      servers: state?.scope === localScope ? state.servers : emptyServers,
      inventory: state?.scope === localScope ? state.inventory : null,
      status: 'loading',
      error: null,
    }))
    try {
      const [servers, inventory] = await Promise.all([
        getLocalServers(request.signal),
        localScope.isAdmin ? getServerInventory(request.signal) : Promise.resolve(null),
      ])
      if (isCurrent()) setRegistry({ scope: localScope, servers, inventory, status: 'ready', error: null })
    } catch (error) {
      if (!isCurrent()) return
      const message = apiErrorMessage(error, 'The local server list could not be loaded.')
      setRegistry(state => ({
        scope: localScope,
        servers: state?.scope === localScope ? state.servers : emptyServers,
        inventory: state?.scope === localScope ? state.inventory : null,
        status: 'unavailable',
        error: message,
      }))
    }
  }, [localScope, localEnabled])
  useLayoutEffect(() => {
    const lifetime: NonNullable<typeof activeRegistry.current> = { scope: localScope }
    activeRegistry.current = lifetime
    return () => {
      activeRegistry.current = null
      lifetime.request?.abort()
    }
  }, [localScope])
  const loadUnregistered = useCallback(async (signal?: AbortSignal) => {
    try {
      setUnregisteredServers(await getUnregisteredServers(signal))
      setUnregisteredError(null)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setUnregisteredServers([])
        setUnregisteredError(apiErrorMessage(error, 'The unregistered server list could not be loaded.'))
      }
    }
  }, [])
  useEffect(() => { void loadLocal() }, [loadLocal])
  useEffect(() => {
    if (!isAdmin || !localEnabled) { setRemovalHistory([]); return }
    const controller = new AbortController()
    void getServerRemovalHistory(controller.signal).then(setRemovalHistory).catch(() => undefined)
    return () => controller.abort()
  }, [isAdmin, localEnabled])
  useEffect(() => {
    if (!snapshot || !localEnabled) { setUnregisteredServers([]); setUnregisteredError(null); return }
    const controller = new AbortController()
    void loadUnregistered(controller.signal)
    return () => controller.abort()
  }, [snapshot, loadUnregistered, localEnabled])

  const restoreRegistration = async (server: UnregisteredServer) => {
    if (!isAdmin && !window.confirm(t('Restore this registration without restoring previous access grants?', 'Восстановить эту регистрацию без возврата прежних прав доступа?'))) return
    setRestoringServerId(server.id)
    setRestoreError(null)
    try {
      await restoreUnregisteredServer(server.id)
      await Promise.all([loadLocal(), loadUnregistered()])
    } catch (error) { setRestoreError(apiErrorMessage(error, 'The server could not be restored to the registered list.')) }
    finally { setRestoringServerId(null) }
  }

  const discardRegistration = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!discardingRegistration || discardConfirmation !== discardingRegistration.name || discardBusy) return
    setDiscardBusy(true); setDiscardError(null)
    try {
      await discardUnregisteredRegistration(discardingRegistration.id, discardConfirmation)
      await loadUnregistered()
      setDiscardingRegistration(null); setDiscardConfirmation('')
    } catch (error) { setDiscardError(apiErrorMessage(error, 'The registration could not be removed from the restoration list.')) }
    finally { setDiscardBusy(false) }
  }

  const retryRemoval = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!retryingRemoval || retryConfirmation !== retryingRemoval.serverName) return
    setRetryBusy(true)
    setRetryError(null)
    try {
      await retryServerRemoval(retryingRemoval.id, retryConfirmation)
      const latest = await getServerRemovalHistory()
      setRemovalHistory(latest)
      setRetryingRemoval(null)
      setRetryConfirmation('')
      await loadLocal()
    } catch (error) { setRetryError(error instanceof Error ? translateText(error.message, currentLocale()) : translateText('The server removal could not be retried.', currentLocale())) }
    finally { setRetryBusy(false) }
  }

  const localFiltered = useMemo(() => localServers.filter((server) => {
    const matchesStatus = filter === 'All servers' || (filter === 'Running' ? server.runtimeStatus === 'running' : server.runtimeStatus !== 'running')
    return matchesStatus && `${server.name} ${server.software} ${server.version ?? ''} ${server.port ?? ''}`.toLowerCase().includes(query.toLowerCase())
  }), [localServers, filter, query])
  return <div className="page-stack"><ChooseServerNotice />
    <PageHeading tourTarget="page-servers" title="Servers" actions={isAdmin ? <div className="servers-page-actions"><Button icon={Plus} onClick={onCreate}>Create server</Button>{localEnabled && <Button icon={FolderSearch} onClick={() => setImportOpen(true)}>Import from ZIP</Button>}<Button kind="primary" icon={FolderSearch} disabled={!onlineNodes.length || deployment.status !== 'ready'} onClick={() => setNodeImportOpen(true)}>{t('Import from node','Импорт с узла')}</Button></div> : undefined} />
    {includeLocal && unavailableLocal && <div className="monitor-offline-banner" role="status"><span><Wifi size={16} /><strong>Local server inventory unavailable</strong><small>{localError}</small></span><Button icon={RefreshCw} onClick={() => void loadLocal()}>Retry</Button></div>}

    {(remote.nodes.length > 0 || selectedNode !== 'all') && <label className="history-filter-row" data-no-translate>{t('Node','Узел')} <select aria-label={t('Filter by node','Фильтр по узлу')} value={selectedNode} onChange={event=>setSelectedNode(event.target.value)}><option value="all">{t('All nodes','Все узлы')}</option>{localEnabled && <option value="local">{t('Legacy local runtime','Прежняя локальная установка')}</option>}{remote.nodes.map(node=><option value={node.id} key={node.id}>{node.name}</option>)}</select></label>}
    <div className="list-toolbar"><div className="filter-tabs" role="tablist" aria-label="Filter servers">{(['All servers', 'Running', 'Other'] as const).map((item) => <button key={item} role="tab" aria-selected={filter === item} className={filter === item ? 'selected' : ''} onClick={() => setFilter(item)}>{item}<span>{item === 'All servers' ? registrationCountText(counts.total) : inventoryCountText(item === 'Running' ? counts.running : counts.other)}</span></button>)}</div>
      <label className="inline-search"><Search size={15} /><input aria-label="Search servers" placeholder="Search servers" value={query} onChange={(event) => setQuery(event.target.value)} /></label></div>
    <section className="local-server-section" aria-labelledby="local-servers-title">
      <div className="section-heading"><div><h2 id="local-servers-title">Registered servers</h2></div><Badge tone={counts.total.complete ? counts.total.value ? 'good' : 'neutral' : 'warn'}>{(includeLocal && loadingLocal) || remote.loading || deployment.status === 'loading' ? 'Loading' : (includeLocal && unavailableLocal || remote.failed || deployment.status !== 'ready') && !counts.total.value ? 'Unavailable' : counts.total.complete ? pluralCount(counts.total.value, currentLocale(), {en:['registered','registered'], ru:['зарегистрирован','зарегистрировано','зарегистрировано']}) : t(`Last known: ${counts.total.value || '—'}`, `Последние данные: ${counts.total.value || '—'}`)}</Badge></div>
      {(remote.failed || anyOffline) && <p role="status">{t('Some node inventories cannot be refreshed. Offline servers show their last known registration, not a live process state.', 'Данные части узлов недоступны. Регистрации отключённых узлов показаны по последним сведениям, без текущего состояния процессов.')}</p>}
      {includeLocal && (loadingLocal && !localServers.length ? <div className="local-server-empty"><span className="loading-pulse" /><span>Reading the local registry…</span></div> : unavailableLocal && !localServers.length ? null : localFiltered.length ? <div className="local-server-grid">{localFiltered.map((server) => {
        const runtimeStatus = server.runtimeStatus ?? 'stopped'
        const tone = runtimeStatus === 'running' ? 'good' : runtimeStatus === 'crashed' || runtimeStatus === 'error' ? 'danger' : runtimeStatus === 'external/unmanaged' ? 'warn' : 'neutral'
        const portText = server.portStatus === 'valid' ? String(server.port) : translateText(serverPortIssueText(server.portErrorCode) ?? 'Not detected', currentLocale())
        return <Link className="local-server-card-link" to={`/servers/${server.id}/overview`} key={server.id}><Card className="local-server-card"><div className="local-server-card-header"><span className="local-server-icon"><Server size={17} /></span><div><strong data-no-translate>{server.name}</strong><small>{server.source === 'imported' ? 'Imported folder' : 'Created by MMSManager'}</small></div><Badge tone={tone}>{runtimeStatus === 'external/unmanaged' ? 'Unmanaged' : runtimeStatus[0]!.toUpperCase() + runtimeStatus.slice(1)}</Badge></div><div className="local-server-facts"><div><span>Software</span><strong>{server.software === 'unknown' ? translateText('Unknown', currentLocale()) : <SoftwareIdentity software={server.software} version={server.version} />}</strong></div><div><span>Game port</span><strong>{portText}</strong></div><div><span>Memory</span><strong><span data-no-translate>{server.minMemoryMb}–{server.maxMemoryMb}</span> MB</strong></div><div><span>EULA</span><strong>{server.eula === 'accepted' ? 'Accepted' : server.eula === 'not-accepted' ? 'Not accepted' : 'Not found'}</strong></div></div>{server.worldFolders.length > 0 && <div className="local-server-worlds" data-no-translate>Detected folders {server.worldFolders.join(' · ')}</div>}<div className="local-server-card-footer"><span>{server.managed ? 'Process controls available' : 'Imported · read only'}</span><span>Open details <ChevronRight size={13} /></span></div></Card></Link>
      })}</div> : null)}
      <RemoteServerSection nodes={visibleNodes} failed={remote.failed} query={query} filter={filter} />
       {counts.total.value > 0 && !visibleNodeServers(visibleNodes, remote.failed, query, filter).length && (!includeLocal || !localFiltered.length) && <p className="local-server-empty">{t('No servers match this filter','Нет серверов, соответствующих фильтру')}</p>}
      {counts.total.complete && !counts.total.value && <Card className="local-server-empty-card"><div className="empty-list"><FolderSearch size={20}/><strong>{localEnabled && !remote.nodes.length ? 'No local servers registered' : t('No registered servers','Нет зарегистрированных серверов')}</strong><span>{isAdmin ? t('Connect an online game node to create or import a server.', 'Подключите игровой узел, чтобы создать или импортировать сервер.') : t('No servers have been assigned to your account.', 'Вашей учётной записи не назначены серверы.')}</span></div></Card>}
    </section>
    {isAdmin && nodeImportOpen && <RemoteImportDialog nodes={onlineNodes} close={()=>setNodeImportOpen(false)}/>}
    {visibleNodes.some(node=>node.retained?.length)&&<Card>
      <div className="section-heading"><h2>{t('Node registrations and recovery','Регистрации узлов и восстановление')}</h2></div>
      {visibleNodes.flatMap(node=>(node.retained??[]).map(server=><div className="local-runtime-controls" key={node.id+':'+server.id}>
        <Archive size={16}/><strong data-no-translate>{server.name}</strong><span data-no-translate>{node.name}</span>
        <Link className="button button-secondary" to={'/servers/nodes/'+node.id+'/'+server.id+'/danger-zone'}>{server.lifecycleState==='retained'?t('Restore registration','Восстановить регистрацию'):t('View recovery status','Состояние восстановления')}</Link>
      </div>))}
    </Card>}
    {includeLocal && (isAdmin || unregisteredServers.length > 0) && <section className="unregistered-servers-section" aria-labelledby="unregistered-servers-title">
      <div className="section-heading"><div><h2 id="unregistered-servers-title">{translateText('Unregistered servers', currentLocale())}</h2><p>{translateText('Server folders kept when their registration was removed.', currentLocale())}</p></div><Badge>{unregisteredServers.length}</Badge></div>
      {(restoreError || discardError) && <div className="local-backup-message is-error" role="alert"><AlertTriangle size={15} /><span>{restoreError ?? discardError}</span></div>}
      {unregisteredError && <div className="local-backup-message is-error" role="alert"><AlertTriangle size={15} /><span>{unregisteredError}</span><Button icon={RefreshCw} onClick={() => void loadUnregistered()}>{translateText('Retry', currentLocale())}</Button></div>}
      {!unregisteredError && (unregisteredServers.length === 0 ? <Card className="local-server-empty-card"><div className="empty-list"><Archive size={20} /><strong>{translateText('No unregistered servers', currentLocale())}</strong><span>{translateText('Servers unregistered with their files kept will appear here.', currentLocale())}</span></div></Card> : <div className="unregistered-server-list">{unregisteredServers.map((server) => <Card className="unregistered-server-row" key={server.id}>
        <span className="local-server-icon"><Server size={16} /></span><div className="unregistered-server-copy"><strong data-no-translate>{server.name}</strong><span>{server.version ? <>{translateText('Minecraft', currentLocale())} <span data-no-translate>{server.version}</span></> : translateText('Version unavailable', currentLocale())}</span><small>{translateText('Unregistered', currentLocale())} · {new Date(server.removedAt).toLocaleString(currentLocale())}</small></div>
        {server.restoreBlockedReason && <Badge tone="warn">{translateText(server.restoreBlockedReason === 'folder-missing' ? 'Original folder missing' : server.restoreBlockedReason === 'folder-conflict' ? 'Folder is already registered' : 'Original folder is not safe to restore', currentLocale())}</Badge>}
        <div className="unregistered-server-actions"><Button kind="primary" icon={restoringServerId === server.id ? RefreshCw : RotateCcw} disabled={Boolean(restoringServerId || discardingRegistration) || Boolean(server.restoreBlockedReason)} title={server.restoreBlockedReason ? translateText(server.restoreBlockedReason === 'folder-missing' ? 'Original folder missing' : server.restoreBlockedReason === 'folder-conflict' ? 'Folder is already registered' : 'Original folder is not safe to restore', currentLocale()) : undefined} onClick={() => void restoreRegistration(server)}>{restoringServerId === server.id ? translateText('Restoring', currentLocale()) : translateText('Restore', currentLocale())}</Button>
          {isAdmin && <Button kind="danger" icon={Trash2} disabled={Boolean(restoringServerId || discardingRegistration)} onClick={() => { setDiscardingRegistration(server); setDiscardConfirmation(''); setDiscardError(null) }}>{translateText('Delete registration', currentLocale())}</Button>}</div>
      </Card>)}</div>)}
    </section>}
    {includeLocal && isAdmin && removalHistory.length > 0 && <section className="server-removal-history" aria-labelledby="server-removal-history-title">
      <details><summary id="server-removal-history-title">{translateText('Removed server history', currentLocale())}<Badge>{removalHistory.length}</Badge></summary>
        <div className="server-removal-history-list">{removalHistory.map((item) => <article className="server-removal-history-row" key={item.id}>
          <div><strong data-no-translate>{item.serverName}</strong><span>{translateText(item.mode === 'unregister' ? 'Unregistered · files kept' : item.state === 'purged' ? 'Permanent deletion completed' : item.state === 'recovery-required' ? 'Recovery needed' : item.state === 'failed' ? 'Removal failed' : 'Permanent deletion pending', currentLocale())}</span>
            <small>{new Date(item.updatedAt).toLocaleString(currentLocale())}{item.errorMessage ? ` · ${translateText(item.errorMessage, currentLocale())}` : ''}</small></div>
          {item.mode === 'permanent' && ['failed', 'recovery-required'].includes(item.state) && <Button kind="secondary" onClick={() => { setRetryingRemoval(item); setRetryConfirmation(''); setRetryError(null) }}>{translateText('Retry cleanup', currentLocale())}</Button>}
        </article>)}</div>
      </details>
    </section>}
    {localEnabled && isAdmin && importOpen && inventory && <ChunkBoundary onDismiss={() => setImportOpen(false)}><ImportServerDialog roots={inventory.importRoots} onClose={() => setImportOpen(false)} onImported={() => loadLocal()} /></ChunkBoundary>}
    {retryingRemoval && <div className="overlay-scrim"><section className="local-file-dialog server-removal-dialog" role="dialog" aria-modal="true" aria-labelledby="server-removal-retry-title">
      <div className="local-file-dialog-heading"><span className="server-removal-dialog-icon"><AlertTriangle size={17} /></span><div><h3 id="server-removal-retry-title">{translateText('Retry permanent cleanup', currentLocale())}</h3>
        <p>{retryingRemoval.errorMessage ? translateText(retryingRemoval.errorMessage, currentLocale()) : translateText('A previous deletion stopped before cleanup completed.', currentLocale())}</p></div></div>
      <form onSubmit={(event) => void retryRemoval(event)}><Field label={`${translateText('Type the exact server name to confirm', currentLocale())}: ${retryingRemoval.serverName}`}><input autoFocus value={retryConfirmation} onChange={(event) => setRetryConfirmation(event.target.value)} /></Field>
        {retryError && <p className="server-import-error" role="alert">{retryError}</p>}
        <div className="local-file-dialog-actions"><Button type="button" disabled={retryBusy} onClick={() => setRetryingRemoval(null)}>{translateText('Cancel', currentLocale())}</Button>
          <Button kind="danger" icon={retryBusy ? RefreshCw : Archive} disabled={retryBusy || retryConfirmation !== retryingRemoval.serverName}>{retryBusy ? translateText('Retrying', currentLocale()) : translateText('Retry cleanup', currentLocale())}</Button>
        </div>
      </form>
    </section></div>}
    {discardingRegistration && <div className="overlay-scrim"><section className="local-file-dialog server-removal-dialog" role="dialog" aria-modal="true" aria-labelledby="discard-registration-title">
      <div className="local-file-dialog-heading"><span className="server-removal-dialog-icon"><Trash2 size={17} /></span><div><h3 id="discard-registration-title">{translateText('Delete registration', currentLocale())}</h3><p>{translateText('This removes the saved registration from the restore list. Server files, backups, history and audit records are kept.', currentLocale())}</p></div></div>
      <form onSubmit={(event) => void discardRegistration(event)}><Field label={`${translateText('Type the exact server name to confirm', currentLocale())}: ${discardingRegistration.name}`}><input autoFocus value={discardConfirmation} onChange={(event) => setDiscardConfirmation(event.target.value)} /></Field>
        {discardError && <p className="server-import-error" role="alert">{discardError}</p>}
        <div className="local-file-dialog-actions"><Button type="button" disabled={discardBusy} onClick={() => { setDiscardingRegistration(null); setDiscardError(null) }}>{translateText('Cancel', currentLocale())}</Button><Button kind="danger" icon={discardBusy ? RefreshCw : Trash2} disabled={discardBusy || discardConfirmation !== discardingRegistration.name}>{discardBusy ? translateText('Deleting registration…', currentLocale()) : translateText('Delete registration', currentLocale())}</Button></div>
      </form>
    </section></div>}
  </div>
}
