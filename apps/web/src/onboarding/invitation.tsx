import { useEffect } from 'react'
import { Compass } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import { useUiPreferences } from '../i18n/locale-context'
import { translateText } from '../i18n/catalog'
import { Button } from '../components/ui'
import { tours, type Tour, adminOnly } from './progress'
import { welcomeRoutes } from './routes'
import { useGuide } from './context'
import './tour.css'

export function TourInvitation({ id }: { id: Tour }) {
  const { progress, pending, active, landing, admin, wizardOpen, start, save } = useGuide()
  const { language } = useUiPreferences()
  const { pathname } = useLocation()
  const t = (value: string) => translateText(value, language)
  const permitted = (!adminOnly(id) || admin) && (id === 'wizard' ? wizardOpen : !wizardOpen)
  useEffect(() => {
    if (permitted && pending === id && !active) start(id, null, true)
  }, [permitted, pending, active, start, id])
  if (!permitted || pending || active || progress[id]?.status === 'done' || progress[id]?.status === 'skipped') return null
  const resumeWelcome = progress.welcome?.status === 'started' && welcomeRoutes(admin)[progress.welcome.step] === pathname
  const firstLogin = !progress.welcome && pathname === landing
  if (id !== 'welcome' && id !== 'wizard' && (resumeWelcome || firstLogin)) return null
  if (id === 'welcome' && !firstLogin && !resumeWelcome && (pathname.startsWith('/servers/') || ['/users','/nodes','/backups'].includes(pathname))) return null
  return <aside className="guided-invite" data-guide-invite={id} aria-label={t('Guided tours')} data-no-translate>
    <Compass size={18} aria-hidden="true"/><div><strong>{t(id === 'welcome' ? 'Welcome to MMSManager' : tours[id])}</strong>
    <small>{t(id === 'welcome' ? 'Take a short tour of your workspace.' : 'Explore this section without changing anything.')}</small></div>
    <div className="guided-invite-actions"><Button type="button" kind="secondary" onClick={e => start(id, e.currentTarget)}>{t(progress[id]?.status === 'started' ? 'Resume tour' : 'Start tour')}</Button><Button type="button" kind="quiet" onClick={() => save(id, 'skipped')}>{t('Skip tour')}</Button></div>
  </aside>
}
export function GuideUnavailableNotice() {
  const {error, clearError} = useGuide(); const {language} = useUiPreferences()
  if (!error) return null
  return <div className="guided-invite" role="status">{translateText('No available steps on this page.',language)}<Button onClick={clearError}>{translateText('Close',language)}</Button></div>
}
export function ChooseServerNotice() {
  const {pending, pause} = useGuide(); const {language} = useUiPreferences()
  if (pending !== 'workspace') return null
  return <div className="guided-invite" role="status">{translateText('Select a server you can access to start its tour.',language)}<Button onClick={pause}>{translateText('Cancel',language)}</Button></div>
}
