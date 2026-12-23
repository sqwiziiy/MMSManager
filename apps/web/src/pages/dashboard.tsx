import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, ArrowUpRight, CalendarDays, Cpu, HardDrive, Plus, RefreshCw, Server, Users, Wifi } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { LocalServerSummary } from '@mmsmanager/shared'
import type { ActivityItem } from '@mmsmanager/shared'
import { MetricTrack } from '../components/charts'
import { currentLocale, pluralCount, translateText } from '../i18n/catalog'
import { Badge, Card, PageHeading } from '../components/ui'
import { LiveResourceChart } from '../components/live-chart'
import { mergeResourcePoints } from '../lib/resource-points'
import { getDashboardPlayerSummary, getLocalServers } from '../api/servers'
import { useDeployment } from '../state/deployment'
import { useAuth } from '../state/use-auth'
import { useMachineMonitor } from '../state/use-machine-monitor'
import { primaryStorageVolume, useMachineStorage } from '../state/use-machine-storage'
import { formatBytes, formatPercent, formatTimestamp } from '../lib/format'
import { apiErrorMessage } from '../api/client'
import { getActivity } from '../api/activity'
import { serverPortIssueText } from '../lib/server-port'
import { useRuntimeNodes, useRemoteText } from '../lib/use-remote-servers'
import { useRemoteTelemetry } from '../state/use-remote-telemetry'
import { combineFleetCounts, remoteCount } from '../lib/remote-telemetry-summary'
import { DashboardNodeFilter, DashboardRemoteHosts, DashboardRemoteServers } from '../components/dashboard-remote'
import { chooseDashboardNode } from '../lib/node-dashboard'
import { DashboardNodeResources } from '../components/dashboard-node-resources'
import { SoftwareIdentity } from '../components/software-identity'

export function DashboardPage({ onCreate }: { onCreate: () => void }) {
  const [registered, setRegistered] = useState<LocalServerSummary[]>([])
  const [serverLoading, setServerLoading] = useState(true)
  const [serverError, setServerError] = useState<string | null>(null)
  const [recentEvents, setRecentEvents] = useState<ActivityItem[]>([])
  const [players, setPlayers] = useState<{ state: 'loading' | 'ready' | 'unavailable'; online: number | null; incomplete: boolean; pollIntervalMs: number }>({ state: 'loading', online: null, incomplete: false, pollIntervalMs: 15_000 })
  const { snapshot } = useAuth()
  const deployment = useDeployment()
  const controllerMode = deployment.status === 'ready' && deployment.mode === 'controller'
  const localEnabled = deployment.status === 'ready' && deployment.mode === 'legacy-local' && deployment.localRuntime
  const isAdmin = snapshot?.user.role === 'administrator'
  const t = useRemoteText()
  const preferenceKey = 'mmsmanager:dashboard-node:' + snapshot?.user.id + ':' + snapshot?.user.role
  const [scope, setScope] = useState(() => {
    try { return window.sessionStorage.getItem(preferenceKey) || 'all' } catch { return 'all' }
  })
  const selectScope = (next: string) => {
    setScope(next)
    try { window.sessionStorage.setItem(preferenceKey,next) } catch { /* Private browsers may deny storage. */ }
  }
  const inventory = useRuntimeNodes(Boolean(snapshot))
  // A missing legacy runtime flag is not an authenticated controller-mode signal.
  // Wait for the deployment contract before sending any mode-specific reads.
  const selection = controllerMode ? chooseDashboardNode(inventory.nodes, scope)
    : localEnabled ? (scope === 'all' || scope === 'local' || inventory.nodes.some(n => n.id === scope) ? scope : 'all') : ''
  const includeLocal = localEnabled && (selection === 'all' || selection === 'local')
  const remoteNodes = selection === 'all' ? inventory.nodes : inventory.nodes.filter((node) => node.id === selection)
  const telemetry = useRemoteTelemetry(remoteNodes.some(node => isAdmin || node.servers.some(s=>s.permissions?.viewStatistics)), selection === 'all' || selection === 'local' ? undefined : selection)
  const byNode = new Map(telemetry.nodes?.map((node) => [node.id, node]))
  const remoteRegistered = remoteNodes.reduce((value, node) => value + node.servers.length, 0)
  const fleetCounts = (type: 'players' | 'running') => remoteNodes.map((node) => {
    const reading = byNode.get(node.id)
    return remoteCount(Boolean(reading?.online && node.online && !telemetry.failed && !inventory.failed), node.servers.map((server) => server.id), reading?.sample?.servers ?? null, type)
  })
  const loadServers = useCallback(async (signal?: AbortSignal) => {
    if (!localEnabled) return
    try {
      const servers = await getLocalServers(signal)
      if (signal?.aborted) return
      setRegistered(servers)
      setServerError(null)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      setServerError(apiErrorMessage(error, 'The local server registry is unavailable.'))
    } finally { if (!signal?.aborted) setServerLoading(false) }
  }, [localEnabled])
  useEffect(() => { const controller = new AbortController(); void loadServers(controller.signal); return () => controller.abort() }, [loadServers])
  useEffect(() => { const controller = new AbortController(); void getActivity({ limit: 5 }, controller.signal).then((response) => setRecentEvents(response.events)).catch(() => undefined); return () => controller.abort() }, [])
  const running = registered.filter((server) => server.runtimeStatus === 'running').length
  const loadPlayerCount = useCallback(async (signal?: AbortSignal) => {
    try {
      const summary = await getDashboardPlayerSummary(signal)
      if (!signal?.aborted) setPlayers({ state: 'ready', online: summary.playersOnline, incomplete: !summary.complete, pollIntervalMs: summary.pollIntervalMs })
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) setPlayers((current) => ({ ...current, state: 'unavailable', online: null, incomplete: true }))
    }
  }, [])
  useEffect(() => {
    if (!localEnabled || serverLoading) return
    const controller = new AbortController()
    const refreshPlayers = () => { void loadPlayerCount(controller.signal) }
    const onLifecycleChange = () => { void loadServers(controller.signal); refreshPlayers() }
    refreshPlayers()
    const timer = window.setInterval(refreshPlayers, players.pollIntervalMs)
    window.addEventListener('mmsmanager:server-lifecycle', onLifecycleChange)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('mmsmanager:server-lifecycle', onLifecycleChange)
    }
  }, [localEnabled, serverLoading, players.pollIntervalMs, loadPlayerCount, loadServers])
  const monitor = useMachineMonitor()
  const { storage } = useMachineStorage(includeLocal && (selection === 'local' || !inventory.nodes.length) && isAdmin)
  const primaryVolume = primaryStorageVolume(storage)
  const managedCount = registered.filter((server) => server.managed && server.source === 'created').length
  const current = monitor.current
  const sample = current?.sample ?? null
  const timeZone = current?.timeZone ?? monitor.history?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const connected = monitor.apiStatus === 'online' && current?.status === 'live'
  const today = new Intl.DateTimeFormat(currentLocale(), { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date())
  const localPlayerCount = players.state === 'ready' ? players.online : null
  const localRunning = serverLoading || serverError ? null : running
  const visiblePlayers = combineFleetCounts([...(includeLocal ? [{ count: localPlayerCount, complete: !players.incomplete }] : []), ...fleetCounts('players')])
  const visibleRunning = combineFleetCounts([...(includeLocal ? [{ count: localRunning, complete: localRunning !== null }] : []), ...fleetCounts('running')])
  const displayedCount = (count: typeof visiblePlayers) => count.count === null ? '—' : `${count.count.toLocaleString(currentLocale())}${count.complete ? '' : '+'}`
  const onlinePlayers = visiblePlayers.count
  const missingInventory = inventory.loading || inventory.failed || deployment.status !== 'ready'
  const partialInventory = remoteNodes.some(n=>!n.online)
  const displayLocalTotal = !missingInventory && (!includeLocal || (!serverLoading && !serverError))
  const totalRegistered = displayLocalTotal ? (includeLocal ? registered.length : 0) + remoteRegistered : null
  const totalManaged = displayLocalTotal ? (includeLocal ? managedCount : 0) + remoteNodes.reduce((value, node) => value + node.servers.filter((server) => server.managed).length, 0) : null
  const showRemote = remoteNodes.length > 0
  const showLocal = includeLocal && (selection === 'local' || !inventory.nodes.length) && isAdmin
  const selectedNode = !showLocal && remoteNodes.length === 1 ? remoteNodes[0] : null
  const selectedReading = selectedNode ? byNode.get(selectedNode.id) : null
  const displayedCpu = showLocal ? sample?.cpuPercent ?? null : selectedReading?.sample?.host.cpuPercent ?? null
  const liveCpu = showLocal ? connected : selectedNode?.online && selectedReading?.online && !telemetry.failed && !inventory.failed
  const overviewDescription = controllerMode && selectedNode ? t(`Servers and resource usage on ${selectedNode.name}.`, `Серверы и нагрузка узла «${selectedNode.name}».`) : showRemote ? t('Registered servers and readings from the selected machines.', 'Зарегистрированные серверы и замеры выбранных машин.') : t('Servers and resource usage on game nodes.', 'Серверы и нагрузка игровых узлов.')
  return <div className="page-stack dashboard-page">
    <PageHeading tourTarget="page-dashboard" eyebrow={today} title="Dashboard" description={overviewDescription} />
    {(controllerMode || localEnabled) && inventory.nodes.length > 0 && <DashboardNodeFilter nodes={inventory.nodes} selected={selection} allowLocal={localEnabled} onSelect={selectScope} />}
    {isAdmin && inventory.failed && <p role="status" data-no-translate>{t('Remote server inventory could not be refreshed.', 'Не удалось обновить список удалённых серверов.')}</p>}

    {controllerMode && !inventory.loading && !inventory.failed && !inventory.nodes.length && <div className="monitor-offline-banner dashboard-empty-nodes" role="status"><span><Server size={16} aria-hidden="true"/><strong>{isAdmin ? t('No game nodes registered. Connect a node in Nodes to create or import a server.', 'Нет зарегистрированных игровых узлов. Подключите узел в разделе «Узлы», чтобы создать или импортировать сервер.') : t('No game servers have been assigned to your account.', 'Вашей учётной записи не назначены игровые серверы.')}</strong></span>{isAdmin && <Link className="text-link" to="/nodes">{t('Nodes','Узлы')}</Link>}</div>}
    <div className="overview-strip" aria-label={t('Game server summary', 'Сводка игровых серверов')}>
      <div className="overview-number"><span className="overview-icon"><Server size={17} /></span><div><span>Running servers</span><strong>{missingInventory ? '—' : displayedCount(visibleRunning)}<small> / {totalRegistered === null || (partialInventory && totalRegistered === 0) ? '—' : (partialInventory ? '≈' : '') + String(totalRegistered)} registered</small></strong></div></div>
      <div className="overview-number"><span className="overview-icon"><Users size={17} /></span><div><span>Players online</span><strong>{missingInventory ? '—' : displayedCount(visiblePlayers)}<small>{missingInventory || onlinePlayers === null ? 'unavailable' : !visiblePlayers.complete ? 'partial count' : onlinePlayers === 0 ? 'none online' : 'current count'}</small></strong></div></div>
      <div className="overview-number"><span className="overview-icon"><HardDrive size={17} /></span><div><span>Managed servers</span><strong>{totalManaged === null || (partialInventory && !totalManaged) ? '—' : partialInventory ? '≈' + String(totalManaged) : pluralCount(totalManaged, currentLocale(), { en: ['instance', 'instances'], ru: ['сервер', 'сервера', 'серверов'] })}</strong></div></div>
      {isAdmin && (showLocal || !!selectedNode) && <div className="overview-number overview-machine-number"><span className="overview-icon"><Cpu size={17} /></span><div><span>{showLocal ? 'Local CPU' : <span data-no-translate>{selectedNode?.name} · CPU</span>}</span><strong>{formatPercent(displayedCpu)}<small>{liveCpu ? 'current' : displayedCpu !== null ? 'stale' : 'unavailable'}</small></strong></div><span className={`live-indicator ${liveCpu ? 'connected' : ''}`} aria-label={liveCpu ? t('Machine monitoring is current', 'Мониторинг компьютера обновляется') : t('Machine monitoring is unavailable', 'Мониторинг компьютера недоступен')} />
      </div>}
    </div>

    {isAdmin && controllerMode && selectedNode && <DashboardNodeResources key={selectedNode.id} node={selectedNode} reading={selectedReading} failed={telemetry.failed || inventory.failed} />}
    {isAdmin && localEnabled && showRemote && <DashboardRemoteHosts nodes={telemetry.nodes} failed={telemetry.failed || inventory.failed} inventory={remoteNodes} detailed={!showLocal} />}
    <div className={showLocal ? "dashboard-grid" : "page-stack-inner"}>
      {showLocal && <Card className="resource-card">
        <div className="card-heading-row"><div><div className="card-kicker"><Cpu size={15} /> Machine resource history</div><h2>Resource activity</h2></div>{!connected && <Badge tone="warn">{monitor.apiStatus === 'offline' ? 'Offline' : current?.status === 'stale' ? 'Stale' : 'Collecting'}</Badge>}</div>
        <div className="resource-card-body live-resource-body"><LiveResourceChart points={mergeResourcePoints(monitor.history?.points ?? [], monitor.livePoints, 24 * 60 * 60_000)} metric="cpuPercent" label="CPU utilization" timeZone={timeZone} bucketSeconds={monitor.history?.bucketSeconds} coveragePercent={monitor.history?.coveragePercent} rangeLabel="24h" /><div className="resource-breakdown"><div className="breakdown-title">Latest sample</div>
          <MachineMetricTrack label="CPU" value={sample?.cpuPercent ?? null} detail={sample?.coreCount ?? current?.host?.coreCount ? pluralCount(sample?.coreCount ?? current?.host?.coreCount ?? 0, currentLocale(), { en: ['core', 'cores'], ru: ['ядро', 'ядра', 'ядер'] }) : '—'} tone="accent" />
          <MachineMetricTrack label="Memory" value={sample?.memory.usedPercent ?? null} detail={`${formatBytes(sample?.memory.usedBytes ?? null)} / ${formatBytes(sample?.memory.totalBytes ?? null)}`} tone="blue" />
          <MachineMetricTrack label={primaryVolume?.name ?? 'Server storage'} value={primaryVolume?.usedPercent ?? null} detail={primaryVolume ? `${formatBytes(primaryVolume.usedBytes)} / ${formatBytes(primaryVolume.totalBytes)}` : 'Volume reading unavailable'} tone="amber" />
        </div></div>
        <div className="resource-card-foot"><span><span className="legend-dot accent" />CPU utilization</span><span><span className="legend-dot muted" />Actual sample times</span><span className="source-note"><HardDrive size={13} />{sample ? <>Sampled {formatTimestamp(sample.collectedAt, timeZone)}</> : 'Waiting for local API'}</span></div>
      </Card>}

      <Card className="fleet-card">
        <div className="card-heading-row"><div><div className="card-kicker"><Server size={15} /> Servers</div><h2>Server status</h2></div><Link className="text-link" to="/servers">View all <ArrowRight size={14} /></Link></div>
        {includeLocal && <div className="fleet-list">{serverLoading ? <div className="local-server-empty">Reading registered servers…</div> : serverError ? <div className="local-server-empty" role="status">{serverError} <button className="text-link" onClick={() => void loadServers()}>Retry</button></div> : registered.length ? registered.slice(0, 5).map((server) => <Link className="fleet-row" to={`/servers/${server.id}/overview`} key={server.id}>
          <span className="local-server-icon"><Server size={16} /></span>
          <span className="fleet-row-main"><strong data-no-translate>{server.name}</strong><small><SoftwareIdentity software={server.software} version={server.version} /> · {server.source === 'imported' ? 'read only' : 'managed'}</small></span>
          <span className="fleet-row-right"><Badge tone={server.runtimeStatus === 'running' ? 'good' : server.runtimeStatus === 'error' || server.runtimeStatus === 'crashed' ? 'danger' : 'neutral'}>{server.runtimeStatus === 'external/unmanaged' ? 'Unmanaged' : server.runtimeStatus ?? 'Unavailable'}</Badge><small>{server.portStatus === 'valid' ? <>Game port {server.port}</> : translateText(serverPortIssueText(server.portErrorCode) ?? 'Port unknown', currentLocale())}</small></span>
        </Link>) : <div className="local-server-empty">No servers registered on this computer.</div>}</div>}
        {showRemote && <DashboardRemoteServers inventory={remoteNodes} failed={inventory.failed} includeNodeName={showLocal || remoteNodes.length > 1} />}
        {isAdmin && (showLocal || (!inventory.failed && remoteNodes.some(n=>n.online))) && <button className="fleet-create" onClick={onCreate}><span className="fleet-create-plus"><Plus size={12} aria-hidden="true" /></span><span>{localEnabled && !remoteNodes.length ? 'Create a local server' : t('Create server','Создать сервер')}</span><ArrowUpRight size={14} /></button>}
      </Card>

      {(!localEnabled || selection === 'all' || showLocal) && <Card className="activity-card">
        <div className="card-heading-row"><div><div className="card-kicker"><Wifi size={15} /> {localEnabled ? 'Server activity' : t('Workspace activity','События панели')}</div><h2>Recent events</h2></div><Link className="text-link" to="/activity">Activity log <ArrowRight size={14} /></Link></div>
        {recentEvents.length ? <div className="activity-row-list">{recentEvents.map((event) => <div className="activity-row" key={event.id}><span className={`activity-marker ${event.outcome === 'failure' ? 'marker-warn' : event.outcome === 'success' ? 'marker-good' : ''}`} /><div><strong>{event.title}</strong><small>{!localEnabled && event.source !== 'audit' && <>{t('Archived local record','Архивная локальная запись')} · </>}{event.serverName ? <span data-no-translate>{event.serverName}</span> : event.category}</small></div><time>{new Intl.DateTimeFormat(currentLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(event.occurredAt))}</time></div>)}</div> : <div className="local-server-empty">No saved activity has been recorded yet.</div>}
      </Card>}

      {showLocal && <Card className="machine-card">
        <div className="card-heading-row"><div><div className="card-kicker"><HardDrive size={15} /> Host</div><h2>Local machine</h2></div><Link className="text-link" to="/machine/history"><CalendarDays size={14} /> History</Link></div>
        <div className="machine-card-body"><div className="machine-name"><span className="machine-icon"><Cpu size={20} /></span><div><strong data-no-translate>{current?.host?.hostname ?? 'Waiting for host details'}</strong><span>{current?.host ? <><span data-no-translate>{current.host.distro ?? current.host.platform}</span> · <span data-no-translate>{current.host.architecture}</span></> : monitor.error ?? 'Waiting for first sample'}</span></div>{!connected && <span className="machine-connection"><i />{current?.status === 'stale' ? 'Stale' : 'Unavailable'}</span>}</div>
          <div className="machine-specs"><div><span>Processor</span><strong data-no-translate>{current?.host?.cpuModel ?? 'Unavailable'}</strong></div><div><span>Memory total</span><strong data-no-translate={sample ? '' : undefined}>{formatBytes(sample?.memory.totalBytes ?? null)}</strong></div><div><span>Network</span><strong data-no-translate>{sample?.network.interface ?? 'Unavailable'}</strong></div></div>
          <Link to="/machine" className="machine-link">View machine overview <ArrowRight size={14} /></Link>
        </div>
      </Card>}
    </div>
    {showLocal && monitor.apiStatus === 'offline' && <div className="monitor-offline-banner" role="status"><span><Wifi size={16} /><strong>Machine readings are unavailable</strong></span><button className="button button-secondary" onClick={monitor.refreshNow}><RefreshCw size={14} /> Try again</button></div>}
  </div>
}

function MachineMetricTrack({ label, value, detail, tone }: { label: string; value: number | null; detail: string; tone: 'accent' | 'blue' | 'amber' }) {
  const displayedLabel = label === 'CPU' ? <span data-no-translate>{label}</span> : label === 'Memory' || label === 'Server storage' ? translateText(label, currentLocale()) : <span data-no-translate>{label}</span>
  const displayedDetail = translateText(detail, currentLocale())
  const detailNode = <span data-no-translate>{displayedDetail}</span>
  if (value === null) return <div className="metric-unavailable"><div className="metric-track-copy"><span>{displayedLabel}</span><strong>Unavailable</strong></div><p>{detailNode}</p></div>
  return <MetricTrack label={displayedLabel} value={Math.round(value)} detail={detailNode} tone={tone} />
}
