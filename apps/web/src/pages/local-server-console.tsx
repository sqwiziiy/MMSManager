import { WorkspaceConsoleToolbar } from '../components/workspace-console-toolbar'
import { ConsoleRows } from '../components/console-rows'
import { currentLocale, pluralCount } from '../i18n/catalog'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertTriangle, ArrowDownToLine, Clock3, FileText, RefreshCw, ScrollText, Send, Shield, Terminal, Wifi } from 'lucide-react'
import type { ServerConsoleEntry, ServerConsoleSession, ServerRuntime } from '@mmsmanager/shared'
import { getServerConsole, getServerConsoleSessions, remoteWorkspaceBase, sendLocalServerCommand } from '../api/servers'
import { ApiRequestError } from '../api/client'
import { translateText } from '../i18n/catalog'
import { useUiPreferences } from '../i18n/locale-context'
import { Badge, Button, Card, SectionHeading } from '../components/ui'

import { statusLabel } from './server-status-label'

function useConsoleHistory(serverId: string, runtimeStatus: string, nodeId?:string, search?:string, severity?:string, generation?:string) {
  const [sessions, setSessions] = useState<ServerConsoleSession[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [entries, setEntries] = useState<ServerConsoleEntry[]>([])
  const [olderThan, setOlderThan] = useState<number | null>(null)
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const cursor = useRef(0)
  const selectionVersion = useRef(0)
  const selected = sessions.find((session) => session.id === sessionId) ?? null
  const refreshSessions = useCallback(async (signal?: AbortSignal) => {
    const next = await getServerConsoleSessions(serverId, signal,nodeId)
    if (signal?.aborted) return next
    setSessions(next)
    setSessionId((current) => next.some((session) => session.id === current)
      ? current
      : next.find((session) => session.live)?.id ?? next[0]?.id ?? null)
    setError(null)
    return next
  }, [serverId,nodeId])

  useEffect(() => {
    const controller = new AbortController()
    void refreshSessions(controller.signal).catch((issue: unknown) => {
      if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : 'Console sessions are unavailable.')
    })
    return () => controller.abort()
  }, [refreshSessions, runtimeStatus,generation])

  const hasLiveSession = sessions.some((session) => session.live)
  useEffect(() => {
    if (runtimeStatus !== 'starting' || hasLiveSession) return
    const timer = window.setInterval(() => {
      void refreshSessions().catch((issue: unknown) => setError(issue instanceof Error ? issue.message : 'Console sessions are unavailable.'))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [runtimeStatus, hasLiveSession, refreshSessions])

  useEffect(() => {
    const version = selectionVersion.current + 1
    selectionVersion.current = version
    cursor.current = 0
    setEntries([])
    setOlderThan(null)
    setLoadedSessionId(null)
    setError(null)
    if (!sessionId) return
    let active = true
    const controller = new AbortController()
    void getServerConsole(serverId, { sessionId, after: 0, limit: 200, signal: controller.signal,search,severity },nodeId).then((result) => {
      if (!active || version !== selectionVersion.current) return
      if (result.sessionId !== sessionId) throw new Error('The server returned a different console session.')
      setEntries(result.entries)
      cursor.current = result.scannedThrough ?? result.entries.at(-1)?.id ?? 0
      setOlderThan(result.olderThan)
      setLoadedSessionId(sessionId)
    }).catch((issue: unknown) => {
      if (active && !controller.signal.aborted) setError(issue instanceof Error ? issue.message : 'Process output is unavailable.')
    })
    return () => { active = false; controller.abort() }
  }, [serverId, nodeId,search,severity,sessionId])

  useEffect(() => {
    if (!sessionId || !selected?.live || loadedSessionId !== sessionId) return
    let active = true
    let timer = 0
    let controller: AbortController | null = null
    let retryDelay = 1000
    const poll = async () => {
      controller = new AbortController()
      try {
        for (let page = 0; page < 5 && active; page += 1) {
          const result = await getServerConsole(serverId, { sessionId, after: cursor.current, limit: 200, signal: controller.signal,search,severity },nodeId)
          if (!active) return
          if (result.sessionId !== sessionId) throw new Error('The server returned a different console session.')
          if (result.entries.length) {
            const latest = result.entries.at(-1)!.id
            cursor.current = Math.max(cursor.current, latest)
            setEntries((current) => {
              const known = new Set(current.map((entry) => entry.id))
              return [...current, ...result.entries.filter((entry) => !known.has(entry.id))].sort((left, right) => left.id - right.id).slice(-2000)
            })
          }
          if(result.scannedThrough!==undefined)cursor.current=Math.max(cursor.current,result.scannedThrough)
          if (result.nextAfter === null || !result.entries.length) break
        }
        if (!active) return
        retryDelay = 1000
        setError(null)
        timer = window.setTimeout(() => void poll(), 1000)
      } catch (issue) {
        if (!active || controller.signal.aborted) return
        setError(issue instanceof Error ? issue.message : 'Process output is unavailable.')
        if(nodeId&&issue instanceof ApiRequestError&&[401,403,404].includes(issue.status)){
          setEntries([]);setSessions([]);setSessionId(null);setOlderThan(null);setLoadedSessionId(null)
          return
        }
        retryDelay = Math.min(retryDelay * 2, 15_000)
        timer = window.setTimeout(() => void poll(), retryDelay)
      }
    }
    timer = window.setTimeout(() => void poll(), 1000)
    return () => { active = false; window.clearTimeout(timer); controller?.abort() }
  }, [serverId, nodeId,search,severity,sessionId, selected?.live, loadedSessionId])

  const loadOlder = useCallback(async () => {
    if (!sessionId || olderThan === null) return 0
    const version = selectionVersion.current
    const result = await getServerConsole(serverId, { sessionId, before: olderThan, limit: 200,search,severity },nodeId)
    if (version !== selectionVersion.current) return 0
    if (result.sessionId !== sessionId) throw new Error('The server returned a different console session.')
    setEntries((current) => {
      const known = new Set(current.map((entry) => entry.id))
      return [...result.entries.filter((entry) => !known.has(entry.id)), ...current].sort((left, right) => left.id - right.id)
    })
    setOlderThan(result.olderThan)
    return result.entries.length
  }, [serverId, nodeId,search,severity,sessionId, olderThan])

  return { sessions, sessionId, setSessionId, selected, entries, olderThan, loadedSessionId, error, setError, refreshSessions, loadOlder }
}

function useLogTail(entries: ServerConsoleEntry[], sessionId: string | null) {
  const viewport = useRef<HTMLDivElement>(null)
  const [autoFollow, setAutoFollow] = useState(true)
  const [newLines, setNewLines] = useState(0)
  const lastId = useRef(0)
  useEffect(() => {
    lastId.current = 0
    setAutoFollow(true)
    setNewLines(0)
  }, [sessionId])
  useEffect(() => {
    const latest = entries.at(-1)?.id ?? 0
    const previous = lastId.current
    if (previous > 0 && latest > previous && !autoFollow) {
      setNewLines((current) => current + entries.filter((entry) => entry.id > previous).length)
    }
    lastId.current = latest
    if (autoFollow && viewport.current) {
      viewport.current.scrollTop = viewport.current.scrollHeight
      setNewLines(0)
    }
  }, [entries, autoFollow])
  const onScroll = useCallback(() => {
    const element = viewport.current
    if (element && autoFollow && element.scrollHeight - element.scrollTop - element.clientHeight > 48) {
      setAutoFollow(false)
      setNewLines(0)
    }
  }, [autoFollow])
  const jumpToLatest = useCallback(() => {
    setAutoFollow(true)
    setNewLines(0)
    requestAnimationFrame(() => { if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight })
  }, [])
  return { viewport, autoFollow, setAutoFollow, newLines, setNewLines, onScroll, jumpToLatest }
}

function sessionOutcomeLabel(outcome: ServerConsoleSession['outcome']) {
  return translateText(({ running: 'Running', stopped: 'Stopped', crashed: 'Crashed', interrupted: 'Interrupted', legacy: 'Older entries' })[outcome], currentLocale())
}

function ConsoleSessionPicker({ sessions, sessionId, onChange }: { sessions: ServerConsoleSession[]; sessionId: string | null; onChange: (id: string) => void }) {
  if (!sessions.length) return null
  return <label className="console-session-picker"><Clock3 size={14} /><span>{translateText('Session', currentLocale())}</span><select aria-label={translateText('Choose process session', currentLocale())} value={sessionId ?? ''} onChange={(event) => onChange(event.target.value)}>
    {sessions.map((session) => <option key={session.id} value={session.id}>{session.live ? translateText('Current session · Live', currentLocale()) : `${new Date(session.startedAt).toLocaleString(currentLocale())} · ${sessionOutcomeLabel(session.outcome)}`}</option>)}
  </select></label>
}

function LogFollowControls({ autoFollow, newLines, onToggle, onJump }: { autoFollow: boolean; newLines: number; onToggle: () => void; onJump: () => void }) {
  return <div className="log-follow-controls">
    <Button kind={autoFollow ? 'secondary' : 'quiet'} onClick={onToggle}>{autoFollow ? translateText('Auto-follow on', currentLocale()) : translateText('Auto-follow off', currentLocale())}</Button>
    {!autoFollow && newLines > 0 && <Button kind="primary" icon={ArrowDownToLine} onClick={onJump}>{pluralCount(newLines, currentLocale(), { en: ['new line', 'new lines'], ru: ['новая строка', 'новые строки', 'новых строк'] })} · {translateText('Jump to latest', currentLocale())}</Button>}
  </div>
}

export function LocalConsole({ serverId, runtime, canSendCommands,nodeId,generation,sendRemote }: { serverId: string; runtime: Pick<ServerRuntime,'status'|'ready'> | null; canSendCommands: boolean;nodeId?:string; generation?:string;sendRemote?:(command:string,generation:string)=>Promise<void> }) {
  const { language } = useUiPreferences()
  const t = (en: string, ru: string) => language === 'ru' ? ru : en
  const history = useConsoleHistory(serverId, runtime?.status ?? 'unavailable',nodeId,undefined,undefined,generation)
  const tail = useLogTail(history.entries, history.sessionId)
  const [command, setCommand] = useState('')
  const [sending, setSending] = useState(false)
  const [recall,setRecall]=useState<string[]>([]), recallIndex=useRef(-1)
  const [search,setSearch]=useState(''),[level,setLevel]=useState('all'),[hidden,setHidden]=useState(0),[copyState,setCopyState]=useState('')
  useEffect(()=>{setHidden(0);setCopyState('')},[history.sessionId])
  const visible=history.entries.filter(e=>e.id>hidden && (level==='all'||e.severity===level)&&e.message.toLowerCase().includes(search.toLowerCase()))
  const readySession = Boolean(history.selected?.live && canSendCommands && !history.error && (!nodeId || generation==='running:'+history.sessionId) && runtime?.status === 'running' && runtime.ready)
  const liveSession = Boolean(history.selected?.live && !history.error && runtime?.status!=='unavailable')
  async function submit(event: FormEvent) {
    event.preventDefault()
    const value = command
    if (!value.trim() || !readySession || sending) return
    setSending(true)
    try {
      if(nodeId){
        if(!sendRemote||!generation||generation!=='running:'+history.sessionId)return
        await sendRemote(value,generation)
      }else await sendLocalServerCommand(serverId, value)
      setRecall(old=>[value,...old.filter(x=>x!==value)].slice(0,40)); recallIndex.current=-1
      setCommand('')
      history.setError(null)
    } catch (issue) { history.setError(issue instanceof Error ? issue.message : 'The command could not be sent.') }
    finally { setSending(false) }
  }
  return <div className="local-console-layout"><Card className="local-console-card"><WorkspaceConsoleToolbar live={liveSession} title={liveSession ? translateText(runtime?.ready ? 'Connected to owned process' : 'Owned process starting', currentLocale()) : translateText(statusLabel(runtime?.status ?? 'unavailable'), currentLocale())} detail={pluralCount(history.entries.length, currentLocale(), { en: ['retained line loaded', 'retained lines loaded'], ru: ['строка загружена', 'строки загружено', 'строк загружено'] })} state={translateText(liveSession ? 'Live output' : 'Session history', currentLocale())} />
    <div className="local-console-controls"><ConsoleSessionPicker sessions={history.sessions} sessionId={history.sessionId} onChange={history.setSessionId} /><LogFollowControls autoFollow={tail.autoFollow} newLines={tail.newLines} onToggle={() => { if (tail.autoFollow) { tail.setAutoFollow(false); tail.setNewLines(0) } else tail.jumpToLatest() }} onJump={tail.jumpToLatest} /></div>
    {history.error && <div className="local-inline-error" role="status">{history.error}<Button icon={RefreshCw} onClick={() => void history.refreshSessions()}>Retry</Button></div>}
    <div className="local-console-controls">
      <label className="inline-search"><ScrollText size={14}/><input aria-label={t('Search console','Поиск в консоли')} placeholder={t('Search output','Поиск по выводу')} maxLength={120} value={search} onChange={e=>setSearch(e.target.value)}/></label>
      <select className="console-severity-select" aria-label={t('Console severity','Уровень вывода')} value={level} onChange={e=>setLevel(e.target.value)}>{[['all','All levels','Все уровни'],['info','INFO','Информация'],['warn','WARN','Предупреждения'],['error','ERROR','Ошибки'],['debug','DEBUG','Отладка'],['unknown','UNKNOWN','Неизвестный уровень']].map(([value,en,ru])=><option key={value} value={value}>{t(en!,ru!)}</option>)}</select>
      <Button kind="quiet" disabled={!visible.length} onClick={()=>setHidden(history.entries.at(-1)?.id??0)}>{t('Clear view','Очистить экран')}</Button>
      <Button kind="quiet" disabled={!visible.length} onClick={()=>{void navigator.clipboard?.writeText(visible.map(e=>e.message).join('\n')).then(()=>setCopyState(t('Copied','Скопировано')),()=>setCopyState(t('Copy unavailable','Копирование недоступно')))}}>{t('Copy output','Скопировать вывод')}</Button><small role="status">{copyState}</small>
    </div>
    <div className="console-output local-console-output" ref={tail.viewport} onScroll={tail.onScroll} role="log" aria-label={nodeId?t('Minecraft process output','Вывод процесса Minecraft'):'Local server process output'} aria-live="polite" aria-relevant="additions text">
      {visible.length ? <ConsoleRows rows={visible.map((entry) => ({ id: entry.id, time: new Date(entry.occurredAt).toLocaleTimeString(currentLocale()), tag: entry.source === 'stdout' ? 'OUT' : entry.source === 'stderr' ? 'ERR' : entry.source.toUpperCase(), severity: entry.severity, message: entry.message }))} /> : <div className="local-console-empty"><Terminal size={22} /><strong>{history.sessions.length ? 'No output in this session' : 'Waiting for an owned process session'}</strong><span>{history.sessions.length ? 'Choose another launch to inspect its retained output.' : 'Console output appears after the managed process starts.'}</span></div>}
    </div>
    {nodeId&&<small>{t('Commands can change worlds and permissions. Delivery to stdin does not confirm the game result.', 'Команды могут менять миры и права. Передача в stdin не подтверждает результат в игре.')}</small>}
    <form className="console-input-row local-command-row" onSubmit={(event) => void submit(event)}><span className="console-prompt">&gt;</span><input value={command} onChange={(event) => setCommand(event.target.value)} onKeyDown={e=>{
      if(!['ArrowUp','ArrowDown'].includes(e.key)||!recall.length)return
      e.preventDefault();recallIndex.current=Math.max(-1,Math.min(recall.length-1,recallIndex.current+(e.key==='ArrowUp'?1:-1)));setCommand(recall[recallIndex.current]??'')
    }} maxLength={nodeId?2048:256} disabled={!readySession || sending} placeholder={readySession ? t('Enter a Minecraft server command', 'Введите команду для сервера Minecraft') : t('Commands require a ready owned server', 'Для команд требуется готовый сервер, запущенный панелью')} aria-label={t('Minecraft server command', 'Команда серверу Minecraft')} /><kbd data-no-translate>Enter</kbd><Button kind="primary" disabled={!readySession || !command.trim() || sending} icon={Send}>{sending ? t('Sending…', 'Отправка…') : t('Send', 'Отправить')}</Button></form>
  </Card><div className="local-console-side"><Card><SectionHeading title="Output source" description={nodeId?t("Captured on the node from its owned Java process.","Вывод Java-процесса на выбранном узле."):"Captured from the panel-owned Java child process."} /><div className="local-source-list"><div><Wifi size={15} /><span>stdout and stderr</span></div><div><FileText size={15} /><span>Stored locally with bounded rotation</span></div><div><Shield size={15} /><span>Browser input goes to Minecraft stdin, never a shell</span></div></div></Card><div className="local-detail-callout"><AlertTriangle size={15} /><span>Commands are sent only while the process is ready and owned. Output is capped for display; raw logs remain in the private application data directory.</span></div></div></div>
}

export function LocalLogs({ serverId, runtimeStatus,nodeId,canDownload=true }: { serverId: string; runtimeStatus: string;nodeId?:string;canDownload?:boolean }) {
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState('all')
  const [settled,setSettled]=useState(''); useEffect(()=>{const t=setTimeout(()=>setSettled(query.trim()),300);return()=>clearTimeout(t)},[query])
  const history = useConsoleHistory(serverId, runtimeStatus,nodeId,nodeId?settled:undefined,nodeId&&level!=='all'?level:undefined)
  const tail = useLogTail(history.entries, history.sessionId)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [olderError, setOlderError] = useState<string | null>(null)
  const filtered = useMemo(() => history.entries.filter((entry) => (level === 'all' || entry.severity === level) && `${entry.message} ${entry.source}`.toLowerCase().includes(query.toLowerCase())), [history.entries, level, query])
  async function loadOlder() {
    const viewport = tail.viewport.current
    const oldHeight = viewport?.scrollHeight ?? 0
    const oldTop = viewport?.scrollTop ?? 0
    tail.setAutoFollow(false)
    tail.setNewLines(0)
    setLoadingOlder(true); setOlderError(null)
    try {
      await history.loadOlder()
      requestAnimationFrame(() => { if (viewport) viewport.scrollTop = oldTop + viewport.scrollHeight - oldHeight })
    } catch (issue) { setOlderError(issue instanceof Error ? issue.message : 'Earlier process output could not be loaded.') }
    finally { setLoadingOlder(false) }
  }
  return <Card className="logs-card local-logs-card"><div className="logs-toolbar"><div className="filter-tabs" role="tablist" aria-label="Filter process log severity">{['all', 'info', 'warn', 'error', 'debug',...(nodeId?['unknown']:[])].map((item) => <button key={item} role="tab" aria-selected={level === item} className={level === item ? 'selected' : ''} onClick={() => setLevel(item)}>{item === 'all' ? 'All' : <span data-no-translate>{item.toUpperCase()}</span>}</button>)}</div><label className="inline-search"><ScrollText size={15} /><input maxLength={120} aria-label={nodeId?'Search node process logs':'Search local process logs'} placeholder="Search output" value={query} onChange={(event) => setQuery(event.target.value)} /></label></div>
    <div className="local-logs-session-row"><ConsoleSessionPicker sessions={history.sessions} sessionId={history.sessionId} onChange={history.setSessionId} /><LogFollowControls autoFollow={tail.autoFollow} newLines={tail.newLines} onToggle={() => { if (tail.autoFollow) { tail.setAutoFollow(false); tail.setNewLines(0) } else tail.jumpToLatest() }} onJump={tail.jumpToLatest} /></div>
    {history.error && <div className="local-inline-error" role="status">{history.error}<Button icon={RefreshCw} onClick={() => void history.refreshSessions()}>Retry</Button></div>}
    {olderError && <div className="local-inline-error" role="status">{olderError}</div>}
    {history.olderThan !== null && <div className="logs-load-older"><Button kind="quiet" icon={ArrowDownToLine} disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? 'Loading…' : 'Load earlier lines'}</Button></div>}
    {filtered.length ? <div className="logs-list" ref={tail.viewport} onScroll={tail.onScroll} role="log" aria-label={nodeId?'Node process logs':translateText('Local server process logs', currentLocale())} aria-live="polite">{filtered.map((entry) => <div className="log-row" key={entry.id}><time title={entry.eventClock ? (currentLocale().startsWith('ru')?'Время в строке: ':'Event clock: ')+entry.eventClock : undefined}>{new Date(entry.receivedAt??entry.occurredAt).toLocaleString(currentLocale())}</time><Badge tone={entry.severity === 'error' ? 'danger' : entry.severity === 'warn' ? 'warn' : 'neutral'}><span data-no-translate>{entry.severity.toUpperCase()}</span></Badge><span className="log-message">{entry.message}</span><span className="log-source" data-no-translate>{entry.source}</span></div>)}</div> : <div className="local-console-empty"><ScrollText size={21} /><strong>{history.entries.length ? 'No matching process output' : 'No process output in this session'}</strong><span>{history.entries.length ? 'Clear the search or change the level filter.' : 'Older sessions remain available here after a panel-owned server stops.'}</span></div>}
    {canDownload&&history.selected&&<a className="text-link" download href={(nodeId?remoteWorkspaceBase(nodeId,serverId)+'/download':'/api/v1/servers/'+encodeURIComponent(serverId)+'/console/download')+'?sessionId='+encodeURIComponent(history.selected.id)}>{currentLocale().startsWith('ru')?'Скачать журнал сессии (JSONL)':'Download session log (JSONL)'}</a>}
    <div className="logs-foot"><span>{filtered.length} of {history.entries.length} loaded entries</span><span>{history.selected ? `${new Date(history.selected.startedAt).toLocaleString(currentLocale())} · ${sessionOutcomeLabel(history.selected.outcome)}` : 'Private local log history'}</span></div>
  </Card>
}
