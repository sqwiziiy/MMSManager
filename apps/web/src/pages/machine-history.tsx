import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Activity, CalendarDays, ChevronLeft, ChevronRight, Clock3, Cpu, HardDrive, MemoryStick, RefreshCw, Wifi } from 'lucide-react'
import type { LocalServerSummary, MachineCalendar, MachineDay, ServerHistoryCalendar, ServerHistoryDay, ServerHistoryScope } from '@mmsmanager/shared'
import { Badge, Button, Card, PageHeading, SectionHeading } from '../components/ui'
import { LiveResourceChart, CalendarMonthHeading } from '../components/live-chart'
import { currentLocale, pluralCount, translateText } from '../i18n/catalog'
import { getMachineCalendar, getMachineDay, isRequestCancelled } from '../api/machine'
import { getTelemetryCalendar, getTelemetryHistory, type TelemetryCalendar, type TelemetryHistory } from '../api/remote-telemetry'
import { isRemoteIdentifier, type RuntimeNode } from '../api/remote-servers'
import { useRemoteText, useRuntimeNodes } from '../lib/use-remote-servers'
import { telemetryBytes, telemetryDuration, telemetryPercent } from '../lib/remote-telemetry-format'
import { getLocalServers, getServerHistoryCalendar, getServerHistoryDay } from '../api/servers'
import { useMachineHistory, useMachineMonitor, useMachineStatus } from '../state/use-machine-monitor'
import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from '../components/chunk-boundary'
import { useAuth } from '../state/use-auth'
import { useDeployment } from '../state/deployment'
import { getLegacyArchiveServers,type ArchivedServerIdentity } from '../api/legacy-archive'
import { formatBytes, formatConfiguredDate, formatPercent, formatTimestamp } from '../lib/format'

const HistoryRangeV2 = lazyChunk(() => import('../components/history-range-v2').then(m => ({ default: m.HistoryRangeV2 })))

function weekdayLabels() {
  return Array.from({ length: 7 }, (_, index) => {
  const monday = new Date(Date.UTC(2024, 0, 1 + index, 12))
  return new Intl.DateTimeFormat(currentLocale(), { weekday: 'short', timeZone: 'UTC' }).format(monday)
  })
}

function todayInZone(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${values['year']}-${values['month']}-${values['day']}`
}

function validDate(value: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year!, month! - 1, day!))
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() + 1 === month && parsed.getUTCDate() === day
}

function monthKey(value: string | null): string | null {
  if (!value || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null
  return value
}

function dateLabel(date: string, timeZone: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return formatConfiguredDate(new Date(Date.UTC(year!, month! - 1, day!, 12)).toISOString(), timeZone, {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  })
}

function shiftMonth(year: number, month: number, amount: number): { year: number; month: number; key: string } {
  const next = new Date(Date.UTC(year, month - 1 + amount, 1))
  const nextYear = next.getUTCFullYear()
  const nextMonth = next.getUTCMonth() + 1
  return { year: nextYear, month: nextMonth, key: `${nextYear}-${nextMonth.toString().padStart(2, '0')}` }
}

export function MachineHistoryPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const { snapshot } = useAuth()
  const isAdmin = snapshot?.user.role === 'administrator'
  const { localRuntime, status:deploymentStatus }=useDeployment()
  const [servers, setServers] = useState<LocalServerSummary[]>([])
  const [archiveServers,setArchiveServers]=useState<ArchivedServerIdentity[]>([])
  const [archiveFailed,setArchiveFailed]=useState(false)
  useEffect(()=>{
    if(!isAdmin||localRuntime||deploymentStatus!=='ready'){setArchiveServers([]);setArchiveFailed(false);return}
    const controller=new AbortController()
    void getLegacyArchiveServers(controller.signal).then(result=>{if(!controller.signal.aborted){setArchiveServers(result);setArchiveFailed(false)}}).catch(()=>{if(!controller.signal.aborted){setArchiveServers([]);setArchiveFailed(true)}})
    return ()=>controller.abort()
  },[isAdmin,localRuntime,deploymentStatus])
  const remote = useRuntimeNodes(Boolean(snapshot))
  const { current, history } = useMachineMonitor()
  const t = useRemoteText()
  useEffect(() => {
    if (!isAdmin || !localRuntime) { setServers([]); return }
    const controller = new AbortController()
    void getLocalServers(controller.signal).then(rows=>{if(!controller.signal.aborted)setServers(rows)}).catch(() => {if(!controller.signal.aborted)setServers([])})
    return () => controller.abort()
  }, [isAdmin,localRuntime])
  const managedServers = (localRuntime?servers:[]).filter((server) => server.source === 'created' && server.managed)
  const explicitSource=searchParams.get('source')
  const eligibleNodes = isAdmin ? remote.nodes : remote.nodes.flatMap(n=>{
    const servers=n.servers.filter(s=>s.permissions?.viewStatistics)
    return servers.length ? [{...n,servers}] : []
  })
  const defaultNode=eligibleNodes[0]
  const defaultSource=defaultNode?(isAdmin?`node:${defaultNode.id}`:defaultNode.servers[0]?`node:${defaultNode.id}:${defaultNode.servers[0].id}`:'') : ''
  const requestedSource=explicitSource ?? (localRuntime?'local':defaultSource)
  const [prefix, remoteNodeId, remoteServerId, extra] = requestedSource.split(':')
  const remoteSelected = prefix === 'node' && extra === undefined && isRemoteIdentifier(remoteNodeId)
    && (remoteServerId === undefined ? isAdmin : isRemoteIdentifier(remoteServerId) &&
      (isAdmin || eligibleNodes.some(n=>n.id===remoteNodeId&&n.servers.some(s=>s.id===remoteServerId))))
  const remoteNode = remoteSelected ? remote.nodes.find((node) => node.id === remoteNodeId) : undefined
  const remoteServer = remoteNode?.servers.find((server) => server.id === remoteServerId)
  const matchingServer = managedServers.find((server) => server.id === requestedSource)
  const archiveSelected=!localRuntime&&isAdmin?archiveServers.find(s=>requestedSource===`archive:${s.id}`):undefined
  const source: 'local' | ServerHistoryScope = archiveSelected ? archiveSelected.id : requestedSource === 'all' && isAdmin && localRuntime
    ? 'all'
    : isAdmin && matchingServer && localRuntime ? matchingServer.id : 'local'
  const selectedServer = source === 'local' || source === 'all' ? null : managedServers.find((server) => server.id === source) ?? null
  function changeSource(value: string) {
    const next = new URLSearchParams(searchParams)
    if (value === 'local' && localRuntime) next.delete('source')
    else next.set('source', value)
    setSearchParams(next, { preventScrollReset: true })
  }
  const archivedPanel=deploymentStatus==='ready'&&!localRuntime&&isAdmin&&explicitSource==='local'
  const controllerUnselected=!localRuntime&&!remoteSelected&&!archivedPanel&&!archiveSelected
  const filter = <HistorySourceFilter value={controllerUnselected||remoteSelected||archiveSelected?requestedSource:source} servers={managedServers} archives={isAdmin&&!localRuntime?archiveServers:[]} nodes={eligibleNodes} isAdmin={isAdmin} localRuntime={localRuntime} onChange={changeSource} />
  const rangeAllowed = remoteSelected || (!archiveSelected && isAdmin && source !== 'all')
  function view(showRange: boolean) {
    const next = new URLSearchParams(searchParams)
    if (showRange) next.set('view', 'range')
    else next.delete('view')
    setSearchParams(next, { preventScrollReset: true })
  }
  const timeZone = current?.timeZone ?? history?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const date = searchParams.get('date')
  if(controllerUnselected) return <div className="page-stack machine-history-page"><PageHeading title={t('History','История')} description={t('Select a game node or an authorized server.','Выберите игровой узел или доступный сервер.')}/>{filter}{archiveFailed&&<p role="status" data-no-translate>{t('Archived history inventory is unavailable.','Архив истории недоступен.')}</p>}<Card><p role="status" data-no-translate>{deploymentStatus==='loading'||remote.loading?t('Loading history sources…','Загрузка источников…'):remote.failed?t('Node inventory is unavailable.','Список узлов недоступен.'):requestedSource?t('This history source is unavailable. Select another source.','Этот источник истории недоступен. Выберите другой.'):t('No authorized game servers or nodes are available.','Нет доступных игровых серверов или узлов.')}</p></Card></div>
  if (rangeAllowed && searchParams.get('view') === 'range') {
    return <ChunkBoundary resetKey={requestedSource}><HistoryRangeV2 key={requestedSource}
      node={remoteSelected ? remoteNodeId : 'local'}
      scope={remoteSelected ? remoteServerId ?? 'host' : source === 'local' ? 'host' : source}
      timeZone={timeZone} {...(validDate(date) ? { initialDate: date } : {})} source={filter} onCalendar={() => view(false)} /></ChunkBoundary>
  }
  const sourceFilter = <>{filter}{rangeAllowed && <div data-no-translate><Button icon={CalendarDays} onClick={() => view(true)}>
    {t('Explore historical statistics', 'Открыть статистику за период')}
  </Button></div>}</>
  if (remoteSelected) return <RemoteHistoryPage key={requestedSource} sourceFilter={sourceFilter} nodeId={remoteNodeId} serverId={remoteServerId ?? null} name={remoteServer?.name ?? remoteNode?.name ?? t('Node telemetry', 'Телеметрия узла')} timeZone={current?.timeZone ?? history?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} />
  if (source === 'local') return <LocalMachineHistoryPage sourceFilter={sourceFilter} archived={archivedPanel} />
  return <ServerHistoryPage key={requestedSource} sourceFilter={sourceFilter} scope={source} serverName={archiveSelected ? `${t('Archived','Архив')} · ${archiveSelected.name}` : source === 'all' ? 'All managed servers' : selectedServer?.name ?? 'Managed server'} />
}

function LocalMachineHistoryPage({ sourceFilter, archived=false }: { sourceFilter: ReactNode; archived?:boolean }) {
  const weekdays = weekdayLabels()
  const { history } = useMachineHistory()
  const { apiStatus, error, refreshNow } = useMachineStatus()
  const [searchParams, setSearchParams] = useSearchParams()
  const timeZone = history?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const today = todayInZone(timeZone)
  const rawDate = searchParams.get('date')
  const explicitDateIsInvalid = rawDate !== null && !validDate(rawDate)
  const month = monthKey(searchParams.get('month')) ?? (validDate(rawDate) ? rawDate.slice(0, 7) : today.slice(0, 7))
  const year = Number(month.slice(0, 4))
  const monthNumber = Number(month.slice(5, 7))
  const selectedDate = validDate(rawDate) ? rawDate : searchParams.get('month') ? null : today
  const [calendar, setCalendar] = useState<MachineCalendar | null>(null)
  const [calendarError, setCalendarError] = useState<string | null>(null)
  const [calendarLoading, setCalendarLoading] = useState(true)
  const [day, setDay] = useState<MachineDay | null>(null)
  const [dayError, setDayError] = useState<string | null>(null)
  const [dayLoading, setDayLoading] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setCalendar(null)
    setCalendarError(null)
    setCalendarLoading(true)
    void getMachineCalendar(year, monthNumber, controller.signal)
      .then((result) => { setCalendar(result); setCalendarLoading(false) })
      .catch((error: unknown) => {
        if (!isRequestCancelled(error)) {
          setCalendarError('The local history calendar is unavailable.')
          setCalendarLoading(false)
        }
      })
    return () => controller.abort()
  }, [year, monthNumber, reloadKey])

  useEffect(() => {
    if (!selectedDate || explicitDateIsInvalid) {
      setDay(null)
      setDayError(null)
      setDayLoading(false)
      return
    }
    const controller = new AbortController()
    setDay(null)
    setDayError(null)
    setDayLoading(true)
    void getMachineDay(selectedDate, controller.signal)
      .then((result) => { setDay(result); setDayLoading(false) })
      .catch((error: unknown) => {
        if (!isRequestCancelled(error)) {
          setDayError('The selected day could not be loaded.')
          setDayLoading(false)
        }
      })
    return () => controller.abort()
  }, [selectedDate, explicitDateIsInvalid, reloadKey])

  const cells = useMemo(() => {
    const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
    const firstWeekday = (new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay() + 6) % 7
    return [...Array.from({ length: firstWeekday }, () => null), ...Array.from({ length: daysInMonth }, (_, index) => index + 1)]
  }, [year, monthNumber])
  const calendarDays = new Map(calendar?.days.map((item) => [item.date, item]) ?? [])

  function chooseDate(date: string) {
    const next = new URLSearchParams(searchParams)
    next.set('date', date)
    next.set('month', date.slice(0, 7))
    setSearchParams(next, { preventScrollReset: true })
  }

  function chooseMonth(nextMonth: { year: number; month: number; key: string }) {
    const next = new URLSearchParams(searchParams)
    next.delete('date')
    next.set('month', nextMonth.key)
    if (selectedDate?.startsWith(nextMonth.key)) next.set('date', selectedDate)
    setSearchParams(next, { preventScrollReset: true })
  }

  function goToday() {
    const next = new URLSearchParams(searchParams)
    next.set('month', today.slice(0, 7))
    next.set('date', today)
    setSearchParams(next, { preventScrollReset: true })
  }

  const monthStart = new Date(Date.UTC(year, monthNumber - 1, 1))
  const statusText = translateText(day?.status === 'observed' ? 'Observed' : day?.status === 'partial' ? 'Partial day' : day?.status === 'future' ? 'Future date' : 'No data', currentLocale())

  return <div className="page-stack machine-history-page">
    <PageHeading eyebrow={archived?(currentLocale()==='ru'?'Архив истории':'Archived history'):'Local machine · persisted history'} title={archived?currentLocale()==='ru'?'Архив метрик панели':'Archived controller readings':'Machine history'} description={archived?(currentLocale()==='ru'?'Измерения, сохранённые до перехода на управление через узлы.':'Historical readings from before the node-first migration.'):'Browse real readings saved by this local backend. Dates follow the configured timezone.'} actions={<Badge tone={apiStatus === 'online' ? 'good' : 'warn'}><span data-no-translate>{timeZone}</span></Badge>} />
    {sourceFilter}

    {(calendarError || apiStatus === 'offline') && <div className="monitor-offline-banner" role="status"><span><Wifi size={16} /><strong>Machine history is unavailable</strong><small>{calendarError ?? error ?? 'The local API is offline.'}</small></span><Button icon={RefreshCw} onClick={() => { refreshNow(); setCalendarError(null); setReloadKey((value) => value + 1) }}>Retry</Button></div>}
    {explicitDateIsInvalid && <div className="history-inline-error" role="alert">This history link contains an invalid calendar date.</div>}

    <div className="history-layout">
      <Card className="history-calendar-card">
        <div className="history-calendar-toolbar">
          <button className="icon-button" aria-label="Previous month" title="Previous month" onClick={() => chooseMonth(shiftMonth(year, monthNumber, -1))}><ChevronLeft size={18} /></button>
          <h2>{CalendarMonthHeading({ year, month: monthNumber, timeZone })}</h2>
          <button className="icon-button" aria-label="Next month" title="Next month" onClick={() => chooseMonth(shiftMonth(year, monthNumber, 1))}><ChevronRight size={18} /></button>
          <Button kind="quiet" icon={CalendarDays} onClick={goToday}>Today</Button>
        </div>
        {calendarLoading && <div className="calendar-loading" role="status">Loading saved readings for this month…</div>}
        {calendarError && <div className="history-inline-error" role="alert">The local history calendar could not be loaded.</div>}
        <div className="machine-calendar-grid" role="grid" aria-label={translateText(`${CalendarMonthHeading({ year, month: monthNumber, timeZone })} machine history`, currentLocale())}>
          {weekdays.map((weekday) => <div className="calendar-weekday" role="columnheader" key={weekday}>{weekday}</div>)}
          {cells.map((dateNumber, index) => {
            if (dateNumber === null) return <div className="calendar-day-empty" role="gridcell" aria-hidden="true" key={`empty-${index}`} />
            const date = `${year}-${monthNumber.toString().padStart(2, '0')}-${dateNumber.toString().padStart(2, '0')}`
            const record = calendarDays.get(date)
            const status = record?.status ?? (date > today ? 'future' : 'no-data')
            const sampleCount = record?.sampleCount ?? 0
            const currentDay = date === today
            const selected = selectedDate === date
            const label = translateText(`${dateLabel(date, timeZone)}. ${status === 'observed' ? 'Data observed' : status === 'partial' ? 'Partial data' : status === 'future' ? 'Future date' : 'No data'}${sampleCount ? `, ${sampleCount} samples` : ''}`, currentLocale())
            return <div className="calendar-day-cell" role="gridcell" key={date}>
              <button className={`calendar-day ${status} ${currentDay ? 'today' : ''} ${selected ? 'selected' : ''}`} aria-label={label} aria-pressed={selected} onClick={() => chooseDate(date)}>
                <span className="calendar-day-number">{dateNumber}</span>
                <span className="calendar-day-meta" data-no-translate={sampleCount > 0 ? '' : undefined}>{sampleCount > 0 ? sampleCount.toLocaleString(currentLocale()) : status === 'future' ? translateText('Future', currentLocale()) : '—'}</span>
                <span className="calendar-day-marker" aria-hidden="true" />
              </button>
            </div>
          })}
        </div>
        <div className="calendar-legend"><span><i className="observed" />Observed readings</span><span><i className="partial" />Partial collection</span><span><i className="no-data" />No samples</span></div>
        <div className="calendar-month-note">One local calendar day can be 23 or 25 hours when daylight saving changes.</div>
      </Card>

      <Card className="history-day-card">
        {!selectedDate && <div className="history-day-empty"><span className="history-day-icon"><CalendarDays size={20} /></span><h2>Select a day</h2><p>Choose a date to see its persisted machine readings and collection coverage.</p></div>}
        {dayLoading && <div className="history-day-empty" role="status"><span className="history-day-icon"><RefreshCw size={18} /></span><h2>Loading day</h2><p>Reading stored local machine history.</p></div>}
        {dayError && <div className="history-day-empty" role="alert"><span className="history-day-icon"><Wifi size={18} /></span><h2>Day is unavailable</h2><p>{dayError}</p></div>}
        {day && selectedDate && !dayLoading && !dayError && <>
          <div className="history-day-heading"><div><div className="card-kicker"><Clock3 size={14} /><span data-no-translate>{day.timeZone}</span></div><h2>{dateLabel(selectedDate, day.timeZone)}</h2></div><Badge tone={day.status === 'observed' ? 'good' : day.status === 'partial' ? 'warn' : 'neutral'}>{statusText}</Badge></div>
          {day.status === 'future' && <div className="history-status-note"><CalendarDays size={17} /><span><strong>Future date</strong><small>Readings will appear after the local collector reaches this day.</small></span></div>}
          {day.status === 'no-data' && <div className="history-status-note"><CalendarDays size={17} /><span><strong>No machine samples saved</strong><small>History begins when the collector starts. No earlier readings are backfilled.</small></span></div>}
          {day.summary && <>
            {day.status === 'partial' && <div className="history-status-note partial-note"><Clock3 size={17} /><span><strong>Partial collection · {Math.round(day.summary.coveragePercent)}% observed</strong><small>This day has missing time or fewer readings than the configured sampling cadence expects.</small></span></div>}
            <div className="day-summary-grid">
              <DayStat icon={Activity} label="CPU average / max" value={`${formatPercent(day.summary.cpuAveragePercent)} / ${formatPercent(day.summary.cpuMaximumPercent)}`} detail="Observed samples" />
              <DayStat icon={MemoryStick} label="Peak memory" value={<span data-no-translate>{formatBytes(day.summary.memoryPeakUsedBytes)}</span>} detail={formatPercent(day.summary.memoryPeakPercent)} />
              <DayStat icon={HardDrive} label="Storage snapshot" value={<span data-no-translate>{formatBytes(day.summary.storageSnapshotUsedBytes)}</span>} detail={<><span data-no-translate>{formatBytes(day.summary.storagePeakUsedBytes)}</span> {translateText('observed peak', currentLocale())}</>} />
              <DayStat icon={Wifi} label="Network received" value={<span data-no-translate>{formatBytes(day.summary.networkReceivedBytes)}</span>} detail={<><span data-no-translate>{formatBytes(day.summary.networkTransmittedBytes)}</span> {translateText('transmitted', currentLocale())}</>} />
              <DayStat icon={CalendarDays} label="Samples" value={day.summary.sampleCount.toLocaleString(currentLocale())} detail={`${Math.round(day.summary.coveragePercent)}% expected coverage`} />
              <DayStat icon={Clock3} label="Coverage window" value={formatTimestamp(day.summary.firstSampleAt, day.timeZone)} detail={`through ${formatTimestamp(day.summary.lastSampleAt, day.timeZone)}`} />
            </div>
            <Card className="history-day-chart"><SectionHeading title="CPU by minute" description="Each point comes from persisted minute rollups." /><LiveResourceChart points={day.points} metric="cpuPercent" label="CPU utilization" timeZone={day.timeZone} /></Card>
          </>}
          <div className="history-events"><SectionHeading title="Local backend events" description="Only real collector events are shown." />{day.events.length ? day.events.map((event) => <div className="history-event-row" key={event.id}><span className={`activity-marker marker-${event.severity === 'error' ? 'warn' : event.severity === 'info' ? 'good' : 'warn'}`} /><time>{formatTimestamp(event.occurredAt, day.timeZone)}</time><strong>{event.message}</strong></div>) : <p className="history-events-empty">No collector events recorded for this day.</p>}</div>
        </>}
      </Card>
    </div>
    <div className="history-footnote"><span className="footnote-dot" /> Machine history uses saved host readings. Server history is shown separately.</div>
    {calendar && <span className="sr-only" aria-live="polite">{pluralCount(calendar.days.filter((item) => item.sampleCount > 0).length, currentLocale(), {
      en: ['day contains saved readings in this month.', 'days contain saved readings in this month.'],
      ru: ['день содержит сохранённые замеры в этом месяце.', 'дня содержат сохранённые замеры в этом месяце.', 'дней содержат сохранённые замеры в этом месяце.'],
    })}</span>}
    <span className="sr-only">Showing month beginning {monthStart.toLocaleDateString(currentLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' })}.</span>
  </div>
}

function HistorySourceFilter({ value, servers, archives, nodes, isAdmin, localRuntime, onChange }: {
  value: string
  servers: LocalServerSummary[]
  archives:ArchivedServerIdentity[]
  nodes: RuntimeNode[]
  isAdmin: boolean
  localRuntime:boolean
  onChange: (value: string) => void
}) {
  const t = useRemoteText()
  const remoteSelected = value.startsWith('node:')
  const remoteOptions = nodes.flatMap((node) => [...(isAdmin?[`node:${node.id}`]:[]), ...node.servers.map((server) => `node:${node.id}:${server.id}`)])
  const description = value === 'local'
    ? 'Host measurements stay separate from Minecraft process samples.'
    : remoteSelected ? t('Only observed samples are shown. A gap does not mean the server stopped.', 'Показаны только фактические замеры. Пробел не означает, что сервер остановился.')
      : 'Managed-server samples and parsed owned-process events only.'
  return <div className="history-filter-row">
    <label htmlFor="history-source">History source</label>
    <select id="history-source" aria-label="History source" value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="" disabled>{t('Select a history source','Выберите источник истории')}</option>
      {(localRuntime||isAdmin) && <option value="local">{localRuntime?'Local machine · HOST':t('Archived controller readings','Архив метрик панели')}</option>}
      {localRuntime && isAdmin && <option value="all">All managed servers · SERVER</option>}
      {isAdmin && servers.map((server) => <option key={server.id} value={server.id} data-no-translate>{server.name}</option>)}
      {archives.length>0&&<optgroup label={t('Archived local servers','Архив локальных серверов')} data-no-translate>{archives.map(server=><option key={server.id} value={`archive:${server.id}`}>{server.name}</option>)}</optgroup>}
      {nodes.map((node) => <optgroup key={node.id} label={node.name} data-no-translate>
        {isAdmin && <option value={`node:${node.id}`}>{t('Machine readings', 'Метрики машины')}</option>}
        {node.servers.map((server) => <option key={server.id} value={`node:${node.id}:${server.id}`}>{server.name}</option>)}
      </optgroup>)}
      {value && !remoteSelected && value!=='local' && (value!=='all'||!localRuntime) && !servers.some(s=>s.id===value) && !archives.some(s=>`archive:${s.id}`===value) && <option value={value}>{t('Unavailable history source','Недоступный источник истории')}</option>}
      {remoteSelected && !remoteOptions.includes(value) && <option value={value} data-no-translate>{t('Selected node source', 'Выбранный источник узла')}</option>}
    </select>
    <span data-no-translate={remoteSelected ? '' : undefined}>{description}</span>
  </div>
}

function ServerHistoryPage({ sourceFilter, scope, serverName }: { sourceFilter: ReactNode; scope: ServerHistoryScope; serverName: string }) {
  const weekdays = weekdayLabels()
  const [searchParams, setSearchParams] = useSearchParams()
  const [calendar, setCalendar] = useState<ServerHistoryCalendar | null>(null)
  const [calendarError, setCalendarError] = useState<string | null>(null)
  const [calendarLoading, setCalendarLoading] = useState(true)
  const [day, setDay] = useState<ServerHistoryDay | null>(null)
  const [dayError, setDayError] = useState<string | null>(null)
  const [dayLoading, setDayLoading] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const timeZone = calendar?.timeZone ?? day?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const today = todayInZone(timeZone)
  const rawDate = searchParams.get('date')
  const explicitDateIsInvalid = rawDate !== null && !validDate(rawDate)
  const month = monthKey(searchParams.get('month')) ?? (validDate(rawDate) ? rawDate.slice(0, 7) : today.slice(0, 7))
  const year = Number(month.slice(0, 4))
  const monthNumber = Number(month.slice(5, 7))
  const selectedDate = validDate(rawDate) ? rawDate : searchParams.get('month') ? null : today

  useEffect(() => {
    const controller = new AbortController()
    setCalendar(null); setCalendarError(null); setCalendarLoading(true)
    void getServerHistoryCalendar(scope, year, monthNumber, controller.signal).then((result) => {
      setCalendar(result); setCalendarLoading(false)
    }).catch((error: unknown) => {
      if (!isRequestCancelled(error)) { setCalendarError('The server history calendar is unavailable.'); setCalendarLoading(false) }
    })
    return () => controller.abort()
  }, [scope, year, monthNumber, reloadKey])

  useEffect(() => {
    if (!selectedDate || explicitDateIsInvalid) { setDay(null); setDayError(null); setDayLoading(false); return }
    const controller = new AbortController()
    setDay(null); setDayError(null); setDayLoading(true)
    void getServerHistoryDay(scope, selectedDate, controller.signal).then((result) => {
      setDay(result); setDayLoading(false)
    }).catch((error: unknown) => {
      if (!isRequestCancelled(error)) { setDayError('The selected server-history day could not be loaded.'); setDayLoading(false) }
    })
    return () => controller.abort()
  }, [scope, selectedDate, explicitDateIsInvalid, reloadKey])

  const cells = useMemo(() => {
    const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
    const firstWeekday = (new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay() + 6) % 7
    return [...Array.from({ length: firstWeekday }, () => null), ...Array.from({ length: daysInMonth }, (_, index) => index + 1)]
  }, [year, monthNumber])
  const calendarDays = new Map(calendar?.days.map((item) => [item.date, item]) ?? [])
  function chooseDate(date: string) {
    const next = new URLSearchParams(searchParams)
    next.set('date', date); next.set('month', date.slice(0, 7))
    setSearchParams(next, { preventScrollReset: true })
  }
  function chooseMonth(nextMonth: { year: number; month: number; key: string }) {
    const next = new URLSearchParams(searchParams)
    next.delete('date'); next.set('month', nextMonth.key)
    if (selectedDate?.startsWith(nextMonth.key)) next.set('date', selectedDate)
    setSearchParams(next, { preventScrollReset: true })
  }
  function goToday() {
    const next = new URLSearchParams(searchParams)
    next.set('month', today.slice(0, 7)); next.set('date', today)
    setSearchParams(next, { preventScrollReset: true })
  }
  const statusText = translateText(day?.status === 'observed' ? 'Observed' : day?.status === 'partial' ? 'Partial day' : day?.status === 'future' ? 'Future date' : 'No data', currentLocale())

  return <div className="page-stack machine-history-page">
    <PageHeading eyebrow={<><span data-no-translate>{serverName}</span> · persisted server history</>} title="Server history" description="Real samples from panel-owned process measurements and local status pings." actions={<Badge tone="neutral"><span data-no-translate>{timeZone}</span></Badge>} />
    {sourceFilter}
    {(calendarError || dayError) && <div className="monitor-offline-banner" role="status"><span><Wifi size={16} /><strong>Server history is unavailable</strong><small>{calendarError ?? dayError}</small></span><Button icon={RefreshCw} onClick={() => { setCalendarError(null); setDayError(null); setReloadKey((value) => value + 1) }}>Retry</Button></div>}
    {explicitDateIsInvalid && <div className="history-inline-error" role="alert">This history link contains an invalid calendar date.</div>}
    <div className="history-layout">
      <Card className="history-calendar-card">
        <div className="history-calendar-toolbar">
          <button className="icon-button" aria-label="Previous month" title="Previous month" onClick={() => chooseMonth(shiftMonth(year, monthNumber, -1))}><ChevronLeft size={18} /></button>
          <h2>{CalendarMonthHeading({ year, month: monthNumber, timeZone })}</h2>
          <button className="icon-button" aria-label="Next month" title="Next month" onClick={() => chooseMonth(shiftMonth(year, monthNumber, 1))}><ChevronRight size={18} /></button>
          <Button kind="quiet" icon={CalendarDays} onClick={goToday}>Today</Button>
        </div>
        {calendarLoading && <div className="calendar-loading" role="status">Loading saved server readings…</div>}
        {calendarError && <div className="history-inline-error" role="alert">The server history calendar could not be loaded.</div>}
        <div className="machine-calendar-grid" role="grid" aria-label={translateText(`${CalendarMonthHeading({ year, month: monthNumber, timeZone })} server history`, currentLocale())}>
          {weekdays.map((weekday) => <div className="calendar-weekday" role="columnheader" key={weekday}>{weekday}</div>)}
          {cells.map((dateNumber, index) => {
            if (dateNumber === null) return <div className="calendar-day-empty" role="gridcell" aria-hidden="true" key={`empty-${index}`} />
            const date = `${year}-${monthNumber.toString().padStart(2, '0')}-${dateNumber.toString().padStart(2, '0')}`
            const record = calendarDays.get(date)
            const status = record?.status ?? (date > today ? 'future' : 'no-data')
            const currentDay = date === today
            const selected = selectedDate === date
            const label = translateText(`${dateLabel(date, timeZone)}. ${status === 'observed' ? 'Data observed' : status === 'partial' ? 'Partial data' : status === 'future' ? 'Future date' : 'No data'}${record?.sampleCount ? `, ${record.sampleCount} samples` : ''}${record?.eventCount ? `, ${record.eventCount} events` : ''}`, currentLocale())
            const dayMeta = record?.sampleCount ? record.sampleCount.toLocaleString(currentLocale()) : record?.eventCount ? pluralCount(record.eventCount, currentLocale(), { en: ['event', 'events'], ru: ['событие', 'события', 'событий'] }) : status === 'future' ? translateText('Future', currentLocale()) : '—'
            return <div className="calendar-day-cell" role="gridcell" key={date}><button className={`calendar-day ${status} ${currentDay ? 'today' : ''} ${selected ? 'selected' : ''}`} aria-label={label} aria-pressed={selected} onClick={() => chooseDate(date)}><span className="calendar-day-number">{dateNumber}</span><span className="calendar-day-meta" data-no-translate={record?.sampleCount ? '' : undefined}>{dayMeta}</span><span className="calendar-day-marker" aria-hidden="true" /></button></div>
          })}
        </div>
        <div className="calendar-legend"><span><i className="observed" />Observed readings</span><span><i className="partial" />Partial collection</span><span><i className="no-data" />No samples</span></div>
        <div className="calendar-month-note">Collection gaps stay visible. Local calendar boundaries account for 23 and 25 hour DST days.</div>
      </Card>

      <Card className="history-day-card">
        {!selectedDate && <HistoryEmpty icon={<CalendarDays size={20} />} title="Select a day" text="Choose a date to see its stored server readings, uptime sessions and parsed events." />}
        {dayLoading && <HistoryEmpty icon={<RefreshCw size={18} />} title="Loading day" text="Reading stored server history." />}
        {dayError && <HistoryEmpty icon={<Wifi size={18} />} title="Day is unavailable" text={dayError} />}
        {day && selectedDate && !dayLoading && !dayError && <>
          <div className="history-day-heading"><div><div className="card-kicker"><Clock3 size={14} />{day.timeZone}</div><h2>{dateLabel(selectedDate, day.timeZone)}</h2></div><Badge tone={day.status === 'observed' ? 'good' : day.status === 'partial' ? 'warn' : 'neutral'}>{statusText}</Badge></div>
          {day.status === 'future' && <div className="history-status-note"><CalendarDays size={17} /><span><strong>Future date</strong><small>Samples will appear after a managed process or status ping records them.</small></span></div>}
          {day.status === 'no-data' && <div className="history-status-note"><CalendarDays size={17} /><span><strong>No server samples saved</strong><small>This day has no retained measurements or parsed server events.</small></span></div>}
          {day.summary && <>
            {day.status === 'partial' && <div className="history-status-note partial-note"><Clock3 size={17} /><span><strong>Partial collection · {coverageLabel(day.summary.coveragePercent)} observed</strong><small>Polling is intermittent; missing readings are not filled in.</small></span></div>}
            <div className="day-summary-grid server-day-summary">
              <DayStat icon={Cpu} label="Process CPU average / max" value={`${formatPercent(day.summary.cpuAveragePercent)} / ${formatPercent(day.summary.cpuMaximumPercent)}`} detail="Owned child process only" />
              <DayStat icon={MemoryStick} label="Peak process memory" value={formatBytes(day.summary.memoryPeakBytes)} detail="Verified owned process RSS" />
              <DayStat icon={Wifi} label="Peak players online" value={day.summary.playersPeak === null ? 'Unavailable' : day.summary.playersPeak.toLocaleString(currentLocale())} detail="Status ping count, not identities" />
              <DayStat icon={Clock3} label="Uptime in selected day" value={formatDuration(day.summary.uptimeSeconds)} detail={`${day.summary.sessionCount} recorded session${day.summary.sessionCount === 1 ? '' : 's'}`} />
              <DayStat icon={CalendarDays} label="Samples" value={day.summary.sampleCount.toLocaleString(currentLocale())} detail={`${coverageLabel(day.summary.coveragePercent)} minute coverage`} />
              <DayStat icon={Clock3} label="Coverage window" value={formatTimestamp(day.summary.firstSampleAt, day.timeZone)} detail={`through ${formatTimestamp(day.summary.lastSampleAt, day.timeZone)}`} />
            </div>
            <Card className="history-day-chart"><SectionHeading title="Owned process CPU" description="Minute-bucket average of measured child-process CPU. Dots show observed minutes; blank spans indicate no retained sample." /><ServerCpuChart points={day.points} window={day.window} /></Card>
          </>}
          <div className="history-events"><SectionHeading title="Server events" description="Conservative templates from owned output and verified process lifecycle." />{day.events.length ? day.events.map((event) => <div className="server-history-event" key={event.id}><span className={`activity-marker ${event.category === 'server' ? 'marker-good' : event.category === 'moderation' ? 'marker-warn' : ''}`} /><div><time>{formatTimestamp(event.occurredAt, day.timeZone)} · {event.serverName}</time><strong>{event.description}</strong><small>{event.category} · {event.confidence} confidence</small>{event.rawMessage && <details><summary>Original log line</summary><code>{event.rawMessage}</code></details>}</div></div>) : <p className="history-events-empty">No parsed server events recorded for this day.</p>}{day.eventsTruncated && <p className="history-events-empty">Showing the first 500 matching events; older entries remain in the bounded ledger.</p>}</div>
          <div className="history-events"><SectionHeading title="Uptime sessions" description="Time overlapping this local calendar day." />{day.sessions.length ? day.sessions.map((session) => <div className="server-history-session" key={session.id}><span className={`activity-marker ${session.outcome === 'crashed' ? 'marker-warn' : 'marker-good'}`} /><div><strong>{session.serverName} · {session.outcome}</strong><small>{formatTimestamp(session.startedAt, day.timeZone)} → {session.endedAt ? formatTimestamp(session.endedAt, day.timeZone) : 'still running'}</small></div><Badge tone={session.outcome === 'crashed' ? 'danger' : 'neutral'}>{formatDuration(session.durationInDaySeconds)}</Badge></div>) : <p className="history-events-empty">No server sessions overlap this day.</p>}{day.sessionsTruncated && <p className="history-events-empty">Showing 200 session details; uptime and session totals include every overlapping session.</p>}</div>
        </>}
      </Card>
    </div>
    <div className="history-footnote"><span className="footnote-dot" /> Player pings provide counts only; event parsing is limited to recognized owned-process lines.</div>
  </div>
}

function HistoryEmpty({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return <div className="history-day-empty"><span className="history-day-icon">{icon}</span><h2>{title}</h2><p>{text}</p></div>
}

function ServerCpuChart({ points, window, label }: { label?: string; points: Pick<ServerHistoryDay['points'][number], 'observedAt' | 'cpuAveragePercent'>[]; window: Pick<ServerHistoryDay['window'], 'from' | 'to'> }) {
  const t = useRemoteText()
  const measured = points.filter((point) => point.cpuAveragePercent !== null)
  if (!measured.length) return <div className="server-history-chart-empty">{t('CPU samples are unavailable for this interval.', 'Нет замеров CPU за этот интервал.')}</div>
  const duration = Date.parse(window.to) - Date.parse(window.from)
  const minimum = Math.min(...measured.map((point) => point.cpuAveragePercent!))
  const maximum = Math.max(...measured.map((point) => point.cpuAveragePercent!))
  return <div className="server-history-chart"><div className="server-history-chart-label"><span>100%</span><span>50%</span><span>0%</span></div><svg viewBox="0 0 640 160" role="img" aria-label={label ?? 'Server child process CPU history'}><title>{label ?? 'Owned server process CPU by observed minute, with gaps left blank'}</title><path d="M20 20H620M20 80H620M20 140H620" />{measured.map((point) => {
    const x = 20 + ((Date.parse(point.observedAt) - Date.parse(window.from)) / duration) * 600
    const y = 140 - (Math.min(100, point.cpuAveragePercent!) / 100) * 120
    return <circle key={point.observedAt} cx={x} cy={y} r="4" />
  })}</svg><div className="server-history-chart-range"><span>{formatPercent(minimum)} {t('min observed', 'минимум')}</span><strong>{formatPercent(maximum)} {t('max observed', 'максимум')}</strong></div></div>
}

function formatDuration(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours) return `${hours}h ${minutes}m`
  if (minutes) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

function coverageLabel(percentage: number): string {
  return percentage > 0 && percentage < 1 ? '<1%' : `${Math.round(percentage)}%`
}

function DayStat({ icon: Icon, label, value, detail }: { icon: typeof Cpu; label: string; value: ReactNode; detail: ReactNode }) {
  return <div className="day-stat"><span className="day-stat-icon"><Icon size={15} /></span><div><span>{label}</span><strong>{value}</strong><small>{detail}</small></div></div>
}

function RemoteHistoryPage({ sourceFilter, nodeId, serverId, name, timeZone }: {
  sourceFilter: ReactNode; nodeId: string; serverId: string | null; name: string; timeZone: string
}) {
  const t = useRemoteText()
  const { localRuntime }=useDeployment()
  const [search, setSearch] = useSearchParams()
  const today = todayInZone(timeZone)
  const dateParam = search.get('date')
  const monthParam = monthKey(search.get('month'))
  const invalidDate = dateParam !== null && !validDate(dateParam)
  const date = invalidDate ? null : validDate(dateParam) ? dateParam : monthParam ? null : today
  const month = monthParam ?? date?.slice(0, 7) ?? today.slice(0, 7)
  const year = Number(month.slice(0, 4))
  const monthNumber = Number(month.slice(5, 7))
  const [calendar, setCalendar] = useState<TelemetryCalendar | null>(null)
  const [history, setHistory] = useState<TelemetryHistory | null>(null)
  const [calendarError, setCalendarError] = useState(false)
  const [dayError, setDayError] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setCalendar(null)
    setCalendarError(false)
    void getTelemetryCalendar(nodeId, month, timeZone, serverId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setCalendar(value)
    }).catch(() => { if (!controller.signal.aborted) setCalendarError(true) })
    return () => controller.abort()
  }, [nodeId, serverId, month, timeZone, retry])
  useEffect(() => {
    const controller = new AbortController()
    setHistory(null)
    setDayError(false)
    if (date && date <= today) {
      void getTelemetryHistory(nodeId, date, timeZone, serverId, controller.signal).then((value) => {
        if (!controller.signal.aborted) setHistory(value)
      }).catch(() => { if (!controller.signal.aborted) setDayError(true) })
    }
    return () => controller.abort()
  }, [nodeId, serverId, date, timeZone, retry, today])
  const cells = useMemo(() => {
    const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
    const offset = (new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay() + 6) % 7
    return [...Array.from({ length: offset }, () => null), ...Array.from({ length: days }, (_, index) => index + 1)]
  }, [year, monthNumber])
  const days = new Map(calendar?.days.map((day) => [day.date, day.samples]))
  function setDate(nextDate: string | null, nextMonth: string) {
    const next = new URLSearchParams(search)
    next.set('month', nextMonth)
    if (nextDate) next.set('date', nextDate)
    else next.delete('date')
    setSearch(next, { preventScrollReset: true })
  }
  const visible = history?.date === date && history?.timeZone === timeZone ? history : null
  return <div className="page-stack machine-history-page">
    <PageHeading eyebrow={<span data-no-translate>{name}</span>} title={localRuntime?t('Remote history','Удалённая история'):t('Node history','История узла')} description={t('Saved observations from this node. Calendar dates follow the displayed timezone.', 'Сохранённые замеры этого узла. Даты показаны в указанном часовом поясе.')} actions={<Badge tone="neutral"><span data-no-translate>{timeZone}</span></Badge>} />
    {sourceFilter}
    {(calendarError || dayError) && <div className="monitor-offline-banner" role="status" data-no-translate><span><Wifi size={16} /><strong>{localRuntime?t('Remote history could not be loaded.','Не удалось загрузить удалённую историю.'):t('Node history could not be loaded.','Не удалось загрузить историю узла.')}</strong></span><Button icon={RefreshCw} onClick={() => setRetry((value) => value + 1)}>{t('Retry', 'Повторить')}</Button></div>}
    {invalidDate && <div className="history-inline-error" role="alert" data-no-translate>{t('This link contains an invalid date.', 'В ссылке указана неверная дата.')}</div>}
    <div className="history-layout">
      <Card className="history-calendar-card" data-no-translate>
        <div className="history-calendar-toolbar">
          <button className="icon-button" aria-label={t('Previous month', 'Предыдущий месяц')} onClick={() => setDate(null, shiftMonth(year, monthNumber, -1).key)}><ChevronLeft size={18} /></button>
          <h2>{CalendarMonthHeading({ year, month: monthNumber, timeZone: 'UTC' })}</h2>
          <button className="icon-button" aria-label={t('Next month', 'Следующий месяц')} onClick={() => setDate(null, shiftMonth(year, monthNumber, 1).key)}><ChevronRight size={18} /></button>
          <Button kind="quiet" icon={CalendarDays} onClick={() => setDate(today, today.slice(0, 7))}>{t('Today', 'Сегодня')}</Button>
        </div>
        {!calendar && !calendarError && <p className="calendar-loading" role="status">{t('Loading month…', 'Загрузка месяца…')}</p>}
        <div className="machine-calendar-grid" role="grid" aria-label={localRuntime?t('Remote telemetry calendar','Календарь удалённой телеметрии'):t('Node telemetry calendar','Календарь телеметрии узла')}>
          {weekdayLabels().map((weekday) => <div className="calendar-weekday" role="columnheader" key={weekday}>{weekday}</div>)}
          {cells.map((number, index) => {
            if (number === null) return <div className="calendar-day-empty" role="gridcell" aria-hidden="true" key={index} />
            const isoDay = `${month}-${String(number).padStart(2, '0')}`
            const count = days.get(isoDay)
            const observed = days.has(isoDay)
            const selected = date === isoDay
            return <div className="calendar-day-cell" role="gridcell" key={isoDay}>
              <button className={`calendar-day ${observed ? 'observed' : isoDay > today ? 'future' : 'no-data'} ${selected ? 'selected' : ''}`} aria-pressed={selected} aria-label={`${dateLabel(isoDay, 'UTC')}. ${observed ? t('Saved readings', 'Есть сохранённые замеры') : t('No saved readings', 'Нет сохранённых замеров')}`} onClick={() => setDate(isoDay, month)}>
                <span className="calendar-day-number">{number}</span>
                <span className="calendar-day-meta">{count ? count.toLocaleString(currentLocale()) : '—'}</span>
                <span className="calendar-day-marker" aria-hidden="true" />
              </button>
            </div>
          })}
        </div>
        <p className="calendar-month-note">{t('Missing readings are not filled with zeros.', 'Пропущенные замеры не заполняются нулями.')}</p>
      </Card>
      <Card className="history-day-card">
        {!date && <HistoryEmpty icon={<CalendarDays size={20} />} title={t('Select a day', 'Выберите день')} text={t('Choose a day to see saved readings and connectivity gaps.', 'Выберите день, чтобы увидеть замеры и разрывы связи.')} />}
        {date && date > today && <HistoryEmpty icon={<CalendarDays size={20} />} title={t('Future date', 'Будущая дата')} text={t('No observations exist for this date yet.', 'Для этой даты замеров ещё нет.')} />}
        {date && date <= today && !visible && !dayError && <HistoryEmpty icon={<RefreshCw size={18} />} title={t('Loading day', 'Загрузка дня')} text={t('Reading saved observations.', 'Загрузка сохранённых замеров.')} />}
        {date && dayError && <HistoryEmpty icon={<Wifi size={18} />} title={t('Day is unavailable', 'Данные за день недоступны')} text={t('Retry loading the observations.', 'Попробуйте загрузить замеры ещё раз.')} />}
        {visible && <RemoteDay key={visible.date + visible.timeZone} history={visible} isServer={serverId !== null} />}
      </Card>
    </div>
  </div>
}

function RemoteDay({ history, isServer }: { history: TelemetryHistory; isServer: boolean }) {
  const t = useRemoteText()
  const { summary, date, timeZone } = history
  const observed = summary.samples > 0 || summary.playersAvg !== null || summary.observedRunningMs > 0
  const [eventLimit, setEventLimit] = useState(30)
  const [outageLimit, setOutageLimit] = useState(30)
  const gapLabel = (reason: TelemetryHistory['outages'][number]['reason']) => reason === 'sampling'
    ? t('Readings missing while the node was connected', 'Связь была, но замеров не поступало')
    : reason === 'panel_restart' ? t('Observation interrupted by panel restart', 'Наблюдение прервано перезапуском панели')
      : t('Connection unavailable', 'Связь недоступна')
  const stamp = (at: number) => formatTimestamp(new Date(at).toISOString(), timeZone)
  const optionalCount = (value: number | null) => value === null ? '—' : value.toLocaleString(currentLocale(), { maximumFractionDigits: 1 })
  const interval = { from: new Date(history.from).toISOString(), to: new Date(history.to).toISOString() }
  const points = history.points.map((point) => ({ observedAt: new Date(point.at).toISOString(), cpuAveragePercent: point.cpuAvg }))
  const eventLabel = (kind: string) => {
    if (kind === 'server_started') return t('Server started', 'Сервер запущен')
    if (kind === 'server_stopped') return t('Server stopped', 'Сервер остановлен')
    if (kind === 'server_crashed') return t('Server crashed', 'Аварийное завершение сервера')
    return t('Process observation interrupted', 'Наблюдение за процессом прервано')
  }
  return <div data-no-translate>
    <div className="history-day-heading"><div><div className="card-kicker"><Clock3 size={14} />{timeZone}</div><h2>{dateLabel(date, 'UTC')}</h2></div></div>
    {!observed ? <p className="history-events-empty">{t('No verified readings for this day.', 'За этот день нет подтверждённых замеров.')}</p> : <>
      <div className="day-summary-grid server-day-summary">
        <DayStat icon={Cpu} label={t('CPU average / peak', 'CPU среднее / пик')} value={`${telemetryPercent(summary.cpuAvg)} / ${telemetryPercent(summary.cpuPeak)}`} detail={t('Observed readings only', 'Только фактические замеры')} />
        <DayStat icon={MemoryStick} label={t('RAM average / peak', 'Память средняя / пик')} value={`${telemetryBytes(summary.ramAvg)} / ${telemetryBytes(summary.ramPeak)}`} detail={isServer ? t('Owned Minecraft process RSS', 'RSS управляемого процесса Minecraft') : t('Host memory used', 'Занятая память узла')} />
        {isServer && <>
          <DayStat icon={Wifi} label={t('Players average / daily peak', 'Игроки: среднее / пик за день')} value={`${optionalCount(summary.playersAvg)} / ${optionalCount(summary.playersPeak)}`} detail={t('Observed player counts', 'По фактическим замерам')} />
          <DayStat icon={Clock3} label={t('Observed uptime (h:mm:ss)', 'Подтверждённое время работы (ч:мм:сс)')} value={telemetryDuration(summary.observedRunningMs / 1000)} detail={t('Excludes unobserved periods', 'Без периодов, по которым нет данных')} />
        </>}
        <DayStat icon={CalendarDays} label={t('Resource samples', 'Замеры ресурсов')} value={optionalCount(summary.samples)} detail={t('Saved readings', 'Сохранённые замеры')} />
      </div>
      <Card className="history-day-chart"><SectionHeading title={t('CPU by observed interval', 'CPU по интервалам наблюдения')} /><ServerCpuChart points={points} window={interval} label={t('CPU history with gaps left blank', 'История CPU: пробелы не заполнены')} /></Card>
    </>}
    {isServer && <div className="history-events">
      <SectionHeading title={t('Server events', 'События сервера')} />
      {history.events.length ? history.events.slice(0, eventLimit).map((event) => <div className="server-history-event" key={`${event.at}:${event.serverId}:${event.type}`}><i className="activity-marker" /><div><time>{stamp(event.at)}</time><strong>{eventLabel(event.type)}</strong></div></div>) : <p className="history-events-empty">{t('No recorded lifecycle events.', 'События процесса не зарегистрированы.')}</p>}
      {history.events.length > eventLimit && <Button kind="quiet" onClick={() => setEventLimit((limit) => limit + 30)}>{t('Show more events', 'Показать ещё события')}</Button>}
    </div>}
    <div className="history-events">
      <SectionHeading title={t('Node connectivity gaps', 'Разрывы связи с узлом')} description={t('Losing the connection does not mean Minecraft stopped.', 'Потеря связи не означает остановку Minecraft.')} />
      {history.outages.length ? history.outages.slice(0, outageLimit).map((period) => <div className="server-history-session" key={`${period.from}:${period.to}`}><i className="activity-marker marker-warn" /><div><strong>{gapLabel(period.reason)}</strong><small>{stamp(period.from)} → {period.to === null ? t('No recorded end', 'Окончание не зафиксировано') : stamp(period.to)}</small></div></div>) : <p className="history-events-empty">{t('No recorded connection gaps for this day.', 'Разрывы связи за этот день не зарегистрированы.')}</p>}
      {history.outages.length > outageLimit && <Button kind="quiet" onClick={() => setOutageLimit((limit) => limit + 30)}>{t('Show more gaps', 'Показать ещё разрывы')}</Button>}
    </div>
  </div>
}
