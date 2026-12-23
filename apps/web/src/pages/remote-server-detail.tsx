import {ApiRequestError} from '../api/client'
import {installPortText,portFailure} from '../lib/install-port'
import { observationDeadline } from '../lib/observation-deadline'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Network, PencilLine, RefreshCw, Terminal } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { getRemoteConsole, isRemoteIdentifier, requestRemoteCommand, type RemoteCommand, type RemoteCommandInput, type RemoteConsoleLine } from '../api/remote-servers'
import { ChunkBoundary } from '../components/chunk-boundary'
import { lazyChunk } from '../lib/load-chunk'
import { Badge, Button, Card, Field, PageHeading } from '../components/ui'
import { ConsoleRows } from '../components/console-rows'
import { RemoteReceiptNotice, RemoteStateBadge } from '../components/remote-server-ui'
import { useRemoteTelemetry } from '../state/use-remote-telemetry'
import { RemoteServerOverview } from '../components/remote-server-overview'
import { Workspace, WorkspaceHeader, WorkspaceTabs, WorkspaceUnavailable, WorkspaceNotice, WorkspaceSectionTitle, LifecycleActions, workspaceSections } from '../components/server-workspace'
import { remoteWorkspaceCapabilities } from '../lib/remote-workspace-capabilities'
import { useUiPreferences } from '../i18n/locale-context'
import { useAuth } from '../state/use-auth'
import { ServerNameDialog } from '../components/server-name-dialog'
import type { ServerPlayerAction } from '@mmsmanager/shared'
import { playerOperations, useDelegatedAccess } from '../lib/use-delegated-access'
import type { RemotePermission } from '../api/remote-access'
import { renameRemoteServer } from '../api/remote-lifecycle'
import { translateText } from '../i18n/catalog'
import { WorkspaceConsoleToolbar } from '../components/workspace-console-toolbar'
import { SoftwareIdentity } from '../components/software-identity'
import { pendingRemote, useRemoteReceipt, useRuntimeNodes, useRemoteText } from '../lib/use-remote-servers'

const WorkspaceAccess=lazyChunk(()=>import('./local-server-access').then(m=>({default:m.LocalAccessPolicy})))
const WorkspaceDanger=lazyChunk(()=>import('./remote-lifecycle').then(m=>({default:m.RemoteDangerZone})))
const WorkspaceRuntime=lazyChunk(()=>import('./local-server-runtime').then(m=>({default:m.LocalServerRuntime})))
const ScheduleProposals=lazyChunk(()=>import('../components/delegated-schedules').then(m=>({default:m.DelegatedSchedules})))
const WorkspaceSoftware=lazyChunk(()=>import('./local-server-software').then(m=>({default:m.LocalServerSoftware})))
const WorkspaceConsole=lazyChunk(()=>import('./local-server-console').then(m=>({default:m.LocalConsole})))
const WorkspaceLogs=lazyChunk(()=>import('./local-server-console').then(m=>({default:m.LocalLogs})))
const RemotePlayers=lazyChunk(()=>import('../components/remote-players').then(m=>({default:m.RemotePlayers})))
const ManagedFiles = lazyChunk(() => import('./local-server-files').then((m) => ({ default: m.LocalFiles })))
const ManagedProperties = lazyChunk(() => import('./server-properties-editor').then((m) => ({ default: m.ServerPropertiesEditor })))
const ManagedMods = lazyChunk(() => import('./local-server-mods').then((m) => ({ default: m.LocalMods })))
const RemoteServerData = lazyChunk(() => import('./remote-server-data').then((m) => ({ default: m.RemoteServerData })))

export function RemoteServerDetailPage() {
  const { nodeId, serverId, section } = useParams()
  if (!isRemoteIdentifier(nodeId) || !isRemoteIdentifier(serverId)) return <InvalidRemote />
  return <RemoteDetail key={nodeId+':'+serverId} nodeId={nodeId} serverId={serverId} section={section ?? 'overview'} />
}

function InvalidRemote() {
  const t=useRemoteText()
  return <PageHeading title={t('Remote server unavailable','Удалённый сервер недоступен')} />
}

function RemoteDetail({nodeId,serverId,section}: {nodeId:string;serverId:string;section:string}) {
  const t=useRemoteText()
  const { language } = useUiPreferences()
  const isAdmin=useAuth().snapshot?.user.role==='administrator'
  const tr = (text: string) => translateText(text, language)
  const {nodes,failed,loading,refresh} = useRuntimeNodes()
  const node=nodes.find(n=>n.id===nodeId)
  const server=node?.servers.find(s=>s.id===serverId)??node?.retained?.find(s=>s.id===serverId)
  const permitted=(key:RemotePermission)=>isAdmin||server?.permissions?.[key]===true
  const delegation=useDelegatedAccess(serverId, nodeId, isAdmin, !!server)
  const canReadLogs=delegation.allows('console.read', permitted('viewLogs'))
  const canReadHistoryLogs=delegation.allows('logs.view', permitted('viewLogs'))
  const canDownloadLogs=delegation.allows('logs.download', permitted('viewLogs'))
  const canRename=delegation.allows('server.rename')
  const canUnregister=delegation.allows('registration.unregister')
  const canPurgeServer=delegation.allows('server.delete')
  const canRestoreRegistry=delegation.allows('registration.restore')
  const canOpenDanger=isAdmin||canUnregister||canPurgeServer||canRestoreRegistry
  const canProposeSchedule=(['schedule.create','schedule.edit','schedule.delete'] as const).some(id=>delegation.allows(id))
  const playerActions=(Object.keys(playerOperations) as ServerPlayerAction[]).filter(action => delegation.allows(playerOperations[action], permitted('moderatePlayers') && !['op','deop'].includes(action)))
  const canSendRaw=delegation.allows('console.send') && server?.lifecycleState!=='retained' && server?.lifecycleState!=='deleting' && server?.lifecycleState!=='deleted' && server?.lifecycleState!=='ambiguous'
  const renameAvailable=!!node?.lifecycleOnline&&canRename
  const [rename,setRename]=useState(false)
  const [confirmedName,setConfirmedName]=useState<string|null>(null)
  useEffect(()=>{ if(confirmedName===server?.name)setConfirmedName(null) },[server?.name,confirmedName])
  const label=confirmedName??server?.name
  const extensionSection = section === 'files' || section === 'properties' || section === 'mods' || section === 'plugins'
  const dataSection = ['worlds', 'backups', 'automation'].includes(section)
  const capabilities = remoteWorkspaceCapabilities(node, server, failed)
  const { online, managed } = capabilities
  const workspace=!!node?.workspaceOnline&&online&&managed
  const modern=workspace || node?.workspaceSupported===true
  // Only a confirmed running process may expose live tabs. The agent has no
  // separate ready flag; starting and stopping remain observable via Logs.
  const liveAvailable=online && server?.state==='running' && (!server.lifecycleState || server.lifecycleState==='active') && (!modern || workspace)
  const consoleActive = section === 'console' && liveAvailable
  const liveDisabledReason=liveAvailable ? undefined : !online
    ? t('Live controls are unavailable while the node is offline.', 'Узел не в сети: текущая консоль и игроки недоступны.')
    : server?.state !== 'running'
      ? t('Available when the Minecraft server is running.', 'Доступно, когда сервер Minecraft запущен.')
      : t('The live connection to the server is unavailable.', 'Нет связи с запущенным сервером.')
  const [receiptInput,setReceiptInput]=useState(false)
  const telemetry = useRemoteTelemetry(Boolean(server) && permitted('viewStatistics') && section === 'overview', nodeId)
  const status = online ? server?.state ?? 'unavailable' : 'unavailable'
  const [receipt,setReceipt]=useState<RemoteCommand|null>(null)
  const [sending,setSending]=useState(false)
  const [error,setError]=useState<string|null>(null)
  const lost=useRemoteReceipt(nodeId,receipt,setReceipt)
  const [command,setCommand]=useState('')
  const [lines,setLines]=useState<RemoteConsoleLine[]>([])
  const [consoleConnection, setConsoleConnection] = useState<'loading' | 'live' | 'lost'>('loading')
  const known = Boolean(server)
  const consoleLive = online && consoleConnection === 'live'
  const [gap,setGap]=useState(false)
  const cursor=useRef(0)
  const consoleViewport=useRef<HTMLDivElement>(null)
  const follow=useRef(true)
  useEffect(()=>{
    const element=consoleViewport.current
    if(element&&follow.current)element.scrollTop=element.scrollHeight
  },[consoleActive,lines])
  useEffect(()=>{
    setConsoleConnection('loading')
    if (!canReadLogs || !liveAvailable) { setLines([]); cursor.current=0; setGap(false); return }
    if (modern || !consoleActive || !online || !known) return
    const controller=new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll=async()=>{
      try{
        const result=await getRemoteConsole(nodeId,serverId,cursor.current,observationDeadline(controller.signal))
        if(controller.signal.aborted)return
        setConsoleConnection(result.online ? 'live' : 'lost')
        if(result.gap)setGap(true)
        const added=result.lines.filter(line=>line.seq>cursor.current)
        if(added.length){cursor.current=Math.max(...added.map(line=>line.seq));setLines(previous=>[...previous,...added].slice(-300))}
      }catch{if(!controller.signal.aborted)setConsoleConnection('lost')}
      if(!controller.signal.aborted)timer=setTimeout(()=>void poll(),1000)
    }
    void poll()
    return()=>{controller.abort();clearTimeout(timer)}
  },[nodeId,serverId,consoleActive,online,known,modern,canReadLogs,liveAvailable])
  const uncertain=receipt?.status==='unknown'||receipt?.status==='expired'
  const allowed=online&&(!server?.lifecycleState||server.lifecycleState==='active')&&server?.managed&&!sending&&!pendingRemote(receipt)&&!error&&!uncertain
  const send=async(input:RemoteCommandInput)=>{
    if (!allowed) return
    if (input.type==='minecraft'||input.type==='console') { if(!canSendRaw || !liveAvailable)return }
    else if (input.type==='start'||input.type==='stop'||input.type==='restart') {
      if(!permitted(({start:'startServer',stop:'stopServer',restart:'restartServer'} as const)[input.type]))return
    } else return
    if (input.type === 'restart' && !window.confirm(t(`Restart “${server?.name}” on ${node?.name}?`, `Перезапустить «${server?.name}» на узле «${node?.name}»?`))) return
    setSending(true);setError(null);setReceipt(null)
    try { setReceipt(await requestRemoteCommand(nodeId,input)); setReceiptInput(input.type==='minecraft'||input.type==='console'); if(input.type==='console')setCommand('') }
    catch (issue) {
      const answered=issue instanceof ApiRequestError&&issue.status>=400&&issue.status<500
      const portCode=answered?portFailure(issue.code):undefined
      setError(portCode?installPortText(portCode,String(server?.port??''),nodeId,t):answered?issue.message:
        t('The panel did not confirm submission. Check the current server state before retrying.','Панель не подтвердила приём команды. Проверьте состояние сервера перед повтором.'))
    } finally {setSending(false)}
  }
  const submit=(e:FormEvent)=>{
    e.preventDefault()
    const value=command.trim()
    if(canSendRaw&&allowed&&consoleLive&&server?.state==='running'&&value)void send({type:'console',serverId,command:value})
  }
  const base=`/servers/nodes/${nodeId}/${serverId}`
  if (!node || !server || !permitted('viewServer') && !(server.lifecycleState==='retained'&&canRestoreRegistry)) return <Workspace provider="agent"><WorkspaceUnavailable
    title={loading ? tr('Loading') : t('Remote server unavailable', 'Удалённый сервер недоступен')}
    text={loading ? t('Reading server inventory…', 'Загрузка реестра серверов…') : failed ? t('Cannot refresh remote inventory. Live status is unavailable.', 'Не удалось обновить удалённый реестр. Актуальный статус недоступен.') : t('This server is not in the node inventory.', 'В реестре узла нет такого сервера.')}>
    <Link className="text-link" to="/servers">{t('Back to servers', 'К списку серверов')}</Link></WorkspaceUnavailable></Workspace>
  const tabs = workspaceSections.flatMap(tab => {
    const item = tab.id === 'mods' && capabilities.extensions === 'plugins'
      ? { ...tab, id: 'plugins', label: t('Plugins', 'Плагины'), title: t('Installed plugins', 'Установленные плагины') } : tab
    if(server.lifecycleState&&server.lifecycleState!=='active'&&item.id!=='danger-zone')return []
    const keys: Record<string,RemotePermission>={console:'viewLogs',logs:'viewLogs',players:'viewPlayers',mods:'viewMods',plugins:'viewMods',files:'viewFiles',properties:'viewSettings',worlds:'viewWorlds',backups:'viewBackups',automation:'viewAutomation'}
    if(item.id==='console' ? !canReadLogs : item.id==='logs' ? !canReadHistoryLogs : item.id==='automation' && canProposeSchedule ? false : keys[item.id] && !permitted(keys[item.id]!))return []
    if((['runtime','software'].includes(item.id)&&!delegation.allows('software.view')&&!isAdmin)||(item.id==='danger-zone'&&!canOpenDanger))return []
    if(item.id==='access')return [item]
    if(item.id==='danger-zone')return node.lifecycleOnline || node.lifecycleSupported ? [item] : []
    return (capabilities.supports(item.id) || managed&&modern&&['logs','players'].includes(item.id)) ? [item] : []
  })
  const visibleTabs=tabs.map(item=>item.id==='console'||item.id==='players' ? {...item,disabledReason:liveDisabledReason} : {...item,disabledReason:undefined})
  const tab = visibleTabs.find(item => item.id === section)
  const maintenance = server.generation?.startsWith('maintenance:') === true
  const portBlock = online && server.managed && (server.port===null || !Number.isInteger(server.port) || server.port<1 || server.port>65535
    ? t('No verified game port. Check server-port in server.properties.','Игровой порт не подтверждён. Проверьте server-port в server.properties.')
    : node.servers.some(s=>s.id!==server.id && s.port===server.port)
      ? t('Another registered server on this node uses the same game port.','Этот игровой порт назначен другому серверу на этом узле.') : undefined)
  const startReason = maintenance && online && permitted('startServer') ?
    t('Start is blocked by server maintenance or required recovery.', 'Запуск недоступен во время обслуживания или пока требуется восстановление.') : portBlock || undefined
  const failedPort = receipt?.status === 'failed' ? portFailure(receipt.error) : undefined
  const displayReceipt=receipt && failedPort ? {...receipt,error:installPortText(failedPort,String(server.port??'—'),nodeId,t)} : receipt
  const canStart = ['stopped', 'crashed', 'error'].includes(server.state)
  const canStop = ['running', 'starting'].includes(server.state)
  return <Workspace provider="agent">
    <WorkspaceHeader name={label??server.name} badge={online ? <RemoteStateBadge online state={server.state} /> : <Badge tone="warn">{tr('Unknown')}</Badge>}
      identity={<SoftwareIdentity software={server.software} version={server.version} />}
      port={<>{tr('Game port')} <span data-no-translate>{server.port ?? '—'}</span></>}
      node={<span className="workspace-node-label"><Network size={13} /><span data-no-translate>{node.name}</span><span>· {failed ? tr('Unavailable') : online ? t('Online', 'В сети') : t('Offline', 'Не в сети')}</span></span>}
      actions={<>{canRename&&(node.lifecycleOnline||node.lifecycleSupported)&&<Button kind="quiet" icon={PencilLine} disabled={!renameAvailable||!online||sending} onClick={()=>setRename(true)}>{tr('Edit name')}</Button>}{managed && (!server.lifecycleState||server.lifecycleState==='active') && <LifecycleActions startReason={startReason}
        start={permitted('startServer') && (!online || canStart) ? { label: t('Start', 'Запустить'), disabled: !allowed || !canStart || maintenance || !!portBlock, title: startReason, run: () => void send({ type: 'start', serverId }) } : undefined}
        stop={permitted('stopServer') && (!online || canStop) ? { label: t('Stop', 'Остановить'), disabled: !allowed || !canStop, run: () => void send({ type: 'stop', serverId }) } : undefined}
        restart={permitted('restartServer')?{ label: t('Restart', 'Перезапустить'), disabled: !allowed || server.state !== 'running' || !!portBlock, title:portBlock||undefined, run: () => void send({ type: 'restart', serverId }) }:undefined} />}</>} />
    <WorkspaceTabs tabs={visibleTabs} section={section} base={base} label={t('Server sections', 'Разделы сервера')} />
    <WorkspaceSectionTitle name={label??server.name} label={tab ? tr(tab.label) : tr('Unavailable')} title={tab ? tr(tab.title) : tr('Unavailable')} />
    {canStop && permitted('restartServer') && portBlock && <WorkspaceNotice alert>{portBlock}</WorkspaceNotice>}
    {!online && <WorkspaceNotice>{t('Node is offline or unavailable. The live server state is unknown.', 'Узел не в сети или недоступен. Текущее состояние сервера неизвестно.')}</WorkspaceNotice>}
    {!managed && <WorkspaceNotice>{t('This registration is read only until the node operator approves it for management.', 'Эта регистрация доступна только для чтения, пока оператор узла не разрешит управление.')}</WorkspaceNotice>}
      {displayReceipt&&<RemoteReceiptNotice workspace command={displayReceipt} lost={lost} stdinOnly={receiptInput}/>}
      {uncertain&&<Button disabled={!online} onClick={()=>setReceipt(null)}>{t('I checked the current server state','Я проверил текущее состояние сервера')}</Button>}
      {error&&<WorkspaceNotice alert>{error} <Button onClick={()=>setError(null)}>{t('Acknowledge','Понятно')}</Button></WorkspaceNotice>}
      {tab?.disabledReason && <WorkspaceUnavailable title={t('Section unavailable', 'Раздел недоступен')} text={tab.disabledReason}>
        {tabs.some(item=>item.id==='logs') && <Link className="text-link" to={base+'/logs'}>{tr('Logs')}</Link>}
      </WorkspaceUnavailable>}
      {tab && !tab.disabledReason && modern && ['console','logs','players'].includes(section) && (workspace ? <ChunkBoundary key={server.accessRevision??0} compact resetKey={section}>
        {section==='console'&&<WorkspaceConsole nodeId={nodeId} serverId={serverId} runtime={{status,ready:status==='running'}} canSendCommands={!!allowed&&canSendRaw}
          generation={server.generation} sendRemote={async(command,generation)=>{await send({type:'minecraft',serverId,command,generation})}}/>}
        {section==='logs'&&<WorkspaceLogs nodeId={nodeId} serverId={serverId} runtimeStatus={status} canDownload={canDownloadLogs}/>}
        {section==='players'&&<RemotePlayers nodeId={nodeId} serverId={serverId} generation={server.generation??null} available={workspace} running={status==='running'} canModerate={playerActions.length>0} allowedActions={playerActions} administrator={isAdmin}/>}
      </ChunkBoundary> : <WorkspaceUnavailable title={tr('Unavailable')} text={t('Node workspace is unavailable. Reconnect the agent to read the current data.','Раздел узла недоступен. Переподключите агент, чтобы получить актуальные данные.')}/>)}
      {tab && consoleActive && !modern && <Card className="local-console-card">
        <WorkspaceConsoleToolbar live={consoleLive} title={t('Remote console','Удалённая консоль')} detail={node.name}
          state={consoleLive ? tr('Live output') : !online || consoleConnection === 'lost' ? t('Retained output', 'Сохранённый вывод') : tr('Loading')} />
        {(!online || consoleConnection === 'lost' || gap) && <p role="status">{!consoleLive?t('Live output is unavailable. Showing retained output.','Прямая трансляция недоступна. Показан сохранённый вывод.'):t('Older console lines are not available in this stream.','Ранние строки недоступны в этом потоке.')}</p>}
        <div className="console-output local-console-output remote-console-output" ref={consoleViewport} onScroll={e=>{const el=e.currentTarget;follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<24}} role="log" aria-label={t('Minecraft process output','Вывод процесса Minecraft')}>
          {lines.length>0?<ConsoleRows rows={lines.map(line=>({id:line.seq,time:'#'+line.seq,tag:'OUT',severity:'info',message:line.text}))}/>:<p>{t('No console output yet.','Вывода консоли пока нет.')}</p>}
        </div>
        <form className="remote-console-form" onSubmit={submit}>
          <Field label={t('Minecraft command','Команда Minecraft')} hint={t('Allowed: list, save-all, save-all flush, say <text>.', 'Разрешены: list, save-all, save-all flush, say <текст>.')}>
            <input spellCheck={false} autoComplete="off" disabled={!canSendRaw||!allowed||!consoleLive||server.state!=='running'} maxLength={180} value={command} onChange={e=>setCommand(e.target.value)}/>
          </Field>
          <Button icon={Terminal} disabled={!canSendRaw||!allowed||!consoleLive||server.state!=='running'||!command.trim()}>{t('Send','Отправить')}</Button>
        </form>
      </Card>}
    {tab && section === 'overview' && <RemoteServerOverview server={server} node={node} telemetry={telemetry.nodes?.find(value => value.id === nodeId)}
      failed={telemetry.failed} online={online} loading={telemetry.nodes === null} canViewHistory={permitted('viewStatistics')} />}
    {tab && section==='access' && <ChunkBoundary compact resetKey={section}><WorkspaceAccess server={{id:serverId,name:label??server.name,managed,source:managed?'created':'imported'}} nodeId={nodeId} isAdmin={isAdmin} selfPermissions={server.permissions??null} accessError={null}/></ChunkBoundary>}
    {tab && section==='danger-zone' && canOpenDanger && <ChunkBoundary compact resetKey={section}><WorkspaceDanger nodeId={nodeId} serverId={serverId} serverName={label??server.name} managed={managed} available={online&&!!node.lifecycleOnline} administrator={isAdmin} canUnregister={canUnregister} canDelete={canPurgeServer} canRestore={canRestoreRegistry} stopped={status==='stopped'}/></ChunkBoundary>}
    {rename&&renameAvailable&&online&&<ServerNameDialog name={label??server.name} close={()=>setRename(false)} save={async name=>{
      await renameRemoteServer(nodeId,serverId,name);setConfirmedName(name);refresh()
    }}/>}
    {!tab && <WorkspaceUnavailable title={t('Section unavailable', 'Раздел недоступен')} text={t('This operation is not supported for this server.', 'Для этого сервера операция не поддерживается.')} />}
    {tab && (section==='runtime'||section==='software') && (online&&node.configOnline ? <ChunkBoundary compact resetKey={section}>
      {section==='runtime'?<WorkspaceRuntime serverId={serverId} remoteNodeId={nodeId} managed={managed} isAdmin={isAdmin} delegated={{
        view:delegation.allows('software.view'), java:delegation.allows('java.select'), memory:delegation.allows('ram.edit'), jvm:delegation.allows('jvm.edit'),
      }}/>:<WorkspaceSoftware server={{...server,javaMajor:null}} remoteNodeId={nodeId} managed={managed} stopped={status==='stopped'} administrator={isAdmin} canUpdate={delegation.allows('software.update')}/>}
    </ChunkBoundary>:<WorkspaceUnavailable title={tr('Unavailable')} text={t('Saved configuration remains on the node. Its current process and software cannot be verified offline.','Сохранённая конфигурация остаётся на узле. Без связи нельзя проверить процесс и установленное ПО.')}/>)}
    {tab && dataSection && <ChunkBoundary compact resetKey={section}>
      {section==='automation' && (isAdmin || canProposeSchedule) && <ScheduleProposals server={serverId} node={nodeId} administrator={isAdmin} allowed={delegation.allows} />}
      <RemoteServerData nodeId={nodeId} serverId={serverId} serverName={label??server.name} section={section} administrator={isAdmin} permissions={server.permissions} configuration={node.configOnline===true} can={delegation.allows} available={capabilities.data} runtimeStatus={status} />
    </ChunkBoundary>}
    {tab && extensionSection && !capabilities.files && <WorkspaceUnavailable title={tr('Unavailable')}
      text={online
        ? t('The node is online, but its file channel is not ready. Wait for reconnection or update an older agent.', 'Узел в сети, но файловый канал ещё не готов. Дождитесь переподключения или обновите старый агент.')
        : t('The node file channel is unavailable. Reconnect or update the agent.', 'Файловый канал недоступен. Переподключите или обновите агент.')}>
      <Button type="button" icon={RefreshCw} onClick={refresh}>{t('Check connection', 'Проверить подключение')}</Button></WorkspaceUnavailable>}
    {tab && extensionSection && capabilities.files && <ChunkBoundary compact resetKey={section}>
      {section === 'files' && <ManagedFiles protectedSections={tabs.filter(t => (workspace && liveAvailable && t.id==='players') || (capabilities.data && ['worlds','backups'].includes(t.id)) || (capabilities.files && ['mods','plugins','properties'].includes(t.id))).map(t=>t.id)} serverId={serverId} remoteNodeId={nodeId} serverName={server.name} managed={server.managed}
        available={capabilities.files} isAdmin={isAdmin} canManage={isAdmin&&capabilities.files} canEditMemberText={!isAdmin&&node.lifecycleOnline&&permitted('manageFiles')} canViewSettings={permitted('viewSettings')} runtimeStatus={status} delegated={{
          create: delegation.allows('files.create'), upload: delegation.allows('files.upload'), rename: delegation.allows('files.rename'),
          delete: delegation.allows('files.delete'), download: delegation.allows('files.download', permitted('viewFiles')), edit: delegation.allows('files.edit'), fullScope: delegation.allows('files.fullScope'),
        }} />}
      {section === 'properties' && <ManagedProperties serverId={serverId} remoteNodeId={nodeId} managed={server.managed}
        available={capabilities.files} canEdit={capabilities.files&&permitted('manageSettings')} canEditAdvanced={isAdmin&&capabilities.files} remoteMember={!isAdmin} canRestore={false} runtimeStatus={status} serverPort={server.port} processPort={null} />}
      {(section === 'mods' || section === 'plugins') && <ManagedMods serverId={serverId} remoteNodeId={nodeId} software={server.software}
        managed={server.managed} available={capabilities.files} canManage={isAdmin&&capabilities.files} delegated={{
          upload: delegation.allows('extensions.upload'), replace: delegation.allows('extensions.replace'), enable: delegation.allows('extensions.enable'),
          disable: delegation.allows('extensions.disable'), remove: delegation.allows('extensions.delete'),
        }} runtimeStatus={status} />}
    </ChunkBoundary>}
  </Workspace>
}
