import { readDelegatedLaunch, saveDelegatedLaunch, type DelegatedLaunchPatch } from '../api/delegation'
import {nodeRuntime,saveNodeRuntime,saveScopedNodeRuntime} from "../api/node-configuration"
import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, Cpu, LoaderCircle, RefreshCw, Save, ShieldCheck } from 'lucide-react'
import type { JvmOptions, JavaRuntime, ServerRuntimeSettings, ServerRuntimeSettingsUpdate } from '@mmsmanager/shared'
import { getJavaRuntimes, scanJavaRuntimes, getServerRuntimeSettings, updateServerRuntimeSettings } from '../api/servers'
import { Badge, Button, Card, SectionHeading } from '../components/ui'
import { javaRuntimeLabel } from '../lib/java-runtime'
import { currentLocale, translateText } from '../i18n/catalog'

const defaultOptions: JvmOptions = { collector: 'default', maxGCPauseMs: null, parallelGcThreads: null, alwaysPreTouch: false, disableExplicitGc: false }
const tr = (value: string) => translateText(value, currentLocale())

function selectionReason(reason: ServerRuntimeSettings['javaSelectionReason'] | undefined): string {
  const labels: Record<ServerRuntimeSettings['javaSelectionReason'], string> = {
    'manual-selection': 'Manual runtime selection',
    'automatic-exact-minimum': 'Auto selected the exact declared minimum.',
    'automatic-lowest-meeting-minimum': 'Auto selected the lowest installed Java meeting the declared minimum.',
    'automatic-requirement-unknown': 'No declared Java minimum is available. Auto will not choose a runtime.',
    'automatic-no-runtime': 'No checked installed Java meets the declared minimum. Auto will not choose a runtime.',
    'automatic-scan-unavailable': 'Installed Java runtimes could not be checked. Auto will not choose a runtime.',
  }
  return reason ? tr(labels[reason]) : tr('Checking runtime selection…')
}

export function LocalServerRuntime({ serverId, remoteNodeId, managed, isAdmin, delegated }: {
  remoteNodeId?:string; serverId: string; managed: boolean; isAdmin: boolean
  delegated?: { view: boolean; java: boolean; memory: boolean; jvm: boolean }
}) {
  const delegatedMode = !isAdmin && delegated?.view === true
  const localDelegate = !remoteNodeId && delegatedMode
  const canView = isAdmin || delegatedMode
  const canJava = isAdmin || delegatedMode && delegated?.java === true
  const canMemory = isAdmin || delegatedMode && delegated?.memory === true
  const canJvm = isAdmin || delegatedMode && delegated?.jvm === true
  const canSave = canJava || canMemory || canJvm
  const [active,setActive]=useState<Awaited<ReturnType<typeof nodeRuntime>>["active"]>(null)
  const [settings, setSettings] = useState<ServerRuntimeSettings | null>(null)
  const [runtimes, setRuntimes] = useState<JavaRuntime[]>([])
  const [javaPath, setJavaPath] = useState('')
  const [javaSelectionMode, setJavaSelectionMode] = useState<'auto' | 'manual'>('manual')
  const [confirmCompatibilityOverride, setConfirmCompatibilityOverride] = useState(false)
  const [minMemoryMb, setMinMemoryMb] = useState('')
  const [maxMemoryMb, setMaxMemoryMb] = useState('')
  const [options, setOptions] = useState<JvmOptions>(defaultOptions)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!canView || !managed) { setLoading(false); return }
    const controller = new AbortController()
    const load=remoteNodeId?nodeRuntime(remoteNodeId,serverId,controller.signal).then(r=>{if(!controller.signal.aborted)setActive(r.active);return [r.settings,r.runtimes] as const}):localDelegate ? readDelegatedLaunch(serverId, controller.signal).then(r=>[r.settings,r.runtimes] as const):Promise.all([getServerRuntimeSettings(serverId, controller.signal), getJavaRuntimes(controller.signal)])
    void load
      .then(([current, checked]) => {
        if (controller.signal.aborted) return
        setSettings(current)
        setRuntimes(checked)
        setJavaSelectionMode(current.javaSelectionMode)
        setJavaPath(current.javaPath ?? checked[0]?.path ?? '')
        setConfirmCompatibilityOverride(current.javaCompatibilityOverrideConfirmed)
        setMinMemoryMb(String(current.minMemoryMb))
        setMaxMemoryMb(String(current.maxMemoryMb))
        setOptions(current.jvmOptions)
        setError(null)
      }).catch((issue: unknown) => {
        if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : 'Runtime settings could not be loaded.')
      }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [serverId,remoteNodeId, canView, localDelegate, managed])

  useEffect(() => {
    const controller = new AbortController()
    const refreshAfterRestart = () => {
      void (remoteNodeId?nodeRuntime(remoteNodeId,serverId,controller.signal).then(r=>{setActive(r.active);return r.settings}):localDelegate?readDelegatedLaunch(serverId,controller.signal).then(r=>r.settings):getServerRuntimeSettings(serverId, controller.signal)).then(setSettings).catch((issue: unknown) => {
        if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : 'Runtime settings could not be refreshed.')
      })
    }
    window.addEventListener('mmsmanager:server-restarted', refreshAfterRestart)
    return () => {
      controller.abort()
      window.removeEventListener('mmsmanager:server-restarted', refreshAfterRestart)
    }
  }, [serverId,remoteNodeId,localDelegate])

  const selectedRuntime = useMemo(() => runtimes.find((item) => item.path === javaPath) ?? null, [runtimes, javaPath])
  const autoMajor = remoteNodeId && settings?.requiredJavaMajor != null
    ? runtimes.reduce<number | null>((best, java) => java.major >= settings.requiredJavaMajor! && (best === null || java.major < best) ? java.major : best, null)
    : settings?.javaMajor ?? null
  const selectedMajor = javaSelectionMode === 'auto' ? autoMajor : selectedRuntime?.major ?? (!remoteNodeId && settings?.javaPath === javaPath ? settings.javaMajor : null)
  const removedJava = !!remoteNodeId && settings?.javaSelectionMode === 'manual' && !!settings.javaPath && !runtimes.some(java => java.path === settings.javaPath)
  const compatibility = settings?.requiredJavaMajor === null || settings?.requiredJavaMajor === undefined || selectedMajor === null
    ? 'unknown'
    : selectedMajor < settings.requiredJavaMajor ? 'below-minimum' : 'meets-minimum'
  const needsOverride = javaSelectionMode === 'manual' && compatibility !== 'meets-minimum'

  async function refreshRuntimes() {
    setBusy(true); setError(null); setNotice(null)
    try {
      const latest = remoteNodeId ? await nodeRuntime(remoteNodeId,serverId) : localDelegate ? await readDelegatedLaunch(serverId) : null
      if (latest) { setSettings(latest.settings); setActive(latest.active) }
      const found = latest?.runtimes ?? await scanJavaRuntimes()
      setRuntimes(found)
      if (!javaPath && found[0]) setJavaPath(found[0].path)
      if (!found.length) setNotice(remoteNodeId
        ? (currentLocale()==='ru'?'Не найдено проверенных установок Java. Установите совместимую Java на узле и обновите список.':'No verified Java installation found. Install a compatible Java on the node and rescan.')
        : 'No Java runtime was found in the standard local locations. Use the Machine page to check a custom executable path.')
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : 'Java runtime checks could not be completed.')
    } finally { setBusy(false) }
  }

  async function save() {
    const min = Number(minMemoryMb)
    const max = Number(maxMemoryMb)
    if (!settings || !canSave) return
    const changeJava = canJava && (javaSelectionMode !== settings.javaSelectionMode || javaSelectionMode === 'manual' && javaPath !== settings.javaPath)
    if ((!delegatedMode || changeJava) && ((javaSelectionMode === 'manual' && !javaPath) || (needsOverride && !confirmCompatibilityOverride)) || !Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      setError(needsOverride && !confirmCompatibilityOverride ? 'Confirm the manual Java compatibility exception before saving.' : 'Choose a checked Java runtime and enter valid minimum and maximum memory values.')
      return
    }
    const input: ServerRuntimeSettingsUpdate = { javaSelectionMode, javaPath: javaSelectionMode === 'manual' ? javaPath : null, confirmCompatibilityOverride, minMemoryMb: min, maxMemoryMb: max, jvmOptions: options }
    setBusy(true); setError(null); setNotice(null)
    try {
      const partial: DelegatedLaunchPatch = {}
      if (delegatedMode) {
        if (changeJava) partial.java = javaSelectionMode === 'manual' ? { mode: 'manual', id: javaPath } : { mode: 'auto' }
        if (canMemory && (min !== settings.minMemoryMb || max !== settings.maxMemoryMb)) partial.memory = { min, max }
        if (canJvm && JSON.stringify(options) !== JSON.stringify(settings.jvmOptions)) partial.jvm = options
        if (!Object.keys(partial).length) return
      }
      const updated = delegatedMode ? (remoteNodeId ? await saveScopedNodeRuntime(remoteNodeId,serverId,partial) : await saveDelegatedLaunch(serverId, partial)).settings : remoteNodeId?(await saveNodeRuntime(remoteNodeId,serverId,input)).settings:await updateServerRuntimeSettings(serverId, input)
      setSettings(updated)
      setJavaSelectionMode(updated.javaSelectionMode)
      setJavaPath(updated.javaPath ?? '')
      setConfirmCompatibilityOverride(false)
      setNotice(updated.restartRequired ? tr('Settings saved. Restart required before the running process uses them.') : tr('Changes will be applied at the next server start.'))
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : 'Runtime settings could not be saved.')
    } finally { setBusy(false) }
  }

  if (!canView) return <Card className="local-lock-card"><span><ShieldCheck size={18} /></span><h3>{tr('Administrator access required')}</h3><p>{tr('Java settings are not visible with your current permissions.')}</p></Card>
  if (!managed) return <Card className="local-lock-card"><span><ShieldCheck size={18} /></span><h3>{tr('Imported server is read only')}</h3><p>{tr('Runtime changes are available only for servers created and managed by MMSManager.')}</p></Card>
  if (loading) return <Card><div className="local-properties-loading"><LoaderCircle size={15} className="spinner" /> {tr('Loading local runtime settings…')}</div></Card>

  return <div className="local-runtime-page">
    {(error || notice) && <div className={error ? 'local-runtime-alert' : 'local-saved-note'} role="status">{error ? <AlertTriangle size={15} /> : <Check size={14} />}<span>{error ?? notice}</span></div>}
    {settings?.restartRequired && <div className="local-restart-banner" role="status"><RefreshCw size={15} /><span><strong>{tr('Restart required')}</strong><small>{tr('Changes will be applied at the next server start.')}</small></span></div>}
    {remoteNodeId&&<Card><SectionHeading title={currentLocale()==='ru'?'Текущий профиль процесса':'Running process profile'} description={active?`Java ${active.javaVersion??active.javaMajor??'—'} · ${active.minMemoryMb} / ${active.maxMemoryMb} MiB · ${active.jvmOptions.collector}`:(currentLocale()==='ru'?'Нет подтверждённого процесса. Ниже показан сохранённый профиль.':'No owned process. The saved profile is shown below.')}/></Card>}
    <div className="local-runtime-grid">
      <Card className="local-runtime-settings-card">
        <SectionHeading title={tr('Java runtime')} description={tr('Choose how this server selects an installed, checked Java executable.')} action={<Badge tone={settings?.runtimeStatus === 'running' ? 'warn' : 'neutral'}>{tr(settings?.runtimeStatus ?? 'Unavailable')}</Badge>} />
        <label className="local-runtime-field"><span>{tr('Java selection')}</span><select aria-label={tr('Java selection')} value={javaSelectionMode} disabled={!canJava || busy} onChange={(event) => { setJavaSelectionMode(event.target.value as 'auto' | 'manual'); setConfirmCompatibilityOverride(false) }}><option value="auto">{tr('Auto')}</option><option value="manual">{tr('Manual')}</option></select></label>
        {javaSelectionMode === 'auto' ? <div className="local-runtime-selection" role="status"><div><span>{tr('Effective runtime')}</span><strong>{selectedMajor ? <span data-no-translate>Java {selectedMajor}</span> : tr('No runtime selected')}</strong></div><p>{selectionReason(remoteNodeId && settings?.javaSelectionMode !== 'auto' ? (autoMajor ? (autoMajor === settings?.requiredJavaMajor ? 'automatic-exact-minimum' : 'automatic-lowest-meeting-minimum') : settings?.requiredJavaMajor ? 'automatic-no-runtime' : 'automatic-requirement-unknown') : settings?.javaSelectionReason)}</p></div> : <>
          <label className="local-runtime-field"><span>{tr('Selected Java executable')}</span><select aria-label={tr('Selected Java executable')} value={javaPath} disabled={!canJava || busy} onChange={(event) => { setJavaPath(event.target.value); setConfirmCompatibilityOverride(false) }}>
            {!runtimes.some((item) => item.path === settings?.javaPath) && settings?.javaPath && <option value={settings.javaPath} disabled={!!remoteNodeId}>{remoteNodeId
              ? (currentLocale()==='ru'?'Сохранённая Java недоступна':'Saved Java is unavailable')
              : translateText(`Saved Java ${settings.javaMajor ?? 'version unknown'} · recheck on save`, currentLocale())}</option>}
            {runtimes.map((runtime) => <option key={runtime.path} value={runtime.path} data-no-translate>{javaRuntimeLabel(runtime, runtimes)}</option>)}
          </select></label>
          <div className="local-runtime-inline-facts"><div><span>{tr('Selected version')}</span><strong>{selectedMajor ? <span data-no-translate>Java {selectedMajor}</span> : tr('Not verified')}</strong></div><div><span>{tr('Declared minimum')}</span><strong>{settings?.requiredJavaMajor ? <span data-no-translate>Java {settings.requiredJavaMajor}+</span> : tr('Unknown')}</strong></div></div>
          {compatibility === 'below-minimum' && <p className="local-inline-error" role="status">{tr('This runtime is below the declared Java minimum.')}</p>}
          {compatibility === 'unknown' && <p className="local-runtime-hint">{remoteNodeId
            ? (currentLocale()==='ru'?'Для сохранения выберите проверенную и совместимую Java.':'Choose an installed, compatible Java to save.')
            : tr('The declared Java minimum is unknown. Manual selection requires explicit confirmation.')}</p>}
          {compatibility === 'meets-minimum' && <p className="local-runtime-hint">{tr('The declared minimum is met. This does not confirm compatibility with this server build.')}</p>}
          {!remoteNodeId && isAdmin && needsOverride && <label className="local-runtime-override"><input type="checkbox" checked={confirmCompatibilityOverride} onChange={(event) => setConfirmCompatibilityOverride(event.target.checked)} /><span><strong>{tr('Confirm manual compatibility exception')}</strong><small>{tr('MMSManager will recheck this Java and require confirmation again if its version or the server requirement changes.')}</small></span></label>}
        </>}
        {javaSelectionMode === 'auto' && compatibility === 'meets-minimum' && settings?.requiredJavaMajor && selectedMajor && <p className="local-runtime-hint">{tr('The declared minimum is met. This does not confirm compatibility with this server build.')}</p>}
        {removedJava&&<p role="status" className="local-runtime-hint">{currentLocale()==='ru'?'Сохранённая Java не найдена в каталоге узла. Выберите другую версию или включите автовыбор.':'The saved Java is not in the node inventory. Choose another installation or use Auto.'}</p>}
        <div className="local-runtime-controls"><Button icon={busy ? LoaderCircle : RefreshCw} disabled={busy} onClick={() => void refreshRuntimes()}>{busy ? tr('Checking…') : runtimes.length ? tr('Rescan Java') : tr('Check local Java')}</Button><small>{remoteNodeId?(currentLocale()==='ru'?'Показаны проверенные среды Java на узле.':'Only verified Java installations on this node are listed.'):localDelegate ? (currentLocale()==='ru'?'Показаны только проверенные среды Java.':'Only verified Java installations are listed.') : tr('Scanning runs only after this administrator request.')}</small></div>
      </Card>
      <Card className="local-runtime-settings-card">
        <SectionHeading title={tr('Memory allocation')} description={tr('Typed bounds used by panel launches. Maximum is limited to 128 GiB.')} />
        <div className="local-runtime-memory-grid">
          <label className="local-runtime-field"><span>{tr('Minimum memory')}</span><div className="local-runtime-number"><input aria-label={tr('Minimum memory')} type="number" min={512} max={131072} step={256} value={minMemoryMb} disabled={!canMemory || busy} onChange={(event) => setMinMemoryMb(event.target.value)} /><i>{tr('MB')}</i></div></label>
          <label className="local-runtime-field"><span>{tr('Maximum memory')}</span><div className="local-runtime-number"><input aria-label={tr('Maximum memory')} type="number" min={512} max={131072} step={256} value={maxMemoryMb} disabled={!canMemory || busy} onChange={(event) => setMaxMemoryMb(event.target.value)} /><i>{tr('MB')}</i></div></label>
        </div>
        <div className="local-runtime-memory-note"><Cpu size={14} /><span>{tr('Minecraft memory')}</span></div>
      </Card>
      <Card className="local-runtime-settings-card local-jvm-options-card">
        <SectionHeading title={tr('JVM tuning')} description={tr('Only supported, validated switches are available; arbitrary arguments are not accepted.')} />
        <div className="local-runtime-options-grid">
          <label className="local-runtime-field"><span>{tr('Garbage collector')}</span><select aria-label={tr('Garbage collector')} value={options.collector} disabled={!canJvm || busy} onChange={(event) => setOptions((current) => ({ ...current, collector: event.target.value as JvmOptions['collector'], ...(event.target.value === 'default' ? { maxGCPauseMs: null, parallelGcThreads: null } : {}) }))}><option value="default">{tr('Java default')}</option><option value="g1">G1</option><option value="zgc">{tr('ZGC · Java 17+')}</option></select></label>
          <label className="local-runtime-field"><span>{tr('Maximum GC pause')}</span><div className="local-runtime-number"><input aria-label={tr('Maximum GC pause')} type="number" min={50} max={1000} step={10} disabled={!canJvm || busy || options.collector === 'default'} value={options.maxGCPauseMs ?? ''} onChange={(event) => setOptions((current) => ({ ...current, maxGCPauseMs: event.target.value === '' ? null : Number(event.target.value) }))} /><i>{translateText('ms', currentLocale())}</i></div></label>
          <label className="local-runtime-field"><span>{tr('Parallel GC threads')}</span><div className="local-runtime-number"><input aria-label={tr('Parallel GC threads')} type="number" min={1} max={64} disabled={!canJvm || busy || options.collector === 'default'} value={options.parallelGcThreads ?? ''} onChange={(event) => setOptions((current) => ({ ...current, parallelGcThreads: event.target.value === '' ? null : Number(event.target.value) }))} /><i>{tr('threads')}</i></div></label>
        </div>
        <div className="local-runtime-switches">
          <label><input type="checkbox" checked={options.alwaysPreTouch} disabled={!canJvm || busy} onChange={(event) => setOptions((current) => ({ ...current, alwaysPreTouch: event.target.checked }))} /><span><strong>{tr('Pre-touch allocated memory')}</strong><small>{tr('Commit the configured heap before gameplay begins.')}</small></span></label>
          <label><input type="checkbox" checked={options.disableExplicitGc} disabled={!canJvm || busy} onChange={(event) => setOptions((current) => ({ ...current, disableExplicitGc: event.target.checked }))} /><span><strong>{tr('Disable explicit GC calls')}</strong><small>{tr('Ignore application-triggered garbage collection requests.')}</small></span></label>
        </div>
        <div className="local-runtime-controls"><Button kind="primary" icon={busy ? LoaderCircle : Save} disabled={!canSave || !settings || busy || (!!remoteNodeId && compatibility!=='meets-minimum') || (javaSelectionMode === 'manual' && !javaPath) || (!delegatedMode && needsOverride && !confirmCompatibilityOverride) || (options.collector === 'zgc' && (selectedMajor ?? 0) < 17)} onClick={() => void save()}>{busy ? tr('Saving…') : tr('Save runtime settings')}</Button><small>{tr('Changes never start or restart the server automatically.')}</small></div>
      </Card>
      <Card className="local-runtime-script-card"><SectionHeading title={tr('Manual launch script')} description={tr('MMSManager checks ownership before updating the generated convenience script.')} /><Badge tone={settings?.startScript === 'synchronized' ? 'good' : 'warn'}>{tr(settings?.startScript ?? 'Unavailable')}</Badge><p>{tr(settings?.startScript === 'synchronized' ? 'The generated start.sh matches the saved runtime profile.' : settings?.startScript === 'customized' ? 'The script was changed outside MMSManager. It was left untouched; panel launches still use saved settings.' : settings?.startScript === 'missing' ? 'No start.sh exists. Panel launches are unaffected.' : 'This existing script is not tracked, so MMSManager leaves it unchanged.')}</p></Card>
    </div>
  </div>
}
