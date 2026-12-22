import { useEffect, useState } from 'react'
import { ArchiveRestore, AlertTriangle, RotateCcw, Trash2 } from 'lucide-react'
import type { WorldTrashItem } from '@mmsmanager/shared'
import { getWorldTrash, changeWorldTrash, type ManagedFilesTarget } from '../api/servers'
import { DataOperationRecovered } from '../api/remote-data-operations'
import { currentLocale, translateText } from '../i18n/catalog'
import { Badge, Button, Card, Field } from './ui'

const tr = (value:string) => translateText(value,currentLocale())
type Action = {kind:'move'|'restore'|'purge'|'recover'; name:string; id:string; canRename:boolean}
const labels = {move:'Move to trash',restore:'Restore world',purge:'Delete permanently',recover:'Retry recovery'}
const phaseNames: Record<string,string> = {
  'move-copy':'Copying to trash', 'move-park':'Securing original world', 'move-clean':'Finalizing move',
  'restore-copy':'Preparing restored copy', 'restore-publish':'Installing verified world', 'restore-clean':'Finalizing restore',
  purging:'Permanent deletion in progress', available:'In trash',
}

function Dialog({serverId,action,onClose,onDone,onRefresh}:{
  serverId:ManagedFilesTarget;action:Action;onClose:()=>void;onDone:(notice:string)=>void;onRefresh:()=>void
}) {
  const [destination,setDestination]=useState(action.name), [confirmation,setConfirmation]=useState('')
  const [busy,setBusy]=useState(false), [error,setError]=useState('')
  const expected = action.kind === 'move' ? 'TRASH '+action.name : action.kind === 'purge' ? 'DELETE '+action.id
    : action.kind === 'recover' ? '' : 'RESTORE '+destination
  useEffect(()=>{
    function escape(e:KeyboardEvent){if(e.key==='Escape' && !busy) onClose()}
    window.addEventListener('keydown',escape); return ()=>window.removeEventListener('keydown',escape)
  },[busy,onClose])
  async function submit() {
    if (busy || confirmation !== expected || !destination) return
    setBusy(true);setError('')
    try {
      const body:Record<string,string> = action.kind === 'move' ? {source:action.name,confirmation}
        : action.kind === 'restore' ? {destination,confirmation} : action.kind === 'purge' ? {confirmation} : {}
      const result = await changeWorldTrash(serverId,action.kind,action.id,body)
      const message = {move:'World moved to trash.',restore:'World restored.',purge:'Trash item permanently deleted.',recover:'Recovery completed.'}[action.kind]
      onDone(tr(message)+' '+tr('Safety backup')+': '+result.safetyBackupId)
    } catch (issue) {
      if (issue instanceof DataOperationRecovered) onDone(issue.message)
      else {setError(issue instanceof Error ? issue.message : tr('World operation failed.'));onRefresh()}
    }
    finally {setBusy(false)}
  }
  return <div className="local-file-dialog-backdrop"><section className="local-file-dialog" role="dialog" aria-modal="true" aria-labelledby="world-trash-dialog-title">
    <div className="local-file-dialog-heading"><span className="local-backup-icon"><Trash2 size={16}/></span><div><h3 id="world-trash-dialog-title">{tr(labels[action.kind])}</h3><p data-no-translate>{action.name}</p></div></div>
    <p className="local-worlds-note">{tr({move:'A complete safety backup is verified before moving any world files.',
      restore:'Restore will never overwrite a world. The safety backup is retained.',
      purge:'This permanently deletes only this trash item. Its safety backup is retained.',
      recover:'Recovery checks the saved journal and both copies. Unsafe or ambiguous operations remain blocked.'}[action.kind])}</p>
    {action.kind==='restore' && <Field label={tr('Restore as')}><input value={destination} maxLength={64} readOnly={!action.canRename} disabled={busy}
      onChange={e=>{setDestination(e.target.value);setConfirmation('')}}/></Field>}
    {action.kind!=='recover' && <Field label={tr('Type the confirmation')}><input autoFocus value={confirmation} autoComplete="off" disabled={busy}
      onChange={e=>setConfirmation(e.target.value)}/><small data-no-translate>{expected}</small></Field>}
    {busy && <p role="status">{tr('Verifying world data. Keep the server stopped.')}</p>}
    {error && <p role="alert" className="local-inline-error">{error}</p>}
    <div className="local-file-dialog-actions"><Button type="button" disabled={busy} onClick={onClose}>{tr('Cancel')}</Button>
      <Button type="button" kind={action.kind==='purge'?'danger':'primary'} disabled={busy || confirmation!==expected || !destination} onClick={()=>void submit()}>{tr(labels[action.kind])}</Button></div>
  </section></div>
}

export default function WorldTrashPanel({serverId,remoteNodeId,operationsRevision,stopped,moveName,onCloseMove,onRefresh,reloadKey,formatSize,onInventory,permissions}:{
  serverId:string;remoteNodeId?:string | undefined;operationsRevision?:string;stopped:boolean;moveName:string|null;onCloseMove:()=>void;onRefresh:()=>void;reloadKey:number;formatSize:(value:number)=>string;onInventory:(names:string[])=>void;permissions?:Record<Action['kind'],boolean>
}) {
  const [items,setItems]=useState<WorldTrashItem[]>([]), [error,setError]=useState(''), [notice,setNotice]=useState('')
  const [loaded,setLoaded]=useState(false), [choice,setChoice]=useState<Action|null>(null)
  const [retry,setRetry]=useState(0)
  useEffect(()=>{
    const abort=new AbortController()
    setLoaded(false);setError('')
    void getWorldTrash(remoteNodeId ? { serverId, nodeId: remoteNodeId } : serverId,abort.signal).then(result=>{if(!abort.signal.aborted){setItems(result.items);onInventory(result.items.filter(x=>x.phase==='available').map(x=>x.name));setLoaded(true)}})
      .catch((e:unknown)=>{if(!abort.signal.aborted){setError(e instanceof Error?e.message:tr('World operation failed.'));setLoaded(true)}})
    return ()=>abort.abort()
  },[serverId,remoteNodeId,operationsRevision,reloadKey,retry,onInventory])
  const pendingAction:Action|null = moveName ? {kind:'move',name:moveName,id:'',canRename:false} : choice
  const action = pendingAction && (!permissions || permissions[pendingAction.kind]) ? pendingAction : null
  function close(){setChoice(null);onCloseMove()}
  function done(message:string){close();setNotice(message);onRefresh()}
  return <><Card className="local-worlds-card world-trash-card"><div data-guide-target="world-trash" className="local-worlds-header"><div><div className="card-kicker"><Trash2 size={15}/>{tr('Worlds')}</div><h3>{tr('World trash')}</h3></div>
    <Button icon={RotateCcw} onClick={()=>setRetry(x=>x+1)} disabled={!loaded}>{tr('Refresh')}</Button></div>
    {notice && <p className="local-saved-note" role="status">{notice}</p>}
    {error && <p role="alert" className="local-inline-error">{error}</p>}
    {!loaded && <p role="status" className="local-worlds-note">{tr('Loading trash…')}</p>}
    {loaded && !error && !items.length && <p className="local-worlds-note">{tr('World trash is empty.')}</p>}
    <div className="local-world-list">{items.map(item=><article key={item.id} className="local-world-row world-trash-row">
      <span className="local-world-icon"><ArchiveRestore size={17}/></span>
      <div className="local-world-primary"><strong data-no-translate>{item.name}</strong><small>{tr('Original location')}: <span data-no-translate>{item.originalPath}</span></small>
        <details className="world-trash-receipt"><summary>{tr('Recovery details')}</summary><small>{tr('Item ID')}: <span data-no-translate>{item.id}</span></small>
          <small>{tr('Safety backup')}: <span data-no-translate>{item.safetyBackupId}</span></small><small>{tr('Journal phase')}: <span data-no-translate>{item.phase}</span></small></details></div>
      <Badge tone={item.pending?'warn':'neutral'}>{tr(phaseNames[item.phase]??'Recovery required')}</Badge>
      <div className="local-world-stat"><span>{tr('Stored size')}</span><strong>{formatSize(item.sizeBytes)}</strong></div>
      <div className="local-world-stat"><span>{tr('Moved to trash')}</span><strong>{new Date(item.deletedAt).toLocaleString(currentLocale())}</strong></div>
      {item.pending && <p className="world-trash-recovery local-inline-error"><AlertTriangle size={15}/>{tr('Server start is blocked. Check storage access and available space, then retry. If paths conflict, preserve both copies and consult the recovery guide.')}</p>}
      <div className="world-trash-actions">{(item.pending?(['recover'] as const):(['restore','purge'] as const)).filter(kind=>!permissions||permissions[kind]).map(kind=><Button key={kind} disabled={!stopped}
        onClick={()=>setChoice({kind,id:item.id,name:item.name,canRename:item.canRename})}>{tr(labels[kind])}</Button>)}</div>
    </article>)}</div>
  </Card>{action && <Dialog key={action.kind+action.id+action.name} serverId={remoteNodeId ? { serverId, nodeId: remoteNodeId } : serverId} action={action} onClose={close} onDone={done} onRefresh={()=>setRetry(x=>x+1)}/>}</>
}
