import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Archive, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { cleanupRemoteSoftwareRecord, deleteRemoteServer, getRemoteLifecycle, prepareRemoteDeletion, restoreRemoteServer, unregisterRemoteServer, type RemoteLifecycle, type SoftwareRecord } from '../api/remote-lifecycle'
import { WorkspaceUnavailable } from '../components/server-workspace'
import { ServerRemovalCard } from '../components/server-removal-card'
import { Button, Card, Field, SectionHeading } from '../components/ui'
import { formatBytes } from '../lib/format'
import { useRemoteText } from '../lib/use-remote-servers'

export function RemoteDangerZone({nodeId,serverId,serverName,managed,available,stopped,administrator=true,canUnregister=true,canDelete=true,canRestore=true}:{
  nodeId:string;serverId:string;serverName:string;managed:boolean;available:boolean;stopped:boolean;administrator?:boolean;canUnregister?:boolean;canDelete?:boolean;canRestore?:boolean
}) {
  const t=useRemoteText(),nav=useNavigate()
  const [info,setInfo]=useState<RemoteLifecycle|null>(null)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [refresh,setRefresh]=useState(0)
  const [dialog,setDialog]=useState<SoftwareRecord|'restore'|null>(null)
  const [confirmation,setConfirmation]=useState('')
  const [busy,setBusy]=useState(false)
  const target=info?.name??serverName
  const prefix='/servers/nodes/'+nodeId+'/'+serverId
  useEffect(()=>{
    const c=new AbortController()
    setInfo(null)
    if(available)void getRemoteLifecycle(nodeId,serverId,c.signal).then(result=>{if(!c.signal.aborted){setInfo(result);setError('')}})
      .catch(e=>{if(!c.signal.aborted)setError(String(e))})
    return()=>c.abort()
  },[nodeId,serverId,available,refresh])
  const prepare=useCallback(async(signal:AbortSignal)=>{
    const preview=await prepareRemoteDeletion(nodeId,serverId,signal)
    return {items:preview.paths,bytes:preview.bytes,fileCount:preview.paths.length,token:preview.previewId}
  },[nodeId,serverId])
  async function submit(event:FormEvent) {
    event.preventDefault()
    if(!available||!dialog||busy||confirmation!==(dialog==='restore'?target:'CLEAN '+dialog.id))return
    setBusy(true);setError('')
    try {
      if(dialog==='restore'){
        if(!canRestore)return
        await restoreRemoteServer(nodeId,serverId,confirmation)
        window.dispatchEvent(new Event('mmsmanager:server-lifecycle'))
        nav('/servers')
      } else {
        if(!administrator)return
        await cleanupRemoteSoftwareRecord(nodeId,serverId,dialog.id,confirmation)
        setNotice(t('Recovery storage cleaned.','Данные восстановления очищены.'))
      }
      setDialog(null);setRefresh(r=>r+1)
    } catch (issue) {setError(issue instanceof Error?issue.message:String(issue))}
    finally{setBusy(false)}
  }
  if(!available)return <WorkspaceUnavailable title={t('Remote lifecycle unavailable','Удалённое управление недоступно')} text={t('No changes are possible until the supported node reconnects.','Изменения невозможны до подключения совместимого узла.')}/>
  if(!info)return <WorkspaceUnavailable title={error?t('Remote lifecycle unavailable','Удалённое управление недоступно'):t('Loading','Загрузка')} text={error||t('Reading node recovery records…','Загрузка сведений о восстановлении…')}><Button icon={RefreshCw} onClick={()=>setRefresh(r=>r+1)}>{t('Retry','Повторить')}</Button></WorkspaceUnavailable>
  const required=dialog==='restore'?target:dialog?'CLEAN '+dialog.id:''
  return <div className="danger-zone-stack">
    {info.state==='active'&&(canUnregister||canDelete)&&<ServerRemovalCard canUnregister={canUnregister} canDelete={canDelete} name={target} imported={!managed||!info.managed||!info.canDelete} backupsHref={prefix+'/backups'} available={stopped}
      prepare={prepare} onDone={()=>nav('/servers')} remove={async(mode,value,preview)=>{
        if(mode==='unregister')await unregisterRemoteServer(nodeId,serverId,value)
        else if(preview?.token)await deleteRemoteServer(nodeId,serverId,preview.token,value)
        else throw new Error(t('A current preview is required.','Нужен актуальный предпросмотр.'))
      }}/>}
    {info.state==='active'&&!stopped&&<p role="status">{t('Stop the Minecraft server before changing its registration.','Остановите сервер Minecraft перед изменением регистрации.')}</p>}
    {canRestore&&info.state==='retained'&&<Card className="server-removal-card"><SectionHeading title={t('Restore server registration','Восстановить регистрацию сервера')}
      description={t('Restore this same instance without moving its game files. Member access must be reassigned.','Вернуть тот же экземпляр, не перемещая файлы игры. Доступ участников нужно выдать заново.')}
      action={<Button icon={RotateCcw} onClick={()=>{setDialog('restore');setConfirmation('')}}>{t('Restore registration','Восстановить регистрацию')}</Button>}/></Card>}
    {!['active','retained'].includes(info.state)&&<WorkspaceUnavailable title={t('Server lifecycle is protected','Операции с сервером заблокированы')}
      text={info.state==='deleted'?t('The managed folder has been removed. Backups and audit records are kept.','Управляемая папка удалена. Резервные копии и аудит сохранены.'):t('Do not retry or remove recovery files. Inspect the node journal and use the recovery instructions.','Не повторяйте операцию и не удаляйте файлы восстановления. Проверьте журнал узла и инструкцию.')}/>}
    {administrator&&<Card className="server-removal-card"><SectionHeading title={t('Software recovery storage','Данные восстановления ядра')}
      description={t('Only completed records with a verified backup may be removed. The active server files are kept.','Можно очищать только завершённые записи с проверенной резервной копией. Активные файлы сервера сохраняются.')}/>
      {info.records.length?info.records.map(record=><div key={record.id} className="local-runtime-controls">
        <Archive size={16}/><code data-no-translate>{record.id.slice(0,8)}</code><span>{formatBytes(record.bytes)}</span>
        <Button kind="secondary" icon={Trash2} disabled={!record.eligible||busy||!stopped||info.state!=='active'}
          onClick={()=>{setDialog(record);setConfirmation('')}}>{record.eligible?t('Clean recovery record','Очистить запись'):t('Recovery record protected','Запись защищена')}</Button>
      </div>):<p>{t('No recovery records found.','Нет записей восстановления.')}</p>}
    </Card>}
    {notice&&<p role="status">{notice}</p>}
    {error&&!dialog&&<p role="alert">{error}</p>}
    {dialog&&<div className="local-file-dialog-backdrop"><section className="local-file-dialog server-removal-dialog" role="dialog" aria-modal="true" aria-labelledby="remote-recovery-confirmation">
      <h3 id="remote-recovery-confirmation">{dialog==='restore'?t('Restore server registration','Восстановить регистрацию сервера'):t('Confirm recovery cleanup','Подтвердите очистку восстановления')}</h3>
      {dialog!=='restore'&&<p>{t('Space to reclaim','Будет освобождено')}: {formatBytes(dialog.bytes)}</p>}
      <form onSubmit={event=>void submit(event)}><Field label={t('Type the confirmation','Введите подтверждение')+': '+required}>
        <input value={confirmation} autoFocus onChange={event=>setConfirmation(event.target.value)} autoComplete="off" spellCheck={false}/>
      </Field>
      {error&&<p role="alert">{error}</p>}
      <div className="local-file-dialog-actions"><Button type="button" disabled={busy} onClick={()=>{setDialog(null);setError('')}}>{t('Cancel','Отмена')}</Button>
        <Button kind={dialog==='restore'?'primary':'danger'} disabled={busy||!available||confirmation!==required}>{t('Confirm','Подтвердить')}</Button></div></form>
    </section></div>}
  </div>
}
