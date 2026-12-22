import { useEffect, useState, type FormEvent } from 'react'
import { ChevronRight, FolderSearch, Network } from 'lucide-react'
import { Link } from 'react-router-dom'
import { requestRemoteCommand, type RemoteCommand, type RemoteState, type RuntimeNode } from '../api/remote-servers'
import { useRemoteReceipt, useRemoteText } from '../lib/use-remote-servers'
import { Badge, Button, Card, Field, SectionHeading } from './ui'
import { SoftwareIdentity } from './software-identity'
import './remote-server-ui.css'

export function RemoteStateBadge({ state, online }: { state: RemoteState; online: boolean }) {
  const t = useRemoteText()
  const labels = {
    starting: t('Starting', 'Запускается'), running: t('Running', 'Работает'),
    stopping: t('Stopping', 'Останавливается'), stopped: t('Stopped', 'Остановлен'),
    crashed: t('Crashed', 'Аварийно завершён'), error: t('Error', 'Ошибка'),
    'external/unmanaged': t('Not managed', 'Не управляется'), unavailable: t('Unavailable', 'Недоступно'),
  }
  return <Badge tone={!online ? 'warn' : state === 'running' ? 'good' : ['crashed','error'].includes(state) ? 'danger' : 'neutral'}>
    {online ? labels[state] : t('Offline', 'Не в сети')}
  </Badge>
}

export function RemoteReceiptNotice({ command, lost,stdinOnly=false }: { command: RemoteCommand; lost: boolean;stdinOnly?:boolean }) {
  const t = useRemoteText()
  const labels: Record<string, string> = {
    unconfirmed: t('Checking whether the panel accepted the command. Do not send it again.', 'Проверяем, приняла ли панель команду. Не отправляйте её повторно.'),
    queued: t('Queued on panel', 'В очереди панели'),
    received: t('Accepted by node', 'Принято узлом'),
    succeeded: stdinOnly ? t('Delivered to Minecraft stdin. Check the game output for the result.', 'Передано в stdin Minecraft. Результат проверьте по выводу игры.') : t('Command completed', 'Команда выполнена'),
    failed: t('Command failed', 'Команда завершилась ошибкой'),
    unknown: t('Result uncertain. Check the current server state before retrying.', 'Результат неизвестен. Проверьте текущее состояние сервера перед повтором.'),
    expired: t('Command expired without a confirmed result.', 'Срок команды истёк без подтверждённого результата.'),
  }
  return <p role="status" className="remote-receipt" data-no-translate>
    <strong>{lost ? t('Connection lost while checking the result. It was not sent again.', 'Связь потеряна при проверке результата. Команда не отправлена повторно.') : (labels[command.status] ?? labels['unknown'])}</strong>
    {command.error && <small>{command.error}</small>}
  </p>
}

export function RemoteServerSection({ nodes, failed, query, filter }: {
  nodes: RuntimeNode[]; failed: boolean; query: string; filter: 'All servers' | 'Running' | 'Other'
}) {
  const t = useRemoteText()
  const [importOpen, setImportOpen] = useState(false)
  const entries = nodes.flatMap(node => node.servers.map(server => ({ node, server }))).filter(({ node, server }) => {
    const running = !failed && node.online && server.state === 'running'
    return (filter === 'All servers' || (filter === 'Running' ? running : !running))
      && (node.name + ' ' + server.name + ' ' + server.software + ' ' + (server.version ?? '')).toLowerCase().includes(query.toLowerCase())
  })
  const connected = failed ? [] : nodes.filter(node => node.online)
  if (nodes.length === 0 && !failed) return null
  return <section className="local-server-section remote-server-section" aria-label={t('Remote servers','Удалённые серверы')} data-no-translate>
    <SectionHeading title={t('Remote servers','Удалённые серверы')} action={connected.length > 0 && <Button icon={FolderSearch} onClick={() => setImportOpen(true)}>{t('Import from node','Импорт с узла')}</Button>} />
    {failed && <p role="status">{t('Cannot refresh remote inventory. Live status is unavailable.', 'Не удалось обновить удалённый реестр. Актуальный статус недоступен.')}</p>}
    {entries.length === 0 && nodes.length > 0 && <p>{t('No remote servers match this view.', 'В этом списке пока нет удалённых серверов.')}</p>}
    <div className="local-server-grid">
      {entries.map(({node,server}) => <Link className="local-server-card-link" key={node.id + ':' + server.id} to={`/servers/nodes/${node.id}/${server.id}/overview`}>
        <Card className="local-server-card">
          <div className="local-server-card-header"><span className="local-server-icon"><Network size={17} /></span><div><strong>{server.name}</strong><small>{node.name}</small></div><RemoteStateBadge state={server.state} online={node.online && !failed} /></div>
          <div className="local-server-facts"><div><span>{t('Software','Ядро')}</span><strong><SoftwareIdentity software={server.software} version={server.version} /></strong></div><div><span>{t('Game port','Игровой порт')}</span><strong>{server.port ?? '—'}</strong></div></div>
          <div className="local-server-card-footer"><span>{server.managed ? t('Agent managed','Управляется агентом') : t('Read only','Только чтение')}</span><span>{t('Open details','Открыть')} <ChevronRight size={13} /></span></div>
        </Card>
      </Link>)}
    </div>
    {importOpen && <RemoteImportDialog nodes={connected} close={() => setImportOpen(false)} />}
  </section>
}

function RemoteImportDialog({nodes, close}: {nodes:RuntimeNode[];close:()=>void}) {
  const t = useRemoteText()
  const [target,setTarget] = useState(nodes[0]?.id ?? '')
  const [folder,setFolder] = useState('')
  const [name,setName] = useState('')
  const [accept,setAccept] = useState(false)
  const [trust,setTrust] = useState(false)
  const archive = /[.]zip$/i.test(folder.trim())
  const [job,setJob] = useState<RemoteCommand|null>(null)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState(false)
  const lost = useRemoteReceipt(target,job,setJob)
  const available = nodes.some(n=>n.id===target)
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!busy)close()}
    window.addEventListener('keydown',key)
    return()=>window.removeEventListener('keydown',key)
  },[close,busy])
  const submit=async(e:FormEvent)=>{
    e.preventDefault()
    if(busy||job||!available||!name.trim()||(archive&&(!accept||!trust))||!/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,63}$/.test(folder.trim()))return
    setBusy(true);setError(false)
    try { setJob(await requestRemoteCommand(target,{type:'import',name:name.trim(),folder:folder.trim(),minMemoryMb:512,maxMemoryMb:1024,...(archive&&accept&&trust?{acceptEula:true,trustExecutable:true}:{})})) }
    catch { setError(true) } finally {setBusy(false)}
  }
  return <div className="overlay-scrim" data-no-translate>
    <section className="local-file-dialog remote-import-dialog" role="dialog" aria-modal="true" aria-labelledby="remote-import-title">
      <h3 id="remote-import-title">{t('Import from node','Импорт с узла')}</h3>
      <p>{t('Enter a folder or a ZIP staged by the operator inside the node’s approved import directory. A folder is registered read only.', 'Введите имя папки или ZIP, размещённого оператором в разрешённом каталоге импорта узла. Папка регистрируется только для чтения.')}</p>
      <form onSubmit={submit}>
        <Field label={t('Target node','Узел')}><select value={target} onChange={e=>setTarget(e.target.value)} disabled={busy||!!job}>
          {!available&&<option value={target}>{t('Offline','Не в сети')}</option>}
          {nodes.map(n=><option key={n.id} value={n.id}>{n.name}</option>)}
        </select></Field>
        <Field label={t('Server name','Название сервера')}><input autoFocus value={name} onChange={e=>setName(e.target.value)} maxLength={60} disabled={!!job} required /></Field>
        <Field label={t('Folder or ZIP name on node','Имя папки или ZIP на узле')}><input value={folder} onChange={e=>setFolder(e.target.value)} maxLength={64} disabled={!!job} required /></Field>
        {archive && <><label><input type="checkbox" checked={accept} onChange={e=>setAccept(e.target.checked)} disabled={!!job}/> {t('I have read and accept the','Я прочитал и принимаю')} <a href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noreferrer">Minecraft EULA</a>.</label>
        <label><input type="checkbox" checked={trust} onChange={e=>setTrust(e.target.checked)} disabled={!!job}/> {t('I trust the operator-staged server executable in this ZIP.','Я доверяю серверному JAR в ZIP, размещённом оператором.')}</label></>}
        {job && <RemoteReceiptNotice command={job} lost={lost}/>}
        {error && <p role="alert">{t('The panel could not confirm submission. Check Servers before trying again.', 'Панель не подтвердила приём. Проверьте список серверов перед повтором.')}</p>}
        <div className="local-file-dialog-actions"><Button type="button" onClick={close} disabled={busy}>{t('Close','Закрыть')}</Button>{!job&&!error&&<Button kind="primary" disabled={!available||busy||(archive&&(!accept||!trust))}>{t('Import','Импортировать')}</Button>}</div>
      </form>
    </section>
  </div>
}
