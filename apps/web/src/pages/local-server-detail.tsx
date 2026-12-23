import { ProcessExitFact } from '../components/process-exit-fact'
import { currentLocale } from '../i18n/catalog'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, ChevronRight, CircleCheck, FileText, PencilLine, RefreshCw, ScrollText, Shield } from 'lucide-react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import type { LocalServerSummary, ServerRuntime, ServerStatus, ServerPlayerAction, ServerAccessPermissions } from '@mmsmanager/shared'
import { confirmLocalServerStopped, getAuthoritativePlayers, getMyServerAccess, getServerRuntime, getServerStatus, sendPlayerAction, startLocalServer, stopLocalServer, restartLocalServer, removeLocalServer, updateServerMetadata } from '../api/servers'
import { ApiRequestError } from '../api/client'
import { translateText } from '../i18n/catalog'
import { serverPortIssueText } from '../lib/server-port'
import { useAuth } from '../state/use-auth'
import { playerOperations, useDelegatedAccess } from '../lib/use-delegated-access'
import { Badge, Button, Card, ComingSoon } from '../components/ui'
import { Workspace, WorkspaceHeader, WorkspaceTabs, WorkspaceOverview, WorkspaceSectionTitle, WorkspaceNotice, WorkspaceUnavailable, LifecycleActions, workspaceSections as tabs } from '../components/server-workspace'
import { WorkspaceHistory } from '../components/server-workspace-history'
import { PlayerWorkspace } from '../components/player-workspace'
import { ServerRemovalCard } from '../components/server-removal-card'
import { ServerNameDialog } from '../components/server-name-dialog'
import { SoftwareIdentity } from '../components/software-identity'

import { ChunkBoundary } from '../components/chunk-boundary'
import { lazyChunk } from '../lib/load-chunk'
import { LockedDetail } from './server-locked'
import { statusLabel } from './server-status-label'

const LocalWorlds = lazyChunk(() => import('./local-worlds').then((m) => ({ default: m.LocalWorlds })))
const LocalServerSoftware = lazyChunk(() => import('./local-server-software').then((m) => ({ default: m.LocalServerSoftware })))
const LocalConsole = lazyChunk(() => import('./local-server-console').then((m) => ({ default: m.LocalConsole })))
const LocalLogs = lazyChunk(() => import('./local-server-console').then((m) => ({ default: m.LocalLogs })))
const LocalFiles = lazyChunk(() => import('./local-server-files').then((m) => ({ default: m.LocalFiles })))
const LocalMods = lazyChunk(() => import('./local-server-mods').then((m) => ({ default: m.LocalMods })))
const LocalAccessPolicy = lazyChunk(() => import('./local-server-access').then((m) => ({ default: m.LocalAccessPolicy })))
const LocalServerBackups = lazyChunk(() => import('./local-server-backups').then((m) => ({ default: m.LocalServerBackups })))
const LocalServerRuntime = lazyChunk(() => import('./local-server-runtime').then((m) => ({ default: m.LocalServerRuntime })))
const LocalServerAutomation = lazyChunk(() => import('./local-server-automation').then((m) => ({ default: m.LocalServerAutomation })))
const ScheduleProposals = lazyChunk(() => import('../components/delegated-schedules').then(m => ({ default: m.DelegatedSchedules })))
const ServerPropertiesEditor = lazyChunk(() => import('./server-properties-editor').then((m) => ({ default: m.ServerPropertiesEditor })))

export function LocalServerDetail({ server }: { server: LocalServerSummary }) {
  const location = useLocation()
  const { snapshot } = useAuth()
  const isAdmin = snapshot?.user.role === 'administrator'
  const delegation = useDelegatedAccess(server.id, undefined, isAdmin, Boolean(snapshot))
  const section = location.pathname.split('/')[3] || 'overview'
  const active = tabs.find((tab) => tab.id === section) ?? tabs[0]!
  const [runtime, setRuntime] = useState<ServerRuntime | null>(null)
  const [statusSample, setStatusSample] = useState<ServerStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [displayName, setDisplayName] = useState(server.name)
  const [nameDialogOpen, setNameDialogOpen] = useState(false)
  const [permissions, setPermissions] = useState<ServerAccessPermissions | null>(null)
  const [accessDenied, setAccessDenied] = useState(false)
  const [accessError, setAccessError] = useState<string | null>(null)

  useEffect(() => { setDisplayName(server.name) }, [server.id, server.name])

  useEffect(() => {
    let active = true
    const refreshAccess = async () => {
      try {
        const result = await getMyServerAccess(server.id)
        if (active) { setPermissions(result.permissions); setAccessDenied(false); setAccessError(null) }
      } catch (issue) {
        if (!active) return
        if (issue instanceof ApiRequestError && (issue.status === 403 || issue.status === 404)) {
          setPermissions(null); setAccessDenied(true); setAccessError(null)
        } else setAccessError(accessText('Server permissions could not be refreshed.'))
      }
    }
    void refreshAccess()
    const timer = window.setInterval(() => void refreshAccess(), 5_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [server.id])

  const runtimeRequest = useRef(0)
  const refreshRuntime = useCallback(async (signal?: AbortSignal) => {
    const id = ++runtimeRequest.current
    try {
      const reading = await getServerRuntime(server.id, signal)
      if (id !== runtimeRequest.current || signal?.aborted) return
      setRuntime(reading)
      setRuntimeError(null)
    } catch (error) {
      if (id !== runtimeRequest.current || signal?.aborted) return
      setRuntime(null)
      setRuntimeError(error instanceof Error ? error.message : 'Runtime status is unavailable.')
    }
  }, [server.id])

  const runtimePollMs = section === 'overview' ? 1_000 : 2_500
  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    const poll = async () => {
      await refreshRuntime(controller.signal)
      if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), runtimePollMs)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [refreshRuntime, runtimePollMs])
  useEffect(() => {
    let active = true
    const refresh = () => { void getServerStatus(server.id).then((value) => {
      if (active) { setStatusSample(value); setStatusError(null) }
    }).catch((error: unknown) => {
      if (active) setStatusError(error instanceof Error ? error.message : 'The local status query failed.')
    }) }
    refresh()
    const timer = window.setInterval(refresh, 15_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [server.id])

  async function runAction(action: 'start' | 'stop' | 'confirm' | 'restart') {
    if (action === 'restart' && !window.confirm('Restart this panel-owned process? MMSManager will wait for graceful exit, then start it and wait up to 90 seconds for readiness. It will not force-kill the process.')) return
    setBusy(true)
    setActionError(null)
    try {
      const next = action === 'start' ? await startLocalServer(server.id)
        : action === 'stop' ? await stopLocalServer(server.id)
          : action === 'confirm' ? await confirmLocalServerStopped(server.id)
            : await restartLocalServer(server.id)
      setRuntime(next)
      window.dispatchEvent(new Event('mmsmanager:server-lifecycle'))
      if (action === 'restart') window.dispatchEvent(new Event('mmsmanager:server-restarted'))
      await refreshRuntime()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The server action could not be completed.')
      await refreshRuntime()
    } finally { setBusy(false) }
  }

  const status = runtime?.status ?? server.runtimeStatus ?? 'unavailable'
  const statusTone = status === 'running' ? 'good' : status === 'crashed' || status === 'error' ? 'danger' : status === 'external/unmanaged' ? 'warn' : 'neutral'
  const isManaged = server.source === 'created' && server.managed
  const hasPermission = (capability: keyof ServerAccessPermissions) => isAdmin || permissions?.[capability] === true
  const canStartState = isManaged && ['stopped', 'crashed', 'error'].includes(status)
  const nativeLoader = server.software === 'forge' || server.software === 'neoforge'
  const startBlockReason = !hasPermission('startServer') ? 'Start permission has not been granted.'
    : runtime?.maintenancePending ? 'Start is blocked by server maintenance or required recovery.'
      : server.portStatus!=='valid' ? serverPortIssueText(server.portErrorCode) ?? 'The configured game port is unavailable'
      : server.eula !== 'accepted' ? 'EULA acceptance is required'
      : !server.javaMajor ? 'A verified Java runtime is required to start this server.'
        : !nativeLoader && !server.jarName ? 'The registered server JAR is missing.'
          : null
  const canStart = canStartState && startBlockReason === null
  const canStopState = isManaged && ['running', 'starting'].includes(status)
  const canStop = hasPermission('stopServer') && canStopState
  const canRestart = hasPermission('restartServer') && isManaged && status === 'running'
  const canConfirmStopped = isAdmin && isManaged && status === 'external/unmanaged'
  const canReadConsole = delegation.allows('console.read', hasPermission('viewLogs')) && isManaged && ['starting', 'running', 'stopping'].includes(status)
  const canReadPlayers = delegation.allows('players.view', hasPermission('viewPlayers')) && isManaged && status === 'running' && runtime?.ready === true
  const playerActions = (Object.keys(playerOperations) as ServerPlayerAction[]).filter(action => delegation.allows(playerOperations[action], hasPermission('moderatePlayers')))
  const canRename = delegation.allows('server.rename')
  const canUnregister = delegation.allows('registration.unregister')
  const canPurgeServer = delegation.allows('server.delete')
  const canProposeSchedule = (['schedule.create','schedule.edit','schedule.delete'] as const).some(id => delegation.allows(id))
  const canReadSchedule = delegation.allows('schedule.view')
  const canViewLogs = delegation.allows('logs.view', hasPermission('viewLogs'))
  const sectionCapability: Partial<Record<string, keyof ServerAccessPermissions>> = {
    overview: 'viewServer', console: 'viewLogs', logs: 'viewLogs', players: 'viewPlayers', mods: 'viewMods',
    files: 'viewFiles', properties: 'viewSettings', worlds: 'viewWorlds', backups: 'viewBackups',
  }
  if (accessDenied) return <div className="page-stack"><Card className="section-unavailable"><div className="local-console-empty"><Shield size={20} /><strong>{accessText('Server access was removed')}</strong><span>{accessText('This server is no longer available to your account.')}</span><Link to="/servers" className="text-link">{accessText('Return to servers')}</Link></div></Card></div>
  const tabItems = tabs.map(tab => {
    const { id } = tab
    const permission = sectionCapability[id]
    const reason = permission && !hasPermission(permission) ? 'This server permission has not been granted.'
      : id === 'console' && !canReadConsole ? 'Available during a panel-owned process session.'
      : id === 'players' && !canReadPlayers ? 'Available while a panel-owned server is ready.'
      : ((id === 'danger-zone' && !canUnregister && !canPurgeServer) || id === 'software' && !delegation.allows('software.view') || id === 'runtime' && !delegation.allows('software.view') || id === 'automation' && !canReadSchedule && !canProposeSchedule) && !isAdmin ? 'Administrator access required' : null
    return { ...tab, disabledReason: reason ? accessText(reason) : undefined }
  })
  const startReason = startBlockReason ? accessText(startBlockReason) : undefined
  return <Workspace provider="local">
    <WorkspaceHeader name={displayName} badge={<Badge tone={statusTone}>{statusLabel(status)}</Badge>}
      identity={server.software === 'unknown' ? accessText('Unknown') : <SoftwareIdentity software={server.software} version={server.version} />}
      port={server.portStatus === 'valid' ? <>{accessText('Game port')} <span data-no-translate>{server.port}</span></> : accessText(serverPortIssueText(server.portErrorCode) ?? 'No game port detected')}
      actions={<>
        {canRename && <Button kind="quiet" icon={PencilLine} onClick={() => setNameDialogOpen(true)}>Edit name</Button>}
        <LifecycleActions startReason={startReason}
          start={isManaged && canStartState ? { label: accessText('Start server'), disabled: !canStart || busy, title: startReason, run: () => void runAction('start') } : undefined}
          stop={canStopState ? { label: accessText('Stop server'), disabled: !canStop || busy, title: !hasPermission('stopServer') ? accessText('Stop permission has not been granted.') : undefined, run: () => void runAction('stop') } : undefined}
          extra={canConfirmStopped && <Button icon={CircleCheck} disabled={busy} onClick={() => void runAction('confirm')}>Confirm it has stopped</Button>}
          restart={isManaged ? { label: accessText(busy && status === 'running' ? 'Restarting…' : 'Restart'), disabled: !canRestart || busy, title: status === 'running' && !hasPermission('restartServer') ? accessText('Restart permission has not been granted.') : undefined, run: () => void runAction('restart') } : undefined} />
      </>} />
    <WorkspaceTabs tabs={tabItems} section={section} base={`/servers/${server.id}`} label={accessText(`${displayName} pages`)} />
    <WorkspaceSectionTitle name={displayName} label={accessText(active.label)} title={accessText(sectionTitle(section))} />
    {(runtimeError || actionError || accessError) && <div className="local-runtime-alert" role="status"><AlertTriangle size={16} /><span>{actionError ?? runtimeError ?? accessText('Server permissions could not be refreshed.')}</span><Button icon={RefreshCw} onClick={() => { void refreshRuntime(); void getMyServerAccess(server.id).then((result) => setPermissions(result.permissions)).catch(() => undefined) }}>Retry</Button></div>}
    {runtime?.errorMessage && <WorkspaceNotice>{runtime.errorMessage}</WorkspaceNotice>}
    {server.portStatus !== 'valid' && <WorkspaceNotice alert>{accessText(serverPortIssueText(server.portErrorCode) ?? 'The configured game port is unavailable')}</WorkspaceNotice>}
    {runtime?.restartRequired && <div className="local-restart-banner" role="status"><RefreshCw size={16} /><span><strong>Restart required</strong><small>{runtime.processPort !== null && runtime.processPort !== runtime.configuredPort ? translateText('Configured port differs from the port used by the running process.', currentLocale()) : runtime.processPort === null ? translateText('The active process port is unknown. Restart the server so MMSManager can track the port it uses.', currentLocale()) : translateText('Server properties changed while this process was running. The new values take effect after the next start.', currentLocale())}</small>{runtime.processPort !== null && <small>{translateText('Configured port', currentLocale())}: <span data-no-translate>{runtime.configuredPort ?? '—'}</span> · {translateText('Process port', currentLocale())}: <span data-no-translate>{runtime.processPort}</span></small>}</span></div>}
    <ChunkBoundary resetKey={section}>
    {section === 'overview' && hasPermission('viewServer') && <>
      <LocalOverview server={server} runtime={runtime} runtimeError={runtimeError !== null} statusSample={statusSample} />
      {delegation.allows('statistics.view') && isManaged && <WorkspaceHistory node="local" serverId={server.id} />}
    </>}
    {section === 'players' && (canReadPlayers
      ? <LocalPlayers serverId={server.id} canView={hasPermission('viewPlayers')} canAct={playerActions.length > 0 && canReadPlayers} allowedActions={playerActions} statusSample={statusSample} error={statusError} />
      : <SectionUnavailable title={isAdmin ? 'Players unavailable' : 'Administrator access required'} text={isAdmin ? 'Player names and moderation actions are available while a panel-owned server is ready.' : 'Player names and moderation actions require an administrator.'} />)}
    {section === 'mods' && hasPermission('viewMods') && <LocalMods serverId={server.id} software={server.software} managed={isManaged} canManage={isAdmin} delegated={{
          upload: delegation.allows('extensions.upload'), replace: delegation.allows('extensions.replace'), enable: delegation.allows('extensions.enable'),
          disable: delegation.allows('extensions.disable'), remove: delegation.allows('extensions.delete'),
        }} runtimeStatus={status} />}
    {section === 'console' && (canReadConsole
      ? <LocalConsole serverId={server.id} runtime={runtime} canSendCommands={delegation.allows('console.send', hasPermission('sendConsoleCommands'))} />
      : <SectionUnavailable title="Console unavailable" text="The live console requires an active panel-owned process session. Historical process output remains available in Logs." logsHref={`/servers/${server.id}/logs`} />)}
    {section === 'logs' && canViewLogs && <LocalLogs serverId={server.id} runtimeStatus={status} canDownload={delegation.allows('logs.download')} />}
    {section === 'properties' && hasPermission('viewSettings') && <ServerPropertiesEditor serverId={server.id} managed={isManaged} runtimeStatus={runtime?.status ?? 'unavailable'} serverPort={server.port} processPort={runtime?.processPort ?? null} canEdit={hasPermission('manageSettings')} canEditAdvanced={delegation.allows('properties.advanced')} canRestore={isAdmin} />}
    {section === 'files' && hasPermission('viewFiles') && <LocalFiles serverId={server.id} serverName={displayName} managed={isManaged} isAdmin={isAdmin} runtimeStatus={status} canManage={isAdmin} canViewSettings={hasPermission('viewSettings')} delegated={{
          create: delegation.allows('files.create'), upload: delegation.allows('files.upload'), rename: delegation.allows('files.rename'),
          delete: delegation.allows('files.delete'), download: delegation.allows('files.download', hasPermission('viewFiles')), edit: delegation.allows('files.edit'), fullScope: delegation.allows('files.fullScope'),
        }} />}
    {section === 'worlds' && hasPermission('viewWorlds') && <ChunkBoundary><LocalWorlds serverId={server.id} managed={isManaged} isAdmin={isAdmin} delegated={{manage:delegation.allows('worlds.manage'),trash:delegation.allows('worlds.trash'),restore:delegation.allows('worlds.restore'),purge:delegation.allows('worlds.purge')}} runtimeStatus={status} /></ChunkBoundary>}
    {section === 'backups' && hasPermission('viewBackups') && <LocalServerBackups serverId={server.id} serverName={server.name} managed={isManaged} canView={hasPermission('viewBackups')} canCreate={hasPermission('createBackups')} canDownload={delegation.allows('backups.download')} canRestore={delegation.allows('backups.restore')} canDelete={delegation.allows('backups.delete')} isAdmin={isAdmin} runtimeStatus={status} />}
    {section === 'runtime' && <LocalServerRuntime serverId={server.id} managed={isManaged} isAdmin={isAdmin} delegated={{
      view: delegation.allows('software.view'), java: delegation.allows('java.select'), memory: delegation.allows('ram.edit'), jvm: delegation.allows('jvm.edit'),
    }} />}
    {section === 'software' && (delegation.allows('software.view') ? <LocalServerSoftware server={server} stopped={status === 'stopped'} managed={isManaged} administrator={isAdmin} canUpdate={delegation.allows('software.update')} /> : <LockedDetail title="Administrator access required" text="Server software management is available only to Administrators." />)}
    {section === 'automation' && <div className="page-stack">
      {canReadSchedule && <LocalServerAutomation serverId={server.id} managed={isManaged} isAdmin={isAdmin} canView={canReadSchedule} />}
      {(isAdmin || canProposeSchedule) && <ScheduleProposals server={server.id} administrator={isAdmin} allowed={delegation.allows} />}
    </div>}
    {section === 'access' && <LocalAccessPolicy server={{ ...server, name: displayName }} isAdmin={isAdmin} selfPermissions={permissions} accessError={accessError} />}
    {section === 'danger-zone' && ((isAdmin || canUnregister || canPurgeServer)
      ? <div className="danger-zone-stack"><p className="danger-zone-note">{translateText('Server file export and removal controls are available only to workspace administrators.', currentLocale())}</p><LocalServerRemovalCard server={{ ...server, name: displayName }} canUnregister={canUnregister} canDelete={canPurgeServer} /></div>
      : <LockedDetail title="Administrator access required" text="Server file export and removal are available only to Administrators." />)}
    {sectionCapability[section] && !hasPermission(sectionCapability[section]!) && <LockedDetail title={accessText('Access not granted')} text={accessText('Ask an Administrator to grant this server permission.')} />}
    {!['overview', 'console', 'logs', 'properties', 'players', 'mods', 'files', 'worlds', 'backups', 'runtime', 'software', 'automation', 'access', 'danger-zone'].includes(section) && <ComingSoonDetail section={section} serverName={server.name} />}
    </ChunkBoundary>
    {nameDialogOpen && canRename && <ServerNameDialog name={displayName} close={() => setNameDialogOpen(false)} save={async (name) => {
      const updated = await updateServerMetadata(server.id, { name })
      setDisplayName(updated.name)
    }} />}
  </Workspace>
}

function sectionTitle(section: string) {
  return tabs.find(tab => tab.id === section)?.title ?? 'Server overview'
}

function duration(seconds: number | null) {
  if (seconds === null) return '—'
  const value = Math.floor(seconds)
  return `${Math.floor(value / 3600)}h ${Math.floor(value % 3600 / 60)}m`
}
function bytes(value: number | null) {
  if (value === null) return 'Unavailable'
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function LocalOverview({ server, runtime, runtimeError, statusSample }: { server: LocalServerSummary; runtime: ServerRuntime | null; runtimeError: boolean; statusSample: ServerStatus | null }) {
  const language = currentLocale()
  const t = (text: string) => translateText(text, language)
  const missingRuntime = t(runtimeError ? 'Unavailable' : 'Loading')
  const warmup = runtime?.cpuSampleState === 'warming'
  const cpu = runtime?.cpuPercent
  const exit = runtime?.lastExitCode ?? t(!runtime ? (runtimeError ? 'Unavailable' : 'Loading') : runtime.lastExitStatus === 'none' ? 'No recorded exit' : 'Exit code unavailable')
  return <WorkspaceOverview
    metrics={[
      { label: 'Players online', value: statusSample?.state === 'reachable' ? statusSample.playersOnline : t('Unavailable'), hint: t(statusSample?.state === 'reachable' ? 'Local status ping · count only' : 'No current local status response') },
      { label: 'Process memory', value: t(bytes(runtime?.memoryRssBytes ?? null)), hint: t('Resident memory from this child process') },
      { label: 'Uptime', value: duration(runtime?.uptimeSeconds ?? null), hint: !runtime ? missingRuntime : runtime.startedAt ? <>{t('Started')} <span data-no-translate>{new Date(runtime.startedAt).toLocaleString(language)}</span></> : t('No running process') },
      { label: 'Java runtime', value: server.javaMajor ? <span data-no-translate>Java {server.javaMajor}</span> : t('Not configured'), hint: t('Minecraft server process only') },
    ]}
    instanceDescription={t('Registered local server information.')}
    facts={<><div><span>Software</span><strong>{server.software === 'unknown' ? 'Unknown' : <SoftwareIdentity software={server.software} version={server.version} />}</strong></div>
        <div><span>{translateText('Configured port', currentLocale())}</span><strong>{server.portStatus === 'valid' ? server.port : translateText(serverPortIssueText(server.portErrorCode) ?? 'Not detected', currentLocale())}</strong></div>
        {runtime && ['starting', 'running', 'stopping', 'external/unmanaged'].includes(runtime.status) && <div><span>{translateText('Process port', currentLocale())}</span><strong>{runtime.processPort ?? translateText('Unavailable', currentLocale())}</strong></div>}
        <div><span>Memory allocation</span><strong><span data-no-translate>{server.minMemoryMb}–{server.maxMemoryMb}</span> MB</strong></div>
        <div><span>EULA</span><strong>{server.eula === 'accepted' ? 'Accepted' : server.eula === 'not-accepted' ? 'Not accepted' : 'Unknown'}</strong></div>
        <div><span>{t('Server provider')}</span><strong>{server.providerId === 'local' ? t('Local host') : server.providerId}</strong></div>
        <div><span>Management</span><strong>{server.managed && server.source === 'created' ? 'Panel managed' : 'Read only'}</strong></div>
        <div><span>Process state</span><strong>{runtime ? statusLabel(runtime.status) : missingRuntime}</strong></div></>}
    processTitle={t('Local process')} processDescription={t('Runtime values are separate from machine-wide telemetry.')}
    active={runtime?.status === 'running'} state={runtime ? t(statusLabel(runtime.status)) : missingRuntime}
    detail={!runtime ? missingRuntime : t(runtime.ready ? 'Minecraft reported readiness in its output.' : runtime.status === 'starting' ? 'Waiting for the Minecraft readiness line.' : 'No panel-owned ready process.')}
    processFacts={<><div><span>{t('Process CPU')}</span><strong>{cpu == null ? t(!runtime && !runtimeError ? 'Loading' : warmup ? 'Sampling' : 'Unavailable') : `${cpu.toLocaleString(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`}</strong><small>{t(warmup ? 'Waiting for a second CPU sample.' : 'Share of total CPU capacity across all host cores.')}</small></div><div><span>{t('Last exit code')}</span><strong>{exit}</strong></div><ProcessExitFact value={runtime?.lastExit}/></>} />

}

function LocalServerRemovalCard({ server, canUnregister, canDelete }: { server: LocalServerSummary;canUnregister:boolean;canDelete:boolean }) {
  const navigate=useNavigate()
  return <ServerRemovalCard name={server.name} canUnregister={canUnregister} canDelete={canDelete} imported={server.source==='imported'||!server.managed} backupsHref={`/servers/${server.id}/backups`}
    onDone={()=>navigate('/servers')} remove={async(mode,confirmation)=>{
      const operation=await removeLocalServer(server.id,{mode,confirmation})
      if (operation.state === 'failed' || operation.state === 'recovery-required')
        throw new Error(operation.errorMessage ?? 'The operation needs recovery. The server files were preserved.')
    }}/>
}

function LocalPlayers({ serverId, canView, canAct, allowedActions, statusSample, error }: { serverId: string; canView: boolean; canAct: boolean; allowedActions?: ServerPlayerAction[]; statusSample: ServerStatus | null; error: string | null }) {
  const load = useCallback((signal?: AbortSignal) => getAuthoritativePlayers(serverId, signal), [serverId])
  const submit = useCallback((action: ServerPlayerAction, target: string | null) => sendPlayerAction(serverId, action, target), [serverId])
  return <PlayerWorkspace canView={canView} canAct={canAct} allowedActions={allowedActions} load={load} submit={submit} error={error}
    description="Status ping counts and, for administrators, a fresh list from an owned process."
    facts={() => <><div><span>Online count</span><strong>{statusSample?.state === 'reachable' ? statusSample.playersOnline : 'Unavailable'}</strong></div><div><span>Maximum slots</span><strong>{statusSample?.state === 'reachable' ? statusSample.playersMax : 'Unavailable'}</strong></div><div><span>{translateText('Configured port', currentLocale())}</span><strong>{statusSample?.configuredPort ?? translateText(serverPortIssueText(statusSample?.portErrorCode) ?? 'Unavailable', currentLocale())}</strong></div><div><span>{translateText('Process port', currentLocale())}</span><strong>{statusSample?.processPort ?? translateText('Not running', currentLocale())}</strong></div><div><span>Count source</span><strong>Local status ping</strong></div><div><span>Checked</span><strong>{statusSample ? new Date(statusSample.checkedAt).toLocaleString(currentLocale()) : 'Waiting for response'}</strong></div></>} />
}

function SectionUnavailable({ title, text, logsHref }: { title: string; text: string; logsHref?: string }) {
  return <WorkspaceUnavailable title={title} text={text}>{logsHref && <Link to={logsHref} className="text-link"><ScrollText size={14} /> View process history</Link>}</WorkspaceUnavailable>
}

function ComingSoonDetail({ section, serverName }: { section: string; serverName: string }) {
  const item = tabs.find((tab) => tab.id === section)
  const Icon = item?.icon ?? FileText
  return <div className="preview-section-layout"><Card className="preview-section-card"><div className="preview-section-header"><span className="preview-section-icon"><Icon size={20} /></span><div><h3>{sectionTitle(section)}</h3><p>This section is not available yet.</p></div><ComingSoon /></div><div className="preview-section-footer"><span>{serverName}</span><Link to="/servers">All servers <ChevronRight size={14} /></Link></div></Card></div>
}

function accessText(value: string) { return translateText(value, currentLocale()) }
