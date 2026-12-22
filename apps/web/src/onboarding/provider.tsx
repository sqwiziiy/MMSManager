import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ChunkBoundary } from '../components/chunk-boundary'
import { lazyChunk } from '../lib/load-chunk'
import { GuideContext, type Run } from './context'
import { adminOnly, progressStore, storageKey, type RecordValue, type Tour } from './progress'
import { welcomeRoutes } from './routes'

const Overlay = lazyChunk(() => import('./overlay'))
export function GuideProvider({ userId, admin, wizardOpen, openWizard, children }: { userId: string; admin: boolean; wizardOpen: boolean; openWizard: () => void; children: ReactNode }) {
  const key = storageKey(userId)
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const [landing] = useState(pathname)
  const [error,setError] = useState(false)
  const [active, setActive] = useState<Run | null>(null)
  const [pending, setPending] = useState<Tour | null>(null)
  // React Router may commit the old route once after our next-step state has changed.
  // Permit exactly that transition, never arbitrary navigation or an indefinite wait.
  const transition = useRef<{from:string;to:string;until:number}|null>(null)
  const goTo = useCallback((path:string)=>{
    if(path===pathname)return
    transition.current={from:pathname,to:path,until:Date.now()+3500};navigate(path)
  },[navigate,pathname])
  const trigger = useRef<HTMLElement | null>(null)
  const [storage] = useState(() => progressStore(key, () => localStorage))
  const [progress, setProgress] = useState(storage.read)
  const current = useRef(progress)
  const store = useCallback((tour?: Tour, value?: RecordValue) => {
    current.current = storage.write(tour, value); setProgress(current.current)
  }, [storage])
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === key || event.key === null) {
      current.current = storage.read(); setProgress(current.current); setActive(null); setPending(null)
    } }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [key,storage])
  const pause = useCallback(() => {
    transition.current=null; setActive(null); setPending(null)
    const previous = trigger.current; trigger.current = null
    const scope = document.querySelector('[data-guide-layer]')
    requestAnimationFrame(() => {
      if (!scope?.isConnected) return
      const fallback = document.querySelector<HTMLElement>('[role="dialog"] input:not([disabled])') ?? document.querySelector<HTMLElement>('main h1') ?? document.querySelector<HTMLElement>('main')
      const target = previous?.isConnected && previous.getClientRects().length ? previous : fallback
      if (target) { if (target === fallback && !target.hasAttribute('tabindex') && target.tagName !== 'INPUT') target.tabIndex = -1; target.focus({preventScroll:true}) }
    })
  }, [])
  useEffect(() => {
    const transit=transition.current
    if (transit && pathname===transit.to) transition.current=null
    if (transit && pathname===transit.from && Date.now()<transit.until && (active||pending) && (admin || !adminOnly((active?.tour??pending)!))) {
      const timer=window.setTimeout(()=>{if(transition.current===transit){pause();setError(true)}},Math.max(1,transit.until-Date.now()))
      return ()=>clearTimeout(timer)
    }
    if (active && (pathname !== active.path || (active.tour === 'wizard') !== wizardOpen || (!admin && adminOnly(active.tour)))) pause()
    if (pending && ((!admin && adminOnly(pending)) || (pending === 'wizard' && !wizardOpen) ||
      (pending === 'workspace' && pathname !== '/servers' && !pathname.startsWith('/servers/')) ||
      (pending === 'worlds' && pathname !== '/backups') || (pending === 'users' && pathname !== '/users') || (pending === 'nodes' && pathname !== '/nodes'))) setPending(null)
  }, [active, pending, pathname, admin, wizardOpen, pause])
  useEffect(() => {
    if (!pending || pending === 'workspace') return
    const timeout = window.setTimeout(() => { setPending(null); setError(true) }, 3500)
    return () => clearTimeout(timeout)
  }, [pending])
  const start = useCallback((tour: Tour, element: HTMLElement | null, replay = false) => {
    if (adminOnly(tour) && !admin) return
    setError(false)
    if (element) trigger.current = element
    const saved = current.current[tour]
    const step = !replay && saved?.status === 'started' ? saved.step : 0
    const path = tour === 'welcome' ? welcomeRoutes(admin)[step] ?? '/' : pathname
    setPending(null); setActive({ tour, step, path, restart: replay }); store(tour, { status: 'started', step })
    goTo(path)
  }, [admin, pathname, goTo, store])
  const save = useCallback((tour: Tour, status: 'skipped' | 'done') => {
    store(tour, { status, step: 0 }); pause()
  }, [pause, store])
  const advance = useCallback((step: number, path: string) => {
    if (!active) return
    setActive({ ...active, step, path }); store(active.tour, { status: 'started', step })
    goTo(path)
  }, [active, store, goTo])
  const replay = (tour: Tour, element: HTMLElement) => {
    if (!admin && adminOnly(tour)) return
    setError(false); trigger.current = element
    if (tour === 'welcome') return start(tour, element, true)
    setPending(tour)
    if (tour === 'wizard') openWizard()
    else goTo(tour === 'workspace' ? '/servers' : tour === 'worlds' ? '/backups' : '/' + tour)
  }
  return <GuideContext.Provider value={{ progress, active, pending, landing, error, clearError: () => setError(false), admin, wizardOpen, start, save, advance, pause, replay, reset: () => { pause(); store() } }}>
    {children}
    {active && (admin || !adminOnly(active.tour)) && <ChunkBoundary compact onDismiss={pause}><Suspense fallback={null}><Overlay /></Suspense></ChunkBoundary>}
  </GuideContext.Provider>
}
