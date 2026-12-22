import { TourInvitation } from '../onboarding/invitation'
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Globe, PencilLine, RotateCcw, Shield, Trash2 } from 'lucide-react'
import type { ServerWorlds } from '@mmsmanager/shared'
import { getServerProperties, getServerWorlds, switchActiveWorld } from '../api/servers'
import { ChunkBoundary } from '../components/chunk-boundary'
import { WorldRenameDialog } from '../components/world-rename-dialog'
import { Badge, Button, Card, Field } from '../components/ui'
import { currentLocale, translateText } from '../i18n/catalog'
import { lazyChunk } from '../lib/load-chunk'
import { LockedDetail } from './server-locked'

const WorldTrashPanel = lazyChunk(() => import('../components/world-trash'))

export function LocalWorlds({ serverId, remoteNodeId, available = true, operationsRevision = '', operationRunning = false, managed, isAdmin, runtimeStatus, delegated }: { serverId: string; remoteNodeId?: string | undefined; available?: boolean; operationsRevision?: string; operationRunning?: boolean; managed: boolean; isAdmin: boolean; runtimeStatus: string;delegated?:{manage:boolean;trash:boolean;restore:boolean;purge:boolean} }) {
  const canManage = isAdmin || delegated?.manage === true
  const canTrash = isAdmin || delegated?.trash === true
  const canRestore = isAdmin || delegated?.restore === true
  const canPurge = isAdmin || delegated?.purge === true
  const canSeeTrash = canTrash || canRestore || canPurge
  const [worlds, setWorlds] = useState<ServerWorlds | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [trashInventory,setTrashInventory]=useState<{serverId:string;names:string[]}>({serverId:'',names:[]})
  const receiveTrashInventory=useCallback((names:string[])=>setTrashInventory({serverId,names}),[serverId])
  const [moveName,setMoveName]=useState<string|null>(null)
  const [renamePath, setRenamePath] = useState<string | null>(null)
  const [switchPath, setSwitchPath] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const tr = (value: string) => translateText(value, currentLocale())
  useEffect(() => {
    if (!managed || !available) { setLoading(false); return }
    const controller = new AbortController()
    setLoading(true); setError(null); setWorlds(null)
    void getServerWorlds(remoteNodeId ? { serverId, nodeId: remoteNodeId } : serverId, controller.signal).then((result) => {
      if (!controller.signal.aborted) { setWorlds(result); setLoading(false) }
    }).catch((issue: unknown) => {
      if (!controller.signal.aborted) {
        setError(issue instanceof Error ? issue.message : 'The managed world inventory is unavailable.')
        setLoading(false)
      }
    })
    return () => controller.abort()
  }, [serverId, remoteNodeId, managed, available, reloadKey, operationsRevision])
  if (!available) return <LockedDetail title={tr('Node data unavailable')} text={tr('Reconnect to the node to see current worlds and pending operations.')} />
  if (!managed) return <LockedDetail title="Read only folder" text="World inventory is available only for servers created and managed by MMSManager. Imported folders are not scanned." />
  return <div className="local-worlds-layout"><TourInvitation id="worlds"/>
    <Card className="local-worlds-card">
        <div data-guide-target="world-folders" className="local-worlds-header"><div><div className="card-kicker"><Globe size={15} /> {tr('Worlds')}</div><h3>{tr('World folders')}</h3></div><Button icon={RotateCcw} disabled={loading} onClick={() => setReloadKey((value) => value + 1)}>{tr('Refresh')}</Button></div>
      {error && <div className="local-inline-error" role="alert">{tr(error)}<Button icon={RotateCcw} onClick={() => setReloadKey((value) => value + 1)}>{tr('Retry')}</Button></div>}
      {notice && <p className="local-saved-note" role="status">{notice}</p>}
      {loading && <div className="local-files-empty" role="status"><span className="loading-pulse" /> {tr('Inspecting registered world folders…')}</div>}
      {!loading && worlds?.status === 'unavailable' && <div className="local-files-empty"><AlertTriangle size={19} /><strong>{tr('World inventory unavailable')}</strong><span>{tr(worlds.reason ?? 'The managed world inventory is unavailable.')}</span></div>}
      {worlds?.status === 'available' && <>
        <div className="local-worlds-level"><span>{tr('Configured level-name')}</span><strong data-no-translate>{worlds.levelName}</strong><Badge tone="neutral">{worlds.levelNameSource === 'minecraft-default' ? tr('Minecraft default') : <span data-no-translate>server.properties</span>}</Badge></div>
        <div className="local-world-list">
          {worlds.entries.filter(world=>!(canSeeTrash && world.state==='missing' && trashInventory.serverId===serverId && trashInventory.names.includes(world.path))).map((world) => <article className="local-world-row" key={world.path}>
            <span className="local-world-icon"><Globe size={17} /></span>
            <div className="local-world-primary"><strong data-no-translate>{world.name}</strong><span data-no-translate>{world.path} · {remoteNodeId && currentLocale() === 'ru' ? { overworld: 'Верхний мир', nether: 'Нижний мир', end: 'Край', custom: 'Дополнительный мир' }[world.dimension] : world.dimension}</span>{world.reason && <small>{tr(world.reason)}</small>}</div>
            <Badge tone={world.state === 'available' ? 'good' : world.state === 'unsafe' ? 'danger' : 'warn'}>{tr(world.state === 'available' ? 'Available' : world.state === 'missing' ? 'missing' : 'Unsafe')}</Badge>
            <div className="local-world-stat"><span>{tr('Stored size')}</span><strong>{world.sizeBytes === null ? tr('Unavailable') : <span data-no-translate>{`${world.sizeComplete ? '' : '≥ '}${formatWorldSize(world.sizeBytes)}`}</span>}</strong></div>
            <div className="local-world-stat"><span>{tr('Last modified')}</span><strong>{world.modifiedAt ? new Date(world.modifiedAt).toLocaleString(currentLocale()) : tr('Unavailable')}</strong></div>
            <div className="local-world-stat"><span>{tr('Backup')}</span><strong>{world.backupAvailable ? tr('Available') : tr('None yet')}</strong></div>
            {(canManage || canTrash) && world.state === 'available' && !world.path.includes('/') && <div className="world-trash-actions">{canManage && !remoteNodeId && <Button icon={PencilLine} disabled={runtimeStatus !== 'stopped'} onClick={() => setRenamePath(world.path)}>{tr('Rename world folder')}</Button>}
            {canTrash && <Button icon={Trash2} disabled={operationRunning || runtimeStatus !== 'stopped' || world.dimension!=='custom' || world.path.toLowerCase() === worlds.levelName?.toLowerCase()} onClick={()=>setMoveName(world.path)}>{tr('Move to trash')}</Button>}
            {canManage && remoteNodeId && world.dimension === 'custom' && world.path.toLowerCase() !== worlds.levelName?.toLowerCase() && <Button disabled={operationRunning || runtimeStatus !== 'stopped'} onClick={() => setSwitchPath(world.path)}>{tr('Set as active world')}</Button>}</div>}
          </article>)}
        </div>
        <div data-guide-target={canManage || canTrash ? "world-warning" : undefined} className="local-worlds-note"><Shield size={15} /><span>{tr('Only stopped servers can change worlds. Switch the active level-name first; linked dimensions cannot be trashed separately.')}</span></div>
      </>}
    </Card>
    {canSeeTrash && <ChunkBoundary><WorldTrashPanel permissions={{move:canTrash,restore:canRestore,purge:canPurge,recover:isAdmin}} key={serverId} serverId={serverId} remoteNodeId={remoteNodeId} operationsRevision={operationsRevision} stopped={!operationRunning && runtimeStatus==='stopped'} moveName={moveName} onCloseMove={()=>setMoveName(null)}
      onRefresh={()=>setReloadKey(x=>x+1)} reloadKey={reloadKey} formatSize={formatWorldSize} onInventory={receiveTrashInventory}/></ChunkBoundary>}
    {canManage && remoteNodeId && switchPath && <SwitchWorldDialog nodeId={remoteNodeId} serverId={serverId} destination={switchPath}
      onClose={() => setSwitchPath(null)} onDone={(id) => { setSwitchPath(null); setNotice(tr('Active world changed. Safety backup') + ' · ' + id); setReloadKey((value) => value + 1) }} />}
    {canManage && renamePath && <WorldRenameDialog serverId={serverId} source={renamePath}
      onClose={(interrupted) => { setRenamePath(null); if (interrupted) { setNotice(tr('Cancellation requested. Refresh to check the world operation.')); setReloadKey((value) => value + 1) } }}
      onComplete={(backupId) => { setRenamePath(null); setNotice(tr('World renamed. Safety snapshot') + ' · ' + backupId); setReloadKey((value) => value + 1) }} />}
  </div>
}

function formatWorldSize(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}


function SwitchWorldDialog({ nodeId, serverId, destination, onClose, onDone }: {
  nodeId: string; serverId: string; destination: string; onClose: () => void; onDone: (id: string) => void
}) {
  const [sha, setSha] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const tr = (value: string) => translateText(value, currentLocale())
  const expected = 'SWITCH ' + destination
  useEffect(() => {
    const controller = new AbortController()
    void getServerProperties({ nodeId, serverId }, controller.signal).then((value) => {
      if (!controller.signal.aborted) setSha(value.sha256)
    }).catch((issue: unknown) => {
      if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : 'Server properties unavailable.')
    })
    return () => controller.abort()
  }, [nodeId, serverId])
  async function submit() {
    if (busy || !sha || confirmation !== expected) return
    setBusy(true); setError('')
    try { onDone((await switchActiveWorld({ nodeId, serverId }, destination, sha, confirmation)).safetyBackupId) }
    catch (issue) { setError(issue instanceof Error ? issue.message : 'World operation failed.') }
    finally { setBusy(false) }
  }
  return <div className="local-file-dialog-backdrop"><section className="local-file-dialog" role="dialog" aria-modal="true" aria-labelledby="world-switch-title">
    <h3 id="world-switch-title">{tr('Set as active world')}</h3>
    <p>{tr('A verified safety backup is saved first. The old world stays on disk.')}</p>
    <Field label={tr('Type the confirmation')}><input autoFocus value={confirmation} autoComplete="off" disabled={busy} onChange={(e) => setConfirmation(e.target.value)} /><small data-no-translate>{expected}</small></Field>
    {busy && <p role="status">{tr('Verifying world data. Keep the server stopped.')}</p>}
    {error && <p role="alert" className="local-inline-error">{tr(error)}</p>}
    <div className="local-file-dialog-actions"><Button type="button" disabled={busy} onClick={onClose}>{tr('Cancel')}</Button><Button type="button" kind="primary" icon={Globe} disabled={busy || !sha || confirmation !== expected} onClick={() => void submit()}>{tr('Set as active world')}</Button></div>
  </section></div>
}
