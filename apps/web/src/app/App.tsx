import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from '../components/chunk-boundary'
import { BrowserRouter, Navigate, useLocation } from 'react-router-dom'
import { AuthLoadingPage, LoginPage, RequiredPasswordChangePage, SetupPage } from '../pages/auth-pages'
import { AuthProvider } from '../state/auth-provider'
import { useAuth } from '../state/use-auth'
import { LocaleProvider } from '../i18n/locale'

const AuthenticatedWorkspace = lazyChunk(() => import('./workspace'))

export function App() {
  return <BrowserRouter><AuthProvider><LocaleProvider><ChunkBoundary><SessionRouter /></ChunkBoundary></LocaleProvider></AuthProvider></BrowserRouter>
}

function SessionRouter() {
  const auth = useAuth()
  const location = useLocation()
  const intended = `${location.pathname}${location.search}${location.hash}`
  const safeState = location.pathname === '/login' || location.pathname === '/setup' ? location.state : { from: intended }

  if (auth.phase === 'loading') return <AuthLoadingPage error="" onRetry={() => void auth.refresh()} />
  if (auth.phase === 'unavailable') return <AuthLoadingPage error={auth.error ?? 'The local API is unavailable.'} onRetry={() => void auth.refresh()} />

  if (auth.phase === 'setup-required') {
    if (location.pathname === '/setup') return <SetupPage />
    return <Navigate to="/setup" replace state={safeState} />
  }

  if (auth.phase === 'authenticated') {
    if (auth.snapshot?.user.mustChangePassword) {
      if (location.pathname === '/password-change') return <RequiredPasswordChangePage />
      return <Navigate to="/password-change" replace state={safeState} />
    }
    if (location.pathname === '/login' || location.pathname === '/setup') {
      const fallback = auth.snapshot?.user.preferences.defaultLanding === 'machine' ? '/machine' : '/'
      const from = location.state && typeof location.state === 'object' && 'from' in location.state ? location.state.from : null
      const target = typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') ? from : fallback
      return <Navigate to={target} replace />
    }
    return <AuthenticatedWorkspace />
  }

  if (location.pathname === '/setup') return <Navigate to="/login" replace />
  if (location.pathname === '/login') return <LoginPage />
  return <Navigate to="/login" replace state={safeState} />
}
