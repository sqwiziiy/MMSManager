import {nodeSoftware,setNodeSoftware,cancelNodeSoftware} from "../api/node-configuration"
import { currentLocale } from '../i18n/catalog'
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ArrowDownToLine, Check, RefreshCw, RotateCcw, Search, Shield } from 'lucide-react'
import type { InstallSoftware, LocalServerSummary, NativeLoaderCorrectionPreview, ServerSoftwareDetection } from '@mmsmanager/shared'
import { inspectManagedNativeLoader, correctManagedNativeLoader, getServerSoftwareDetection, correctServerSoftwareRegistration, replaceServerSoftware, rollbackServerSoftware } from '../api/servers'
import { translateText } from '../i18n/catalog'
import { Badge, Button, Card, Field, SectionHeading } from '../components/ui'
import { SoftwareIdentity } from '../components/software-identity'
import { VersionCatalogPicker } from '../components/version-catalog-picker'
import { useVersionCatalog } from '../lib/use-version-catalog'

function NativeLoaderCorrectionCard({ server, stopped }: { server: Pick<LocalServerSummary,'id'|'name'|'software'|'version'|'javaMajor'>; stopped: boolean }) {
  const [detection, setDetection] = useState<NativeLoaderCorrectionPreview | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)

  const scan = async () => {
    setBusy(true); setError(''); setDetection(null); setConfirmed(false)
    try { setDetection(await inspectManagedNativeLoader(server.id)) }
    catch (issue) { setError(issue instanceof Error ? issue.message : translateText('The installed loader could not be detected.', currentLocale())) }
    finally { setBusy(false) }
  }

  const correct = async () => {
    if (!detection || !confirmed || busy) return
    setBusy(true); setError('')
    try {
      await correctManagedNativeLoader(server.id, detection)
      setSuccess(true)
      window.setTimeout(() => window.location.reload(), 450)
    } catch (issue) { setError(issue instanceof Error ? issue.message : translateText('The server software could not be corrected.', currentLocale())) }
    finally { setBusy(false) }
  }

  return <Card className="native-loader-correction-card">
    <SectionHeading title={translateText('Recover Forge or NeoForge registration', currentLocale())} description={translateText('Check a stopped managed folder for native Forge or NeoForge launch files. This updates registry details only.', currentLocale())} />
    <div className="native-loader-correction-content">
      {!stopped && <div className="install-info-row"><Shield size={15} /><span>{translateText('Stop this server before checking or correcting its detected loader.', currentLocale())}</span></div>}
      {detection && <div className="native-loader-detection">
        <div><span>{translateText('Installed software', currentLocale())}</span><strong><SoftwareIdentity software={detection.software} version={detection.version} /></strong></div>
        <div><span>{translateText('Loader build', currentLocale())}</span><strong data-no-translate>{detection.loaderVersion}</strong></div>
        <div><span>{translateText('Launch strategy', currentLocale())}</span><strong>{translateText(detection.launchStrategy === 'argfile' ? 'Java argument file' : 'Executable JAR', currentLocale())}</strong></div>
        {detection.argsFile && <div className="native-loader-args-file"><span>{translateText('Verified argument file', currentLocale())}</span><code data-no-translate>{detection.argsFile}</code></div>}
      </div>}
      {detection && <label className="install-eula-check native-loader-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={!stopped || busy} /><span>{translateText('I reviewed these installed files and confirm the software correction.', currentLocale())}</span></label>}
      {error && <div className="install-error-inline" role="alert"><AlertTriangle size={15} /><span>{translateText(error, currentLocale())}</span></div>}
      {success && <div className="install-info-row" role="status"><Check size={15} /><span>{translateText('Server software was corrected. Refreshing the current server details…', currentLocale())}</span></div>}
      <div className="native-loader-correction-actions">
        <Button icon={Search} disabled={!stopped || busy} onClick={() => void scan()}>{busy && !detection ? translateText('Checking installed files…', currentLocale()) : translateText('Detect installed loader', currentLocale())}</Button>
        {detection && <Button kind="primary" icon={Check} disabled={!confirmed || !stopped || busy} onClick={() => void correct()}>{translateText('Apply detected software', currentLocale())}</Button>}
      </div>
    </div>
  </Card>
}

export function LocalServerSoftware({ server, stopped, managed,remoteNodeId,administrator=true,canUpdate=true }: {remoteNodeId?:string;administrator?:boolean;canUpdate?:boolean; server: Pick<LocalServerSummary,'id'|'name'|'software'|'version'|'javaMajor'>; stopped: boolean; managed: boolean }) {
  const [detection, setDetection] = useState<ServerSoftwareDetection | null>(null)
  const [progress,setProgress]=useState<Awaited<ReturnType<typeof nodeSoftware>>["progress"]>(null),[major,setMajor]=useState(server.javaMajor)
  const [selectedSoftware, setSelectedSoftware] = useState<InstallSoftware>(['vanilla', 'fabric', 'paper', 'forge', 'neoforge'].includes(server.software) ? server.software as InstallSoftware : 'vanilla')
  const versionSelection = useVersionCatalog(selectedSoftware, server.version ?? '')
  const { version, loader: loaderVersion, installer: installerVersion, build: paperBuild } = versionSelection
  const [confirmation, setConfirmation] = useState('')
  const [compatibilityAcknowledged, setCompatibilityAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const refresh = useCallback(async () => {
    try { if(remoteNodeId){const info=await nodeSoftware(remoteNodeId,server.id);setDetection(info.detection);setMajor(info.javaMajor);setProgress(info.progress)}else setDetection(await getServerSoftwareDetection(server.id)); setError('') }
    catch (issue) { setError(issue instanceof Error ? issue.message : translateText('Installed server software could not be checked.', currentLocale())) }
  }, [server.id,remoteNodeId])
  useEffect(() => { void refresh() }, [refresh])

  const updating=busy||progress!==null
  useEffect(()=>{if(!remoteNodeId)return;let timer:ReturnType<typeof setTimeout>;let done=false
    const poll=async()=>{try{const r=await nodeSoftware(remoteNodeId,server.id);if(!done){setProgress(r.progress);setMajor(r.javaMajor);setDetection(r.detection)}}catch{/* Offline state comes from the workspace. */}finally{if(!done)timer=setTimeout(()=>void poll(),updating?1000:5000)}}
    timer=setTimeout(()=>void poll(),1000);return()=>{done=true;clearTimeout(timer)}
  },[remoteNodeId,server.id,updating])
  const correctRegistration = async () => {
    if (!administrator || !detection?.detectedSoftware || !detection.detectedVersion || confirmation !== server.name || busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      await correctServerSoftwareRegistration(server.id, { software: detection.detectedSoftware as InstallSoftware, version: detection.detectedVersion, loaderVersion: detection.loaderVersion, confirmation })
      await refresh(); setMessage(translateText('Server software registration was corrected.', currentLocale()))
    } catch (issue) { setError(issue instanceof Error ? issue.message : translateText('The server software registration could not be corrected.', currentLocale())) }
    finally { setBusy(false) }
  }

  const replaceSoftware = async () => {
    if (!canUpdate) return
    if (!versionSelection.ready || !javaCompatible || !version || confirmation !== server.name || !compatibilityAcknowledged || !stopped || !managed || busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      const replace=remoteNodeId?setNodeSoftware.bind(null,remoteNodeId,server.id):replaceServerSoftware.bind(null,server.id)
      const result = await replace({
        software: selectedSoftware, version,
        ...(selectedSoftware === 'fabric' || selectedSoftware === 'forge' || selectedSoftware === 'neoforge' ? { loaderVersion } : {}),
        ...(selectedSoftware === 'fabric' ? { installerVersion } : {}),
        ...(selectedSoftware === 'paper' && paperBuild ? { paperBuild } : {}),
        confirmation, compatibilityAcknowledged: true,
        ...(versionSelection.experimental ? { experimentalAcknowledged: versionSelection.acknowledged } : {}),
      })
      setMessage(`${translateText('Server software changed. A verified pre-change backup was created.', currentLocale())} ${translateText('Backup', currentLocale())} ${result.backupId}`)
      await refresh()
      window.setTimeout(() => window.location.reload(), 500)
    } catch (issue) { setError(issue instanceof Error ? issue.message : translateText('The server software could not be changed. The previous core was restored.', currentLocale())) }
    finally { setBusy(false) }
  }

  const rollback = async () => {
    if (!canUpdate || !confirmation || confirmation !== server.name || !detection?.rollbackAvailable || !stopped || busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      const result = await rollbackServerSoftware(server.id, confirmation)
      setMessage(`${translateText('Previous server software was restored.', currentLocale())} ${translateText('Installed software', currentLocale())}: ${result.rolledBackTo} ${result.version ?? ''}`)
      await refresh(); window.setTimeout(() => window.location.reload(), 500)
    } catch (issue) { setError(issue instanceof Error ? issue.message : translateText('The previous server software could not be restored.', currentLocale())) }
    finally { setBusy(false) }
  }

  const javaCompatible = Boolean(major && versionSelection.requiredJavaMajor && major >= versionSelection.requiredJavaMajor)
  const softwareNames: InstallSoftware[] = ['vanilla', 'fabric', 'forge', 'neoforge', 'paper']
  return <div className="server-software-stack">
    <Card className="server-software-card">
      <SectionHeading title={translateText('Installed server software', currentLocale())} description={translateText('Detect the installed loader and correct its saved registration when the files do not match.', currentLocale())} />
      {!managed && <div className="install-info-row"><Shield size={15} /><span>{translateText('Software installation is available only for folders created by MMSManager.', currentLocale())}</span></div>}
      {!stopped && <div className="install-info-row"><Shield size={15} /><span>{translateText('Stop this server before checking, correcting or replacing its software.', currentLocale())}</span></div>}
      {detection && <div className="native-loader-detection">
        <div><span>{translateText('Registered software', currentLocale())}</span><strong>{detection.registeredSoftware} {detection.registeredVersion ?? ''}</strong></div>
        <div><span>{translateText('Detected software', currentLocale())}</span><strong>{detection.detectedSoftware ?? translateText('Not detected', currentLocale())} {detection.detectedVersion ?? ''}</strong></div>
        {detection.loaderVersion && <div><span>{translateText('Loader build', currentLocale())}</span><strong data-no-translate>{detection.loaderVersion}</strong></div>}
        {detection.launchStrategy && <div><span>{translateText('Launch strategy', currentLocale())}</span><strong>{translateText(detection.launchStrategy === 'argfile' ? 'Java argument file' : 'Executable JAR', currentLocale())}</strong></div>}
        {detection.detectedSoftware && !detection.detectedVersion && <p>{translateText('The installed Minecraft version could not be verified from the files. Registration cannot be corrected automatically.', currentLocale())}</p>}
        <Badge tone={detection.registrationMatches ? 'good' : 'warn'}>{translateText(detection.registrationMatches ? 'Registration matches files' : 'Registration needs review', currentLocale())}</Badge>
      </div>}
      {administrator && !remoteNodeId && detection && detection.detectedSoftware && !detection.registrationMatches && <div className="server-software-correction">
        <p>{translateText('Correcting registration updates SQLite only; server files remain unchanged.', currentLocale())}</p>
        <Button icon={Check} disabled={!stopped || busy || confirmation !== server.name || !detection.detectedVersion} onClick={() => void correctRegistration()}>{translateText('Correct registration', currentLocale())}</Button>
      </div>}
      <Button icon={Search} disabled={busy} onClick={() => void refresh()}>{translateText('Check installed software', currentLocale())}</Button>
      {canUpdate && !remoteNodeId && detection?.rollbackAvailable && <div className="server-software-rollback"><p>{translateText('The previous server core is available for rollback.', currentLocale())}</p><Button kind="secondary" icon={RotateCcw} disabled={!stopped || busy || confirmation !== server.name} onClick={() => void rollback()}>{translateText('Restore previous software', currentLocale())}</Button></div>}
    </Card>

    {canUpdate && <Card className="server-software-card">
      <SectionHeading title={translateText('Install different server software', currentLocale())} description={translateText('A verified backup is created before the server core is replaced. The server remains stopped.', currentLocale())} />
      <div className="server-software-form">
        <Field label={translateText('Server software', currentLocale())}><select disabled={!!remoteNodeId} value={selectedSoftware} onChange={(event) => { setSelectedSoftware(event.target.value as InstallSoftware); setCompatibilityAcknowledged(false) }}>{softwareNames.map((item) => <option value={item} key={item}>{item === 'neoforge' ? 'NeoForge' : item[0]!.toUpperCase() + item.slice(1)}</option>)}</select></Field>
        <VersionCatalogPicker software={selectedSoftware} state={versionSelection} loaderLabel={selectedSoftware === 'fabric' ? 'Fabric loader version' : 'Loader version'} />
      </div>
      {remoteNodeId&&<div className="install-info-row"><Shield size={15}/><span>{currentLocale()==='ru'?'Только обновление текущего ядра. Откат ядра после запуска не отменяет изменения формата мира.':'Only the current core may be updated. Reverting a core after launch cannot reverse world-format changes.'}</span></div>}
      {remoteNodeId&&progress&&<div className="install-info-row" role="status"><span>{(currentLocale()==='ru'?{backup:'Проверка резервной копии',catalog:'Проверка каталога',downloading:'Загрузка',validating:'Проверка JAR',publishing:'Установка'}:{backup:'Verifying backup',catalog:'Checking catalog',downloading:'Downloading',validating:'Validating JAR',publishing:'Installing'})[progress.phase]}{progress.percent===null?'':` · ${progress.percent}%`}</span><progress max={100} value={progress.percent??undefined}/><Button disabled={!progress.cancellable} onClick={()=>void cancelNodeSoftware(remoteNodeId,server.id,progress.id).then(refresh).catch(e=>setError(String(e)))}>{translateText('Cancel',currentLocale())}</Button></div>}
      <div className="server-software-warning"><AlertTriangle size={16} /><span>{translateText('Mods, plugins and worlds may not be compatible with the selected software or Minecraft version. MMSManager keeps these files and does not remove them automatically.', currentLocale())}</span></div>
      {remoteNodeId&&<p className="local-runtime-hint">{currentLocale()==='ru'?'Поддерживается обновление в пределах этого ядра. Не понижайте версию мира: откат одного JAR не восстанавливает прежний формат игровых данных.':'Only updates in the same software family are supported. A core-only downgrade cannot restore a previous world format.'}</p>}
      {versionSelection.ready && !javaCompatible && <div className="install-error-inline" role="status"><AlertTriangle size={15} /><span>{translateText('Configure a compatible Java runtime before replacing server software.', currentLocale())}</span></div>}
      <label className="install-eula-check"><input type="checkbox" checked={compatibilityAcknowledged} onChange={(event) => setCompatibilityAcknowledged(event.target.checked)} disabled={!managed || !stopped || busy} /><span>{translateText('I understand compatibility may change and confirm this software replacement.', currentLocale())}</span></label>
      <Field label={`${translateText('Type the exact server name to confirm', currentLocale())}: ${server.name}`}><input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} disabled={!managed || !stopped || busy} /></Field>
      {error && <div className="install-error-inline" role="alert"><AlertTriangle size={15} /><span>{translateText(error, currentLocale())}</span></div>}
      {message && <div className="install-info-row" role="status"><Check size={15} /><span>{message}</span></div>}
      <Button kind="primary" icon={busy ? RefreshCw : ArrowDownToLine} disabled={!canUpdate || !managed || !stopped || busy || !!progress || !versionSelection.ready || !javaCompatible || !compatibilityAcknowledged || confirmation !== server.name} onClick={() => void replaceSoftware()}>{busy ? translateText('Creating backup and installing…', currentLocale()) : translateText('Create backup and replace software', currentLocale())}</Button>
    </Card>}
    {administrator && !remoteNodeId && managed && server.software !== 'forge' && server.software !== 'neoforge' && <NativeLoaderCorrectionCard server={server} stopped={stopped} />}
  </div>
}
