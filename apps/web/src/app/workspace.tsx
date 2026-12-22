import { GuideProvider } from '../onboarding/provider'
import { useUiPreferences } from '../i18n/locale-context'
import { useState } from 'react'
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from '../components/chunk-boundary'
import { AppShell } from '../components/layout'
import type { ServerTemplate } from '@mmsmanager/shared'
import { useAuth } from '../state/use-auth'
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

  return <MachineMonitorProvider><GuideProvider key={snapshot.user.id} userId={snapshot.user.id} admin={snapshot.user.role === 'administrator'} wizardOpen={createOpen} openWizard={openCreate}>
    <AppShell
      user={snapshot.user}
      workspaceName={snapshot.workspace.displayName}
      onSignOut={() => void handleSignOut()}
      onCreate={openCreate}
      overlay={createOpen && <ChunkBoundary language={language} onDismiss={() => setCreateOpen(false)}><CreateServerWizard key={wizardPreset?.id ?? 'new-server'} preset={wizardPreset ?? undefined} onClose={() => { setCreateOpen(false); setWizardPreset(null) }} /></ChunkBoundary>}
    >
      <ChunkBoundary resetKey={location.pathname} language={language}>
      <Routes>
        <Route path="/" element={<DashboardPage onCreate={openCreate} />} />
        <Route path="/servers" element={<ServersPage onCreate={openCreate} />} />
        <Route path="/servers/nodes/:nodeId/:serverId/:section?" element={<RemoteServerDetailPage />} />
        <Route path="/servers/:serverId/*" element={<ServerDetailPage />} />
        <Route path="/machine" element={<MachinePage />} />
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
