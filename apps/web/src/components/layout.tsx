import { GuideUnavailableNotice, TourInvitation } from '../onboarding/invitation'
import { useEffect, useMemo, useRef, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import {
  Activity, Archive, Blocks, CalendarDays, ChevronDown, ChevronRight, Computer, FilePlus2,
  LayoutDashboard, Menu, Network, PanelLeftClose, PanelLeftOpen, Search, Server, Settings2, ShieldCheck, Users, X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { getLocalServers } from '../api/servers'
import type { LocalServerSummary } from '@mmsmanager/shared'
import { Button, IconButton } from './ui'
import { BrandGlyph } from './brand-glyph'
import { useMachineStatus } from '../state/use-machine-monitor'
import { useAuth } from '../state/use-auth'
import type { AuthUser } from '@mmsmanager/shared'
import { updateUserPreferences } from '../api/auth'
import { useUiPreferences } from '../i18n/locale-context'
import { currentLocale, translateText } from '../i18n/catalog'

type NavItem = { label: string; to: string; icon: LucideIcon; exact?: boolean }
const operations: NavItem[] = [
  { label: 'Dashboard', to: '/', icon: LayoutDashboard, exact: true },
  { label: 'Servers', to: '/servers', icon: Server },
  { label: 'Machine', to: '/machine', icon: Computer },
  { label: 'Activity', to: '/activity', icon: Activity },
  { label: 'Backups', to: '/backups', icon: Archive },
]
const library: NavItem[] = [{ label: 'Templates', to: '/templates', icon: Blocks }]
const administration: NavItem[] = [
  { label: 'Nodes', to: '/nodes', icon: Network },
  { label: 'Users', to: '/users', icon: Users },
  { label: 'Settings', to: '/settings', icon: Settings2 },
]

export function AppShell({ children, overlay, onCreate, onSignOut, user, workspaceName }: { children: React.ReactNode; overlay?: React.ReactNode; onCreate: () => void; onSignOut: () => void; user: AuthUser; workspaceName: string }) {
  const { replaceSnapshot } = useAuth()
  const { preferences: uiPreferences } = useUiPreferences()
  const [collapsed, setCollapsed] = useState(user.preferences.compactNavigation)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [sidebarPreferenceError, setSidebarPreferenceError] = useState(false)
  const [sidebarSaving, setSidebarSaving] = useState(false)
  const sidebarSaveInFlight = useRef(false)
  const desiredCollapsed = useRef(user.preferences.compactNavigation)
  const [registeredServers, setRegisteredServers] = useState<LocalServerSummary[]>([])
  const location = useLocation()
  // Keep the detail header, permission checks and process controls mounted for the
  // same server. Navigating to a different server must still reset all of them.
  const pageKey = /^\/servers\/[^/]+/.exec(location.pathname)?.[0] ?? location.pathname
  const accountNavigation = user.role === 'administrator' ? administration : administration.filter((item) => (item.to !== '/users' && item.to !== '/nodes'))

  useEffect(() => {
    if (sidebarSaveInFlight.current) return
    desiredCollapsed.current = user.preferences.compactNavigation
    setCollapsed(user.preferences.compactNavigation)
  }, [user.id, user.preferences.compactNavigation])

  const toggleSidebar = () => {
    const next = !desiredCollapsed.current
    desiredCollapsed.current = next
    setCollapsed(next)
    setSidebarPreferenceError(false)
    if (sidebarSaveInFlight.current) return
    sidebarSaveInFlight.current = true
    setSidebarSaving(true)
    void saveSidebarPreference()
  }

  async function saveSidebarPreference() {
    let confirmed = user.preferences.compactNavigation
    try {
      while (desiredCollapsed.current !== confirmed) {
        const target = desiredCollapsed.current
        const updated = await updateUserPreferences({ compactNavigation: target, defaultLanding: user.preferences.defaultLanding })
        confirmed = updated.user.preferences.compactNavigation
        // Keep the shared session snapshot and the shell preference in sync.
        replaceSnapshot(updated)
      }
    } catch {
      desiredCollapsed.current = confirmed
      setCollapsed(confirmed)
      setSidebarPreferenceError(true)
    } finally {
      sidebarSaveInFlight.current = false
      setSidebarSaving(false)
    }
  }

  useEffect(() => {
    setMobileOpen(false)
    setProfileOpen(false)
  }, [location.pathname])

  useEffect(() => {
    const controller = new AbortController()
    const load = () => { void getLocalServers(controller.signal).then(setRegisteredServers).catch(() => undefined) }
    load()
    window.addEventListener('mmsmanager:server-lifecycle', load)
    return () => { controller.abort(); window.removeEventListener('mmsmanager:server-lifecycle', load) }
  }, [location.pathname])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearchOpen((open) => !open)
      }
      if (event.key === 'Escape') {
        setSearchOpen(false)
        setProfileOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const pageTitle = useMemo(() => {
    if (location.pathname.startsWith('/servers/nodes/')) return uiPreferences.language === 'ru' ? 'Удалённый сервер' : 'Remote server'
    if (location.pathname.startsWith('/servers/')) return registeredServers.find((server) => location.pathname.includes(server.id))?.name ?? (uiPreferences.language === 'ru' ? 'Сервер' : 'Server')
    if (location.pathname === '/machine/history') {
      const remote = user.role === 'administrator' && new URLSearchParams(location.search).get('source')?.startsWith('node:')
      return remote
        ? (uiPreferences.language === 'ru' ? 'Удалённая история' : 'Remote history')
        : (uiPreferences.language === 'ru' ? 'История компьютера' : 'Machine history')
    }
    return [...operations, ...library, ...accountNavigation].find((item) => item.to === location.pathname)?.label ?? workspaceName
  }, [location.pathname, location.search, uiPreferences.language, user.role, accountNavigation, workspaceName, registeredServers])

  return (
    <div className={`app-frame theme-${uiPreferences.theme} accent-${uiPreferences.accent} density-${uiPreferences.density} ${uiPreferences.reducedMotion ? 'motion-reduced' : ''} ${collapsed ? 'sidebar-collapsed' : ''}`}>
      {mobileOpen && <button aria-label="Close navigation" className="mobile-scrim" onClick={() => setMobileOpen(false)} />}
      <aside className={`sidebar ${mobileOpen ? 'mobile-open' : ''}`}>
        <div className="brand-row">
          <NavLink to="/" className="brand-mark" aria-label={translateText('MMSManager dashboard', currentLocale())}><BrandGlyph /><span className="brand-name" data-no-translate>MMSManager</span></NavLink>
          <IconButton icon={collapsed ? PanelLeftOpen : PanelLeftClose} label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} data-guide-target="sidebar-toggle" className="collapse-sidebar" aria-expanded={!collapsed} aria-busy={sidebarSaving} onClick={toggleSidebar} />
          <IconButton icon={X} label="Close navigation" className="close-mobile" onClick={() => setMobileOpen(false)} />
        </div>

        <button className="sidebar-search" onClick={() => setSearchOpen(true)}><Search size={16} /><span>Search</span><kbd data-no-translate>Ctrl K</kbd></button>

        <div className="sidebar-scroll">
          <NavGroup title="Workspace" items={operations} serverCount={registeredServers.length} />
          <div className="sidebar-divider" />
          <NavGroup title="Library" items={library} />
          <div className="sidebar-divider" />
          <NavGroup title="Account" items={accountNavigation} />
        </div>

        <div className="sidebar-bottom">
          <SidebarMachineStatus />
          <button className="profile-trigger" onClick={() => setProfileOpen((value) => !value)} aria-expanded={profileOpen}>
            <ProfileAvatar user={user} /><span className="profile-copy"><strong data-no-translate>{user.displayName}</strong><small>{user.role === 'administrator' ? 'Administrator' : 'Member'}</small></span><ChevronDown size={15} className="profile-chevron" />
          </button>
          {profileOpen && <div className="profile-menu">
            <NavLink to="/profile"><ProfileAvatar user={user} small /><span><strong>Profile</strong><small>Account details and security</small></span></NavLink>
            {user.role === 'administrator' && <NavLink to="/users"><Users size={15} /><span><strong>User directory</strong><small>Manage workspace accounts</small></span></NavLink>}
            <NavLink to="/settings"><Settings2 size={15} /><span><strong>Settings</strong><small>Workspace and preferences</small></span></NavLink>
            <button className="profile-menu-signout" onClick={onSignOut}><ShieldCheck size={15} /><span>Sign out</span></button>
          </div>}
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div className="topbar-left"><IconButton icon={Menu} label="Open navigation" data-guide-target="mobile-menu" className="menu-mobile" onClick={() => setMobileOpen(true)} /><span className="topbar-page" data-no-translate={location.pathname.startsWith('/servers/') || ![...operations, ...library, ...accountNavigation].some((item) => item.to === location.pathname) ? '' : undefined}>{pageTitle}</span><span className="breadcrumb-divider">/</span><span className="breadcrumb-current">Workspace</span></div>
          <div className="topbar-actions"><button className="top-search" onClick={() => setSearchOpen(true)}><Search size={15} /><span>Search pages</span><kbd data-no-translate>Ctrl K</kbd></button><span className="topbar-separator" /><TopbarMachineStatus />{user.role === 'administrator' && <Button kind="primary" icon={FilePlus2} onClick={onCreate} className="top-create">Create server</Button>}</div>
        </header>
        {sidebarPreferenceError && <div className="sidebar-preference-error" role="status">Sidebar preference could not be saved.</div>}
        <div className="page-content" key={pageKey}><GuideUnavailableNotice/><TourInvitation id="welcome" />{children}</div>
      </main>
      {searchOpen && <QuickSearch onClose={() => setSearchOpen(false)} includeUsers={user.role === 'administrator'} registeredServers={registeredServers} />}
      {overlay}
      <div data-guide-layer />
    </div>
  )
}

function SidebarMachineStatus() {
  const { apiStatus, machineStatus } = useMachineStatus()
  const live = apiStatus === 'online' && machineStatus === 'live'
  const problem = apiStatus === 'offline' ? 'Connection unavailable' : apiStatus === 'checking' ? 'Updating' : machineStatus === 'stale' ? 'Out of date' : machineStatus !== 'live' ? 'No reading yet' : ''
  const tone = live ? 'live' : apiStatus === 'offline' ? 'offline' : machineStatus === 'stale' ? 'stale' : ''
  return <div className="local-node"><span className="node-icon"><Computer size={16} /></span><div><strong>Local machine</strong>{problem && <span>{problem}</span>}</div><span className={`node-dot ${tone}`} role="status" aria-label={translateText(live ? 'Machine monitoring is current' : problem, currentLocale())} title={translateText(live ? 'Monitoring current' : problem, currentLocale())} /></div>
}

function TopbarMachineStatus() {
  const { apiStatus, machineStatus } = useMachineStatus()
  const live = apiStatus === 'online' && machineStatus === 'live'
  const problem = apiStatus === 'offline' ? 'Connection unavailable' : apiStatus === 'checking' ? 'Updating' : machineStatus === 'stale' ? 'Out of date' : machineStatus !== 'live' ? 'No reading yet' : ''
  return <span className={`top-demo ${live ? 'machine-live' : problem ? 'machine-problem' : ''}`} title={translateText(problem || 'Monitoring current', currentLocale())} aria-label={translateText(live ? 'Local machine monitoring is current' : `Local machine: ${problem}`, currentLocale())}><span aria-hidden="true" />Local machine</span>
}

function NavGroup({ title, items, serverCount }: { title: string; items: NavItem[]; serverCount?: number }) {
  return <nav className="nav-group" aria-label={title}>
    <p className="nav-group-title">{title}</p>
    {items.map(({ label, to, icon: Icon, exact }) => <NavLink key={to} to={to} end={exact} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`} title={label}>
      <Icon size={17} strokeWidth={1.7} /><span>{label}</span>{label === 'Servers' && serverCount !== undefined && <span className="nav-count">{serverCount}</span>}
    </NavLink>)}
  </nav>
}

function QuickSearch({ onClose, includeUsers, registeredServers }: { onClose: () => void; includeUsers: boolean; registeredServers: LocalServerSummary[] }) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const navigate = useNavigate()
  const entries: Array<{ label: string; to: string; icon: LucideIcon; group: string; dynamicLabel?: boolean }> = [
    ...operations.map(({ label, to, icon }) => ({ label, to, icon, group: 'Workspace' })),
    { label: 'Machine history', to: '/machine/history', icon: CalendarDays, group: 'Machine' },
    ...library.map(({ label, to, icon }) => ({ label, to, icon, group: 'Library' })),
    ...administration.filter((item) => includeUsers || (item.to !== '/users' && item.to !== '/nodes')).map(({ label, to, icon }) => ({ label, to, icon, group: 'Account' })),
    ...registeredServers.map((server) => ({ label: server.name, to: `/servers/${server.id}/overview`, icon: Server, group: 'Servers', dynamicLabel: true })),
  ]
  const shown = entries.filter((entry) => entry.label.toLowerCase().includes(query.toLowerCase()))
  const openEntry = (to: string) => {
    navigate(to)
    onClose()
  }
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && shown.length) {
      event.preventDefault()
      setActiveIndex((index) => (index + 1) % shown.length)
    } else if (event.key === 'ArrowUp' && shown.length) {
      event.preventDefault()
      setActiveIndex((index) => (index - 1 + shown.length) % shown.length)
    } else if (event.key === 'Enter' && shown[activeIndex]) {
      event.preventDefault()
      openEntry(shown[activeIndex]!.to)
    }
  }
  return <div className="overlay-scrim quick-search-scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <div className="quick-search-dialog" role="dialog" aria-modal="true" aria-label="Search pages">
      <div className="quick-search-input"><Search size={18} /><input autoFocus value={query} onKeyDown={handleKeyDown} onChange={(event) => { setQuery(event.target.value); setActiveIndex(0) }} placeholder="Search pages and servers" aria-label="Search pages and servers" /><kbd>ESC</kbd><IconButton icon={X} label="Close search" onClick={onClose} /></div>
      <div className="quick-search-results" role="listbox" aria-label="Search results">
        {shown.length ? shown.map(({ label, to, icon: Icon, group, dynamicLabel }, index) => <button id={`quick-result-${index}`} role="option" aria-selected={index === activeIndex} className={index === activeIndex ? 'active' : ''} key={to} onMouseEnter={() => setActiveIndex(index)} onClick={() => openEntry(to)}><span className="search-result-icon"><Icon size={16} /></span><span data-no-translate={dynamicLabel ? '' : undefined}>{label}</span><small>{group}</small><ChevronRight size={14} /></button>) : <div className="search-empty">No matching pages</div>}
      </div>
      <div className="quick-search-foot"><span><kbd>↑</kbd><kbd>↓</kbd> to navigate</span><span><kbd>Enter</kbd> to open</span></div>
    </div>
  </div>
}

function ProfileAvatar({ user, small = false }: { user: AuthUser; small?: boolean }) {
  const initials = user.displayName.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || user.username.slice(0, 2).toUpperCase()
  return <span className={`avatar ${user.role === 'administrator' ? 'avatar-green' : ''} ${small ? 'avatar-small' : ''} ${user.avatarUrl ? 'avatar-with-image' : ''}`} data-no-translate>
    {user.avatarUrl && <img src={user.avatarUrl} alt="" />}
    {!user.avatarUrl && initials}
  </span>
}
