import { currentLocale } from '../i18n/catalog'
import { useEffect, useState } from 'react'
import { Activity, Archive, CalendarDays, Cpu, RefreshCw, Server, Shield, Users } from 'lucide-react'
import type { LocalServerSummary } from '@mmsmanager/shared'
import type { ActivityCategory, ActivityItem } from '@mmsmanager/shared'
import { Button, Card, EmptyNote, PageHeading } from '../components/ui'
import { getLocalServers } from '../api/servers'
import { useAuth } from '../state/use-auth'
import { useDeployment } from '../state/deployment'
import { apiErrorMessage } from '../api/client'
import { getRemoteServerActivity,type ScopedRemoteEvent } from '../api/remote-telemetry'
import { useRuntimeNodes,useRemoteText } from '../lib/use-remote-servers'
import { getActivity } from '../api/activity'

export function ActivityPage() {
  const { snapshot } = useAuth()
  const isAdmin = snapshot?.user.role === 'administrator'
  const { localRuntime }=useDeployment()
  const t=useRemoteText()
  const runtime=useRuntimeNodes(Boolean(snapshot))
  const remote=runtime.nodes.flatMap(n=>n.servers.filter(s=>isAdmin||s.permissions?.viewStatistics).map(s=>({n,s,key:'node:'+n.id+':'+s.id})))
  const [remoteEvents,setRemoteEvents]=useState<ScopedRemoteEvent[]>([])
  const [category, setCategory] = useState<ActivityCategory>('all')
  const [serverId, setServerId] = useState('')
  const remoteKey=serverId.startsWith('node:')?serverId:null
  const selectedRemote=remote.find(entry=>entry.key===remoteKey)
  const currentRemoteNode=selectedRemote?.n.id,currentRemoteServer=selectedRemote?.s.id
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [servers, setServers] = useState<LocalServerSummary[]>([])
  const [events, setEvents] = useState<ActivityItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const from = fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined
  const to = toDate ? new Date(`${toDate}T23:59:59.999`).toISOString() : undefined
  useEffect(() => {
    if(!localRuntime){setServers([]);return}
    const controller = new AbortController()
    void getLocalServers(controller.signal).then(rows=>{if(!controller.signal.aborted)setServers(rows)}).catch(() => undefined)
    return () => controller.abort()
  }, [localRuntime])
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setRemoteEvents([])
    if(remoteKey) {
      setHasMore(false);setEvents([])
      if(currentRemoteNode&&currentRemoteServer&&(category==='all'||category==='server')){
        void getRemoteServerActivity(currentRemoteNode,currentRemoteServer,from,to,controller.signal).then(result=>{
          if(!controller.signal.aborted)setRemoteEvents(result)
        }).catch(issue=>{if(!controller.signal.aborted)setError(apiErrorMessage(issue,'Node activity is unavailable.'))})
          .finally(()=>{if(!controller.signal.aborted)setLoading(false)})
      }else if(!runtime.loading){if(!currentRemoteNode||!currentRemoteServer)setError(t('The selected server is unavailable or access has been revoked.','Выбранный сервер недоступен или право доступа отозвано.'));setLoading(false)}
      return()=>controller.abort()
    }
    void getActivity({ category, serverId: serverId || undefined, from, to, limit: 30 }, controller.signal).then((response) => {
      if(controller.signal.aborted)return
      setEvents(response.events)
      setNextCursor(response.nextCursor)
      setHasMore(response.hasMore)
    }).catch((issue: unknown) => {
      if (!controller.signal.aborted && !(issue instanceof DOMException && issue.name === 'AbortError')) setError(apiErrorMessage(issue, 'Activity could not be loaded.'))
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [category, serverId, from, to, reloadKey,remoteKey,currentRemoteNode,currentRemoteServer,runtime.loading,t])
  const loadMore = async () => {
    if (remoteKey || !nextCursor || loadingMore) return
    setLoadingMore(true)
    setError(null)
    try {
      const response = await getActivity({ category, serverId: serverId || undefined, from, to, cursor: nextCursor, limit: 30 })
      setEvents((current) => {
        const seen = new Set(current.map((event) => event.id))
        return [...current, ...response.events.filter((event) => !seen.has(event.id))]
      })
      setNextCursor(response.nextCursor)
      setHasMore(response.hasMore)
    } catch (issue) { setError(apiErrorMessage(issue, 'Older activity could not be loaded.')) }
    finally { setLoadingMore(false) }
  }
  const iconFor = (item: ActivityItem) => item.category === 'security' ? Shield : item.category === 'system' ? Cpu : item.category === 'backup' ? Archive : item.category === 'automation' ? CalendarDays : item.category === 'player' ? Users : Server
  const displayTime = (value: string) => new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).format(new Date(value))
  return <div className="page-stack">
    <PageHeading title="Activity" description={localRuntime ? 'A durable timeline from the local machine, server actions, player logs and account audit.' : t('Workspace audit and recorded lifecycle events for a selected game server.','Аудит панели и сохранённые события выбранного игрового сервера.')} />
    <Card className="activity-feed-card">
      <div className="activity-filters" aria-label="Activity filters">
        <label><span>Category</span><select aria-label="Filter activity by category" value={category} onChange={(event) => setCategory(event.target.value as ActivityCategory)}>
          <option value="all">All activity</option><option value="system">{localRuntime?'Local machine':t('Panel','Панель')}</option>{isAdmin && <option value="security">Account security</option>}
          <option value="server">Server actions</option><option value="player">Player events</option><option value="backup">Backups</option><option value="automation">Scheduled tasks</option>
        </select></label>
        <label><span>Server</span><select aria-label="Filter activity by server" value={serverId} onChange={(event) => setServerId(event.target.value)}><option value="">{localRuntime?'All servers':t('Workspace activity','Активность панели')}</option>{(localRuntime?servers:[]).map((server) => <option key={server.id} value={server.id} data-no-translate>{server.name}</option>)}{remote.map(row=><option key={row.key} value={row.key} data-no-translate>{row.n.name} · {row.s.name}</option>)}</select></label>
        <label><span>From</span><input type="date" aria-label="Activity start date" value={fromDate} max={toDate || undefined} onChange={(event) => setFromDate(event.target.value)} /></label>
        <label><span>To</span><input type="date" aria-label="Activity end date" value={toDate} min={fromDate || undefined} onChange={(event) => setToDate(event.target.value)} /></label>
      </div>
      {error && <div className="activity-feed-error" role="alert"><strong>Activity unavailable</strong><span>{error}</span><Button kind="secondary" icon={RefreshCw} onClick={() => setReloadKey((value) => value + 1)}>Retry</Button></div>}
      {loading ? <div className="local-server-empty"><span className="loading-pulse" />Loading saved activity…</div>
        : remoteKey && selectedRemote && remoteEvents.length ? <div className="activity-feed-list">{remoteEvents.map(event=>{
          const label=event.type==='server_started'?t('Server started','Сервер запущен'):event.type==='server_stopped'?t('Server stopped','Сервер остановлен'):event.type==='server_crashed'?t('Server crashed','Сбой сервера'):t('Server session interrupted','Сессия сервера прервана')
          return <article className="activity-feed-row" key={event.id}><span className="activity-feed-icon"><Server size={16}/></span><div className="activity-feed-copy"><strong>{label}</strong> · <span data-no-translate>{selectedRemote.s.name}</span></div><time>{displayTime(new Date(event.at).toISOString())}</time></article>
        })}</div>
        : !remoteKey && events.length ? <div className="activity-feed-list">{events.map((event) => { const Icon = iconFor(event); return <article className={`activity-feed-row outcome-${event.outcome}`} key={event.id}>
          <span className="activity-feed-icon"><Icon size={16} /></span><div className="activity-feed-copy"><div><strong>{event.title}</strong>{!localRuntime&&event.source!=='audit'&&<small data-no-translate>{t('Archived local record','Архивная локальная запись')}</small>}{event.serverName && <span className="activity-feed-server" data-no-translate>{event.serverName}</span>}</div>
            <p>{event.description}</p><small>{event.actor ? <>By <span data-no-translate>{event.actor}</span> · </> : null}{event.redacted ? 'Some details are hidden for your role · ' : ''}{event.category === 'system' ? (localRuntime?'Local machine':t('Panel','Панель')) : event.category === 'security' ? 'Account security' : event.category === 'server' ? 'Server actions' : event.category === 'player' ? 'Player events' : event.category === 'backup' ? 'Backups' : event.category === 'automation' ? 'Scheduled tasks' : event.category}</small></div>
          <time dateTime={event.occurredAt} title={new Date(event.occurredAt).toISOString()}>{displayTime(event.occurredAt)}</time>
        </article>})}</div>
        : <EmptyNote icon={Activity} title="No saved activity in this range" detail="The feed only shows events already persisted by MMSManager. It never fills gaps with sample entries." />}
      {hasMore && <div className="activity-feed-footer"><span>Showing the newest saved events first.</span><Button kind="secondary" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading…' : 'Load older activity'}</Button></div>}
    </Card>
  </div>
}
