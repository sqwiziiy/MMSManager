import { useEffect, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, LoaderCircle, Trash2 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { currentLocale, translateText } from '../i18n/catalog'
import { useRemoteText } from '../lib/use-remote-servers'
import { formatBytes } from '../lib/format'
import { Button, Card, Field } from './ui'

export type RemovalMode='unregister'|'permanent'
export type RemovalPreview={items:string[];bytes:number;fileCount:number;token?:string}
export function ServerRemovalCard({ name, imported, backupsHref, available=true, canUnregister=true, canDelete=true, prepare, remove, onDone }: {
  name:string;imported:boolean;backupsHref:string;available?:boolean;canUnregister?:boolean;canDelete?:boolean;
  prepare?:(signal:AbortSignal)=>Promise<RemovalPreview>;remove:(mode:RemovalMode,confirmation:string,preview?:RemovalPreview)=>Promise<void>;onDone:()=>void
}) {
  const [mode, setMode] = useState<RemovalMode | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [understood, setUnderstood] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const tr=(value:string)=>translateText(value,currentLocale())
  const t=useRemoteText()
  const [preview,setPreview]=useState<RemovalPreview|null>(null)
  const [preparing,setPreparing]=useState(false)
  const previewRequested=useRef(false)
  const canProceed=mode==='unregister'?canUnregister:canDelete
  useEffect(()=>{
    if(!canProceed||mode!=='permanent'||!prepare||!available||previewRequested.current)return
    previewRequested.current=true
    const c=new AbortController();setPreparing(true);setPreview(null)
    void prepare(c.signal).then(result=>{if(!c.signal.aborted)setPreview(result)})
      .catch(issue=>{if(!c.signal.aborted)setError(issue instanceof Error?issue.message:tr('The server could not be removed.'))})
      .finally(()=>{if(!c.signal.aborted)setPreparing(false)})
    return ()=>c.abort()
  },[mode,prepare,available,canProceed])
  const execute = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!available || !canProceed || !mode || confirmation !== name || mode === 'permanent' && (!understood || (!!prepare && !preview))) return
    setBusy(true)
    setError(null)
    try {
      await remove(mode,confirmation,preview??undefined)
      window.dispatchEvent(new Event('mmsmanager:server-lifecycle'))
      onDone()
    } catch (requestError) {
      setError(requestError instanceof Error ? tr(requestError.message) : tr('The server could not be removed.'))
    } finally { setBusy(false) }
  }
  const close = () => { if (busy) return; setMode(null); previewRequested.current=false; setPreparing(false); setPreview(null); setConfirmation(''); setUnderstood(false); setError(null) }
  return <>
    <Card className="server-removal-card">
      <div><div className="server-removal-kicker"><AlertTriangle size={15} />{tr('Administrator actions')}</div><h3>{tr('Remove this server')}</h3><p>{imported ? tr('Unregistering removes this record and keeps the existing folder untouched.') : tr('You can unregister this server and keep its folder, or permanently delete its managed files.')}</p></div>
      {!imported && <Link className="server-removal-backup-link" to={backupsHref}>{tr('Review existing backups')}</Link>}
      <div className="server-removal-actions">{canUnregister && <Button kind="secondary" icon={Trash2} disabled={!available} onClick={() => setMode('unregister')}>{tr('Unregister and keep files')}</Button>}{canDelete && !imported && <Button kind="danger" icon={Trash2} disabled={!available} onClick={() => setMode('permanent')}>{tr('Delete server permanently')}</Button>}</div>
    </Card>
    {mode && canProceed && <div className="local-file-dialog-backdrop" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section className="local-file-dialog server-removal-dialog" role="dialog" aria-modal="true" aria-labelledby="server-removal-title">
        <div className="local-file-dialog-heading"><span className="server-removal-dialog-icon"><AlertTriangle size={17} /></span><div><h3 id="server-removal-title">{mode === 'unregister' ? tr('Unregister server') : tr('Permanently delete server files')}</h3><p>{mode === 'unregister' ? tr('The server record will be hidden. Its folder, worlds, backups and history are kept.') : prepare ? t('A verified safety backup is required. Only the listed managed data will be removed. Existing backups, audit and history stay.','Нужна проверенная резервная копия. Удаляются перечисленные управляемые данные. Резервные копии, аудит и история сохраняются.') : tr('This removes the managed folder, including worlds, mods, settings and other server files. Existing backup archives, server history and audit records are kept separately. No new backup is created.')}</p></div></div>
        {mode === 'permanent' && !prepare && <p className="server-removal-backup-hint"><Link to={backupsHref} onClick={close}>{tr('Review existing backups')}</Link> · {tr('There may be no backup for this server.')}</p>}
        {mode==='permanent'&&prepare&&<div className="local-backup-message" role="status">
          {preparing?t('Checking deletion scope…','Проверка состава удаления…'):preview?<div>
            <strong>{t('Data to delete','Данные для удаления')}</strong><p>{preview.fileCount} {t('paths','путей')} · {formatBytes(preview.bytes)}</p>
            <ul style={{maxHeight:'13rem',overflowY:'auto',overflowWrap:'anywhere'}}>{preview.items.map(item=><li key={item} data-no-translate>{item}</li>)}</ul>
          </div>:t('A verified preview is required before deletion.','Перед удалением нужен проверенный предпросмотр.')}
        </div>}
        <form onSubmit={(event) => void execute(event)}>
          <Field label={`${tr('Type the exact server name to confirm')}: ${name}`}><input autoFocus autoComplete="off" spellCheck={false} maxLength={60} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></Field>
          {mode === 'permanent' && <label className="server-removal-confirm-check"><input type="checkbox" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} /><span>{tr('I understand that this permanently deletes the server folder.')}</span></label>}
          {error && <div className="local-inline-error" role="alert">{error}</div>}
          <div className="local-file-dialog-actions"><Button type="button" disabled={busy} onClick={close}>{tr('Cancel')}</Button><Button kind={mode === 'permanent' ? 'danger' : 'primary'} icon={busy ? LoaderCircle : Trash2} disabled={!available || busy || confirmation !== name || mode === 'permanent' && (!understood || (!!prepare && !preview))}>{busy ? tr('Removing') : mode === 'unregister' ? tr('Unregister server') : tr('Permanently delete')}</Button></div>
        </form>
      </section>
    </div>}
  </>
}
