import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertCircle, Archive, Compass, CircleUserRound, Clock3, ExternalLink, Files, HardDrive, Info, LoaderCircle, Palette, Save, Users } from 'lucide-react'
import type { BackupSettings, BackupSettingsResult, LandingPage, MonitoringSettings } from '@mmsmanager/shared'
import { getWorkspacePreferences, updateUserPreferences, updateWorkspacePreferences } from '../api/auth'
import { Badge, Button, Card, Field, PageHeading } from '../components/ui'
import { useAuth } from '../state/use-auth'
import { useMachineHistory } from '../state/use-machine-monitor'
import { NotificationsPanel } from '../components/notifications'
import { BrandGlyph } from '../components/brand-glyph'
import { appMetadata } from '../app-metadata'
import { getMonitoringSettings, updateMonitoringSettings } from '../api/monitoring'
import { getBackupSettings, updateBackupSettings } from '../api/backup-settings'
import { FileLimitsPanel } from '../components/file-limits-panel'
import { DEFAULT_BACKUP_SETTINGS, DEFAULT_MONITORING_SETTINGS } from '@mmsmanager/shared'
import { saveUiPreferencesInput } from '../i18n/preferences'
import { useUiPreferences } from '../i18n/locale-context'
import type { UiPreferences } from '../i18n/locale-context'
import { translateText, unreadNotificationCount } from '../i18n/catalog'
import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from '../components/chunk-boundary'
import { useNotifications } from '../lib/use-notifications'
import { useDeployment } from '../state/deployment'

import { NoticeBar } from './account-ui'
import { requestMessage } from './account-format'
import type { Notice } from './account-format'

function AboutPanel({ language }: { language: 'en' | 'ru' }) {
  const t = (value: string) => translateText(value, language)
  return <section className="about-panel" aria-label={t('About MMSManager')}>
    <div className="about-identity">
      <BrandGlyph size="large" />
      <div><span className="about-eyebrow">{t('Project information')}</span><h3 data-no-translate>{appMetadata.name}</h3><p data-no-translate>{appMetadata.fullName}</p></div>
    </div>
    <div className="about-release">
      <div><span>{t('Version')}</span><strong data-no-translate>{appMetadata.version}</strong></div>
      <div><span>{t('Status')}</span><Badge tone="accent">{t(appMetadata.status)}</Badge></div>
    </div>
    <dl className="about-details">
      <div><dt>{t('Developer')}</dt><dd data-no-translate>{appMetadata.developer}</dd></div>
      <div><dt>{t('License')}</dt><dd><span data-no-translate>{appMetadata.licenseName}</span><code data-no-translate>{appMetadata.licenseSpdx}</code></dd></div>
    </dl>
    <div className="about-links">
      <a href={appMetadata.authorUrl} target="_blank" rel="noreferrer"><span>{t('GitHub author')}</span><ExternalLink size={14} aria-hidden="true" /></a>
      <a href={appMetadata.repositoryUrl} target="_blank" rel="noreferrer"><span>{t('Project repository')}</span><ExternalLink size={14} aria-hidden="true" /></a>
    </div>
    <p className="about-copyright" data-no-translate>{appMetadata.copyright}</p>
  </section>
}

function formatSettingsBytes(value: number | null, language: 'en' | 'ru'): string {
  if (value === null) return translateText('Unavailable', language)
  const units = language === 'ru' ? ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'] : ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${new Intl.NumberFormat(language, { maximumFractionDigits: unit > 1 ? 2 : 1 }).format(size)} ${units[unit]}`
}

function BackupSettingsPanel({ language }: { language: 'en' | 'ru' }) {
  const [settings, setSettings] = useState<BackupSettingsResult>({ ...DEFAULT_BACKUP_SETTINGS, storageUsedBytes: 0, storageAvailableBytes: null })
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void getBackupSettings(controller.signal).then((result) => { setSettings(result); setLoaded(true) }).catch((error: unknown) => {
      if (!controller.signal.aborted) setNotice({ tone: 'error', message: requestMessage(error) })
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [])
  const update = (value: Partial<BackupSettings>) => setSettings((current) => ({ ...current, ...value }))
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const { maxArchiveBytes, storageQuotaBytes, maxEntries, maxDurationMinutes } = settings
      setSettings(await updateBackupSettings({ maxArchiveBytes, storageQuotaBytes, maxEntries, maxDurationMinutes }))
      setNotice({ tone: 'ok', message: translateText('Backup limits were saved.', language) })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setBusy(false) }
  }
  const reset = async () => {
    setBusy(true)
    setNotice(null)
    try {
      setSettings(await updateBackupSettings(DEFAULT_BACKUP_SETTINGS))
      setNotice({ tone: 'ok', message: translateText('Backup limits were reset.', language) })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setBusy(false) }
  }
  return <form className="account-settings-form backup-settings-form" onSubmit={(event) => void save(event)}>
    <NoticeBar notice={notice} />
    {loaded ? <>
    <div className="settings-readonly-row backup-capacity-row"><div className="backup-capacity-icon"><HardDrive size={16} /><span><strong>{translateText('Backup storage used', language)}</strong><small>{translateText('Free space on backup volume', language)}</small></span></div><span><span data-no-translate>{formatSettingsBytes(settings.storageUsedBytes, language)}</span><small><span data-no-translate>{formatSettingsBytes(settings.storageAvailableBytes, language)}</span></small></span></div>
    <div className="appearance-grid">
      <Field label={translateText('Maximum archive size', language)}><input type="number" min={0.001} max={256} step={0.001} value={Number((settings.maxArchiveBytes / 1024 ** 3).toFixed(3))} onChange={(event) => update({ maxArchiveBytes: Math.round(Number(event.target.value) * 1024 ** 3) })} /><small>GiB · 0.001–256</small></Field>
      <Field label={translateText('Maximum files and folders', language)}><input type="number" min={1} max={250000} step={1} value={settings.maxEntries} onChange={(event) => update({ maxEntries: Number(event.target.value) })} /><small>{translateText('files and folders', language)} · 1–250,000</small></Field>
      <Field label={translateText('Maximum operation duration', language)}><input type="number" min={1} max={360} step={1} value={settings.maxDurationMinutes} onChange={(event) => update({ maxDurationMinutes: Number(event.target.value) })} /><small>{translateText('minutes', language)} · 1–360</small></Field>
      <div className="backup-quota-control"><Field label={translateText('Shared storage quota', language)}><input type="number" min={0.001} max={1024} step={0.001} disabled={settings.storageQuotaBytes === null} value={settings.storageQuotaBytes === null ? '' : Number((settings.storageQuotaBytes / 1024 ** 3).toFixed(3))} onChange={(event) => update({ storageQuotaBytes: Math.round(Number(event.target.value) * 1024 ** 3) })} /><small>GiB · 0.001–1,024</small></Field><label className="account-switch"><input type="checkbox" checked={settings.storageQuotaBytes === null} onChange={(event) => update({ storageQuotaBytes: event.target.checked ? null : DEFAULT_BACKUP_SETTINGS.storageQuotaBytes })} /><span aria-hidden="true" />{translateText('Disable shared quota', language)}</label></div>
    </div>
    <div className="settings-readonly-row"><div><strong>{translateText('Shared storage quota', language)}</strong><small>{translateText('Backup limits', language)}</small></div><span data-no-translate>{settings.storageQuotaBytes === null ? translateText('No shared quota', language) : formatSettingsBytes(settings.storageQuotaBytes, language)}</span></div>
    <div className="settings-footer"><span>{translateText('Configure safe limits for manual and scheduled server backups.', language)}</span><div><Button type="button" kind="secondary" disabled={busy || loading || !loaded} onClick={() => void reset()}>{translateText('Reset to defaults', language)}</Button><Button type="submit" kind="primary" icon={busy ? LoaderCircle : Save} disabled={busy || loading || !loaded}>{translateText(loading ? 'Loading' : 'Save backup limits', language)}</Button></div></div>
    </> : <div className="local-backups-empty">{translateText(loading ? 'Loading backup settings…' : 'Backup settings are unavailable.', language)}</div>}
  </form>
}

const TourSettings = lazyChunk(() => import('../onboarding/settings'))
const HistoryStoragePanel = lazyChunk(() => import('../components/history-storage-v2').then(m => ({ default: m.HistoryStoragePanel })))

type SettingsTab = 'Guided tours' | 'Workspace' | 'Personal' | 'Language & appearance' | 'Notifications' | 'Monitoring' | 'History storage' | 'Backup' | 'File limits' | 'About'

export function SettingsPage() {
  const auth = useAuth()
  const { localRuntime, status:deploymentStatus }=useDeployment()
  const { setPreview, clearPreview } = useUiPreferences()
  const { history } = useMachineHistory()
  const isAdmin = auth.snapshot?.user.role === 'administrator'
  const snapshot = auth.snapshot!
  const notifications = useNotifications(snapshot.user.id)
  const [tab, setTab] = useState<SettingsTab>(() => new URLSearchParams(window.location.search).get('section') === 'notifications' ? 'Notifications' : isAdmin && new URLSearchParams(window.location.search).get('section') === 'backup' ? 'Backup' : isAdmin && new URLSearchParams(window.location.search).get('section') === 'history-storage' ? 'History storage' : isAdmin ? 'Workspace' : 'Personal')
  const [workspaceName, setWorkspaceName] = useState(snapshot.workspace.displayName)
  const [workspaceLanding, setWorkspaceLanding] = useState<LandingPage>(snapshot.workspace.defaultLanding)
  const [compactNavigation, setCompactNavigation] = useState(snapshot.user.preferences.compactNavigation)
  const [personalLanding, setPersonalLanding] = useState<LandingPage>(snapshot.user.preferences.defaultLanding)
  const [appearanceDraft, setAppearanceDraft] = useState<UiPreferences>({
    language: snapshot.user.preferences.language,
    theme: snapshot.user.preferences.theme,
    accent: snapshot.user.preferences.accent,
    density: snapshot.user.preferences.density,
    reducedMotion: snapshot.user.preferences.reducedMotion,
  })
  const [monitoringSettings, setMonitoringSettings] = useState<MonitoringSettings>(DEFAULT_MONITORING_SETTINGS)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  useEffect(() => {
    if (!isAdmin) return
    let active = true
    void getWorkspacePreferences().then((preferences) => {
      if (!active) return
      setWorkspaceName(preferences.displayName)
      setWorkspaceLanding(preferences.defaultLanding)
    }).catch((error: unknown) => {
      if (active) setNotice({ tone: 'error', message: requestMessage(error) })
    })
    return () => { active = false }
  }, [isAdmin])

  useEffect(() => {
    if (!isAdmin || tab !== 'Monitoring') return
    const controller = new AbortController()
    void getMonitoringSettings(controller.signal).then(setMonitoringSettings).catch((error: unknown) => {
      if (!controller.signal.aborted) setNotice({ tone: 'error', message: requestMessage(error) })
    })
    return () => controller.abort()
  }, [isAdmin, tab])

  useEffect(()=>{if(deploymentStatus==='ready'&&!localRuntime&&tab==='Backup')setTab('Workspace')},[deploymentStatus,localRuntime,tab])
  const tabList: SettingsTab[] = isAdmin ? ['Workspace', 'Personal', 'Notifications', 'Language & appearance', 'Monitoring', 'History storage', ...(localRuntime?['Backup' as const]:[]), 'File limits', 'Guided tours', 'About'] : ['Personal', 'Notifications', 'Language & appearance', 'Guided tours', 'About']
  const saveWorkspace = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const workspace = await updateWorkspacePreferences({ displayName: workspaceName.trim(), defaultLanding: workspaceLanding })
      auth.replaceSnapshot({ ...snapshot, workspace })
      setNotice({ tone: 'ok', message: 'Workspace preferences were saved.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setBusy(false) }
  }
  const savePersonal = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const next = await updateUserPreferences({ compactNavigation, defaultLanding: personalLanding })
      auth.replaceSnapshot(next)
      setNotice({ tone: 'ok', message: 'Your preferences were saved.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setBusy(false) }
  }
  const previewAppearance = (next: Partial<UiPreferences>) => {
    setAppearanceDraft((value) => ({ ...value, ...next }))
    setPreview(next)
  }
  const resetAppearance = () => {
    const defaults: UiPreferences = { language: 'en', theme: 'dark', accent: 'moss', density: 'comfortable', reducedMotion: false }
    setAppearanceDraft(defaults)
    setPreview(defaults)
  }
  const saveAppearance = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const next = await updateUserPreferences(saveUiPreferencesInput(appearanceDraft, compactNavigation, personalLanding))
      auth.replaceSnapshot(next)
      clearPreview()
      setNotice({ tone: 'ok', message: 'Your preferences were saved.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setBusy(false) }
  }
  const saveMonitoring = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      setMonitoringSettings(await updateMonitoringSettings(monitoringSettings))
      setNotice({ tone: 'ok', message: 'Monitoring settings were applied.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setBusy(false) }
  }

  return <div className="page-stack">
    <PageHeading tourTarget="page-settings" title="Settings" description="Persistent settings for this local workspace and your account." />
    <NoticeBar notice={notice} />
    <div className="settings-layout account-settings-layout"><nav className="settings-nav" aria-label={translateText('Settings sections', appearanceDraft.language)}>{tabList.map((name) => <button key={name} aria-current={name === tab || undefined} aria-description={name === 'Notifications' && notifications.data ? unreadNotificationCount(notifications.data.unreadCount, appearanceDraft.language) : undefined} className={name === tab ? 'selected' : ''} onClick={() => { if (name === 'Notifications' && tab !== name) void notifications.request('refresh'); setTab(name) }}>{name === 'Workspace' ? <Users size={16} /> : name === 'Personal' ? <CircleUserRound size={16} /> : name === 'Language & appearance' ? <Palette size={16} /> : name === 'Monitoring' ? <Clock3 size={16} /> : name === 'History storage' ? <HardDrive size={16} /> : name === 'Backup' ? <Archive size={16} /> : name === 'Guided tours' ? <Compass size={16}/> : name === 'File limits' ? <Files size={16} /> : name === 'About' ? <Info size={16} /> : <AlertCircle size={16} />}{translateText(name, appearanceDraft.language)}{name === 'Notifications' && notifications.data && <span aria-hidden="true" data-no-translate className={`settings-unread-count ${notifications.data.unreadCount ? 'has-unread' : ''}`}>{notifications.data.unreadCount}</span>}</button>)}</nav>
      <Card className="settings-content account-settings-content">
        <div className="settings-content-heading"><div><h2>{translateText(tab, appearanceDraft.language)}</h2><p>{translateText(tab === 'Workspace' ? 'Shared defaults for the single local workspace' : tab === 'Personal' ? 'Saved to your account and applied on this device' : tab === 'Language & appearance' ? 'Language and display settings for your account' : tab === 'Monitoring' ? 'Saved operational settings for the local machine' : tab === 'History storage' ? 'Retention and quota for historical statistics' : tab === 'Backup' ? 'Configure safe limits for manual and scheduled server backups.' : tab === 'Guided tours' ? 'Progress is saved for your account in this browser.' : tab === 'File limits' ? 'Text is bounded in memory. Downloads stream from disk. Batch limits must cover one file.' : tab === 'Notifications' ? 'Saved operational alerts for your local account' : 'Project identity, release information and license', appearanceDraft.language)}</p></div><Badge tone="good">{translateText(tab === 'Notifications' ? 'In-app' : tab === 'About' ? 'Alpha release' : 'Persistent', appearanceDraft.language)}</Badge></div>
        {tab === 'Workspace' && isAdmin && <form className="account-settings-form" onSubmit={(event) => void saveWorkspace(event)}><Field label="Workspace name"><input required maxLength={60} value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} /></Field><Field label="Default landing page"><select value={workspaceLanding} onChange={(event) => setWorkspaceLanding(event.target.value as LandingPage)}><option value="dashboard">Dashboard</option><option value="machine">{localRuntime?'Machine overview':appearanceDraft.language==='ru'?'История узлов':'Node history'}</option></select></Field><div className="settings-readonly-row"><div><strong>Machine history timezone</strong><small>Configured when the local collector starts; raw timestamps remain UTC.</small></div><span>{history?.timeZone ? <span data-no-translate>{history.timeZone}</span> : 'Unavailable'}</span></div><div className="settings-footer"><span>Workspace changes apply for all local users.</span><Button kind="primary" icon={busy ? LoaderCircle : Save} disabled={busy}>{busy ? 'Saving' : 'Save workspace'}</Button></div></form>}
        {tab === 'Personal' && <form className="account-settings-form" onSubmit={(event) => void savePersonal(event)}><div className="settings-row account-settings-row"><div><strong>Compact navigation</strong><small>Remember a narrower sidebar for your account.</small></div><label className="account-switch"><input aria-label="Compact navigation" type="checkbox" checked={compactNavigation} onChange={(event) => setCompactNavigation(event.target.checked)} /><span aria-hidden="true" /></label></div><Field label="Default landing page"><select value={personalLanding} onChange={(event) => setPersonalLanding(event.target.value as LandingPage)}><option value="dashboard">Dashboard</option><option value="machine">{localRuntime?'Machine overview':appearanceDraft.language==='ru'?'История узлов':'Node history'}</option></select></Field><div className="settings-footer"><span>Saved to your profile.</span><Button kind="primary" icon={busy ? LoaderCircle : Save} disabled={busy}>{busy ? 'Saving' : 'Save preferences'}</Button></div></form>}
        {tab === 'Language & appearance' && <form className="account-settings-form appearance-form" onSubmit={(event) => void saveAppearance(event)}>
          <div className="appearance-grid">
            <Field label="Language"><select value={appearanceDraft.language} onChange={(event) => previewAppearance({ language: event.target.value as UiPreferences['language'] })}><option value="en">English</option><option value="ru">Русский</option></select></Field>
            <Field label="Theme"><select value={appearanceDraft.theme} onChange={(event) => previewAppearance({ theme: event.target.value as UiPreferences['theme'] })}><option value="dark">Dark</option><option value="light">Light</option><option value="system">Follow system</option></select></Field>
            <Field label="Accent color"><select value={appearanceDraft.accent} onChange={(event) => previewAppearance({ accent: event.target.value as UiPreferences['accent'] })}><option value="moss">Moss</option><option value="blue">Blue</option><option value="clay">Clay</option></select></Field>
            <Field label="Display density"><select value={appearanceDraft.density} onChange={(event) => previewAppearance({ density: event.target.value as UiPreferences['density'] })}><option value="comfortable">Comfortable</option><option value="compact">Compact</option></select></Field>
          </div>
          <div className="settings-row account-settings-row"><div><strong>Reduce motion</strong><small>Use shorter transitions and avoid non-essential movement.</small></div><label className="account-switch"><input aria-label="Reduce motion" type="checkbox" checked={appearanceDraft.reducedMotion} onChange={(event) => previewAppearance({ reducedMotion: event.target.checked })} /><span aria-hidden="true" /></label></div>
          <p className="appearance-help">Language changes menus, settings and help text. Minecraft values and user-entered names stay unchanged. Appearance changes preview immediately and are saved to your account.</p>
          <div className="settings-footer"><Button type="button" kind="secondary" disabled={busy} onClick={resetAppearance}>Reset appearance</Button><Button kind="primary" icon={busy ? LoaderCircle : Save} disabled={busy}>{busy ? 'Saving' : 'Save preferences'}</Button></div>
        </form>}
        {tab === 'Guided tours' && <ChunkBoundary><TourSettings/></ChunkBoundary>}
        {tab === 'History storage' && isAdmin && <ChunkBoundary><HistoryStoragePanel /></ChunkBoundary>}
        {tab === 'Monitoring' && isAdmin && <form className="account-settings-form" onSubmit={(event) => void saveMonitoring(event)}><div className="settings-readonly-row"><div><strong>Live sample interval</strong><small>Update CPU, memory and network readings on the local machine and connected nodes.</small></div><Field label="Seconds"><input type="number" min={1} max={60} step={1} value={monitoringSettings.fastSampleMs / 1000} onChange={(event) => setMonitoringSettings((value) => ({ ...value, fastSampleMs: Number(event.target.value) * 1000 }))} /></Field></div><div className="settings-readonly-row"><div><strong>History save interval</strong><small>Save local history and sync remote history in batches; minute summaries retain readings between saves.</small></div><Field label="Seconds"><input type="number" min={5} max={60} step={1} value={monitoringSettings.historySaveMs / 1000} onChange={(event) => setMonitoringSettings((value) => ({ ...value, historySaveMs: Number(event.target.value) * 1000 }))} /></Field></div><div className="settings-readonly-row"><div><strong>Disk refresh interval</strong><small>Refresh disk usage separately from quick metrics on each machine.</small></div><Field label="Seconds"><input type="number" min={10} max={60} step={1} value={monitoringSettings.diskRefreshMs / 1000} onChange={(event) => setMonitoringSettings((value) => ({ ...value, diskRefreshMs: Number(event.target.value) * 1000 }))} /></Field></div><div className="settings-readonly-row"><div><strong>Server status check</strong><small>Refresh the observed player count for the Dashboard on local and remote servers.</small></div><Field label="Seconds"><input type="number" min={5} max={30} step={1} value={monitoringSettings.statusPollMs / 1000} onChange={(event) => setMonitoringSettings((value) => ({ ...value, statusPollMs: Number(event.target.value) * 1000 }))} /></Field></div><div className="settings-footer"><span>Changes apply immediately. History is retained using the current policy.</span><Button kind="primary" icon={busy ? LoaderCircle : Save} disabled={busy}>{busy ? 'Applying' : 'Apply monitoring'}</Button></div></form>}
        {tab === 'Backup' && isAdmin && localRuntime && <BackupSettingsPanel language={appearanceDraft.language} />}
        {tab === 'File limits' && isAdmin && <FileLimitsPanel language={appearanceDraft.language} />}
        {tab === 'Notifications' && <NotificationsPanel notifications={notifications} language={appearanceDraft.language} />}
        {tab === 'About' && <AboutPanel language={appearanceDraft.language} />}
      </Card>
    </div>
  </div>
}
