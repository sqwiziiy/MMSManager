import { GuideProvider } from '../onboarding/provider'
import { useUiPreferences } from '../i18n/locale-context'
import { useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from '../components/chunk-boundary'
import { AppShell } from '../components/layout'
import type { ServerTemplate } from '@mmsmanager/shared'
import { useAuth } from '../state/use-auth'
import { RuntimeNodesProvider } from '../state/runtime-nodes'
import { DeploymentProvider } from '../state/deployment-provider'
import { useDeployment } from '../state/deployment'
import { useRemoteText } from '../lib/use-remote-servers'
import { MachineMonitorProvider } from '../state/machine-monitor'
import { AuthLoadingPage } from '../pages/auth-pages'

const DashboardPage = lazyChunk(() => import('../pages/dashboard').then((m) => ({ default: m.DashboardPage })))
const ServersPage = lazyChunk(() => import('../pages/servers').then((m) => ({ default: m.ServersPage })))
const ServerDetailPage = lazyChunk(() => import('../pages/server-detail').then((m) => ({ default: m.ServerDetailPage })))
const RemoteServerDetailPage = lazyChunk(() => import('../pages/remote-server-detail').then((m) => ({ default: m.RemoteServerDetailPage })))
const MachinePage = lazyChunk(() => import('../pages/machine').then((m) => ({ default: m.MachinePage })))
const MachineHistoryPage = lazyChunk(() => import('../pages/machine-history').then((m) => ({ default: m.MachineHistoryPage })))
const ActivityPage = lazyChunk(() => import('../pages/activity').then((m) => ({ default: m.ActivityPage })))
const BackupsPage = lazyChunk(() => import('../pages/backups').then((m) => ({ default: m.BackupsPage })))
const TemplatesPage = lazyChunk(() => import('../pages/templates').then((m) => ({ default: m.TemplatesPage })))
const NodesPage = lazyChunk(() => import('../pages/nodes').then(m=>({default:m.NodesPage})))
const UsersPage = lazyChunk(() => import('../pages/users').then((m) => ({ default: m.UsersPage })))
const ProfilePage = lazyChunk(() => import('../pages/profile').then((m) => ({ default: m.ProfilePage })))
const SettingsPage = lazyChunk(() => import('../pages/settings').then((m) => ({ default: m.SettingsPage })))
const NotFoundPage = lazyChunk(() => import('../pages/not-found').then((m) => ({ default: m.NotFoundPage })))
const CreateServerWizard = lazyChunk(() => import('../components/create-wizard').then((m) => ({ default: m.CreateServerWizard })))

export default function AuthenticatedWorkspace() {
  const auth = useAuth()
  const user = auth.snapshot?.user
  if (!user) return <AuthLoadingPage error="" onRetry={() => void auth.refresh()} />
  return <DeploymentProvider key={user.id + ':' + user.role}><RuntimeNodesProvider><DeploymentWorkspace /></RuntimeNodesProvider></DeploymentProvider>
}

function DeploymentWorkspace() {
  const auth = useAuth()
  const deployment = useDeployment()
  const t = useRemoteText()
  const navigate = useNavigate()
  const location = useLocation()
  const { language } = useUiPreferences()
  const [createOpen, setCreateOpen] = useState(false)
  const [wizardPreset, setWizardPreset] = useState<ServerTemplate | null>(null)
  const snapshot = auth.snapshot
  if (!snapshot) return <AuthLoadingPage error="" onRetry={() => void auth.refresh()} />

  const handleSignOut = async () => {
    try { await auth.signOut() } catch { /* The local session is cleared in the client even if the API is offline. */ }
    navigate('/login', { replace: true })
  }
  const openCreate = () => { setWizardPreset(null); setCreateOpen(true) }
  const openFromTemplate = (template: ServerTemplate) => { setWizardPreset(template); setCreateOpen(true) }

  return <MachineMonitorProvider enabled={deployment.localRuntime}><GuideProvider key={snapshot.user.id} userId={snapshot.user.id} admin={snapshot.user.role === 'administrator'} wizardOpen={createOpen} openWizard={openCreate}>
    <AppShell
      user={snapshot.user}
      workspaceName={snapshot.workspace.displayName}
      onSignOut={() => void handleSignOut()}
      onCreate={openCreate}
      overlay={createOpen && <ChunkBoundary language={language} onDismiss={() => setCreateOpen(false)}><CreateServerWizard key={wizardPreset?.id ?? 'new-server'} preset={wizardPreset ?? undefined} onClose={() => { setCreateOpen(false); setWizardPreset(null) }} /></ChunkBoundary>}
    >
      {deployment.status === 'unavailable' && <div role="alert" className="monitor-offline-banner"><span>{t('Deployment settings unavailable. Local controls are disabled.', 'Не удалось прочитать режим панели. Локальные действия отключены.')}</span><button type="button" className="button button-secondary" onClick={deployment.retry}>{t('Retry','Повторить')}</button></div>}
      <ChunkBoundary resetKey={location.pathname} language={language}>
      <Routes>
        <Route path="/" element={<DashboardPage onCreate={openCreate} />} />
        <Route path="/servers" element={<ServersPage onCreate={openCreate} />} />
        <Route path="/servers/nodes/:nodeId/:serverId/:section?" element={<RemoteServerDetailPage />} />
        <Route path="/servers/:serverId/*" element={deployment.localRuntime ? <ServerDetailPage /> : <div className="page-stack" role="status">{deployment.status === 'ready' ? t('This is a legacy local-server link. Use Servers to open a registered node instance; no game data has been changed.', 'Это ссылка на сервер прежней локальной установки. Откройте экземпляр узла в разделе «Серверы». Игровые данные не изменены.') : t('Local runtime has not been verified.', 'Доступность локальной среды не подтверждена.')}</div>} />
        <Route path="/machine" element={deployment.localRuntime ? <MachinePage /> : deployment.status === 'ready' ? <Navigate replace to="/machine/history" /> : <div role="status">{t('Checking deployment settings…','Проверяем режим панели…')}{deployment.status === 'unavailable' && <button onClick={deployment.retry}>{t('Retry','Повторить')}</button>}</div>} />
        <Route path="/machine/history" element={<MachineHistoryPage />} />
        <Route path="/activity" element={<ActivityPage />} />
        <Route path="/backups" element={<BackupsPage />} />
        <Route path="/templates" element={<TemplatesPage onCreate={openFromTemplate} />} />
        {snapshot.user.role === 'administrator' && <Route path="/nodes" element={<NodesPage />} />}
        <Route path="/users" element={<UsersPage />} />
        <Route path="/profile" element={<ProfilePage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
      </ChunkBoundary>
    </AppShell></GuideProvider>
  </MachineMonitorProvider>
}
