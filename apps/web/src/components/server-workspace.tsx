import { TourInvitation } from '../onboarding/invitation'
import type { PropsWithChildren, ReactNode } from 'react'
import { Activity, AlertTriangle, Clock3, Cpu, Folder, Globe, HardDrive, Layers3, Package, Play, RefreshCw, ScrollText, Server, Settings2, Shield, Square, Terminal, Users, type LucideIcon } from 'lucide-react'
import { NavLink } from 'react-router-dom'
import { useUiPreferences } from '../i18n/locale-context'
import { translateText } from '../i18n/catalog'
import { Button, Card, SectionHeading } from './ui'

/** One visual contract; providers own authorization, data, routes and command semantics. */
export const workspaceSections = [
  { id: 'overview', label: 'Overview', title: 'Server overview', icon: Activity },
  { id: 'console', label: 'Console', title: 'Live console', icon: Terminal },
  { id: 'logs', label: 'Logs', title: 'Process output', icon: ScrollText },
  { id: 'players', label: 'Players', title: 'Player directory', icon: Users },
  { id: 'mods', label: 'Mods', title: 'Installed mods', icon: Layers3 },
  { id: 'files', label: 'Files', title: 'File browser', icon: Folder },
  { id: 'properties', label: 'Properties', title: 'Server properties', icon: Settings2 },
  { id: 'worlds', label: 'Worlds', title: 'World manager', icon: Globe },
  { id: 'runtime', label: 'Runtime', title: 'Runtime profile', icon: Cpu },
  { id: 'software', label: 'Server software', title: 'Server software', icon: Package },
  { id: 'backups', label: 'Backups', title: 'Backup history', icon: HardDrive },
  { id: 'automation', label: 'Automation', title: 'Scheduled tasks', icon: Clock3 },
  { id: 'access', label: 'Access', title: 'Access policy', icon: Shield },
  { id: 'danger-zone', label: 'Danger zone', title: 'Danger zone', icon: AlertTriangle },
] as const
export type WorkspaceTab = { id: string; label: string; icon: LucideIcon; disabledReason?: string | undefined }
export function Workspace({ provider, children }: PropsWithChildren<{ provider: 'local' | 'agent' }>) {
  return <div data-testid="server-workspace" data-provider={provider} className={'page-stack server-detail-page local-detail-page' + (provider === 'agent' ? ' remote-detail' : '')}>{children}</div>
}

export function WorkspaceHeader({ name, badge, identity, port, node, actions }: {
  name: string; badge: ReactNode; identity: ReactNode; port: ReactNode; node?: ReactNode; actions: ReactNode
}) {
  return <div className="server-detail-heading">
    <div className="server-detail-identity"><span className="local-server-icon detail-server-icon"><Server size={19} /></span><div>
      <div data-guide-target="server-status" className="server-detail-title"><h1 data-no-translate>{name}</h1>{badge}</div>
      <div className="server-detail-metadata">{identity}<span className="server-game-port">{port}</span>{node}</div>
    </div></div><div className="server-actions">{actions}</div>
  </div>
}

type LifecycleAction = { label: string; disabled: boolean; title?: string | undefined; run: () => void }
export function LifecycleActions({ start, stop, restart, startReason, extra }: {
  start?: LifecycleAction | undefined; stop?: LifecycleAction | undefined; restart?: LifecycleAction | undefined; startReason?: string | undefined; extra?: ReactNode
}) {
  return <>
    {start && <div className="server-start-control"><Button type="button" kind="primary" icon={Play} data-guide-target="server-process" disabled={start.disabled} title={start.title} onClick={start.run}>{start.label}</Button>{startReason && <small className="server-start-block-reason" role="status">{startReason}</small>}</div>}
    {stop && <Button type="button" kind="danger" icon={Square} data-guide-target="server-process" disabled={stop.disabled} title={stop.title} onClick={stop.run}>{stop.label}</Button>}
    {extra}
    {restart && <Button type="button" icon={RefreshCw} data-guide-target="server-process" disabled={restart.disabled} title={restart.title} onClick={restart.run}>{restart.label}</Button>}
  </>
}

export function WorkspaceTabs({ tabs, section, base, label }: { tabs: WorkspaceTab[]; section: string; base: string; label: string }) {
  const { language } = useUiPreferences()
  return <>{section !== 'worlds' && section !== 'backups' && <TourInvitation id="workspace"/>}<nav className="server-detail-tabs" data-testid="server-workspace-tabs" aria-label={label}>{tabs.map(({ id, label: text, icon: Icon, disabledReason }) => {
    const content = <><Icon size={15} />{translateText(text, language)}</>
    return disabledReason
      ? <span key={id} className={'server-detail-tab-disabled' + (section === id ? ' active' : '')} aria-disabled="true" title={disabledReason}>{content}</span>
      : <NavLink data-guide-target={'tab-'+id} key={id} to={base + '/' + id} className={section === id ? 'active' : ''}>{content}</NavLink>
  })}</nav></>
}

export function WorkspaceSectionTitle({ name, label, title }: { name: string; label: string; title: string }) {
  return <div className="server-section-heading"><div><p className="eyebrow"><span data-no-translate>{name}</span> / {label}</p><h2>{title}</h2></div></div>
}

export function WorkspaceOverview({ metrics, instanceDescription, facts, processTitle, processDescription, active, state, detail, processFacts, extra }: {
  metrics: { label: string; value: ReactNode; hint: ReactNode }[]
  instanceDescription: string; facts: ReactNode; processTitle: string; processDescription: string; active: boolean
  state: ReactNode; detail: ReactNode; processFacts: ReactNode; extra?: ReactNode
}) {
  const { language } = useUiPreferences()
  return <>
    <div className="local-runtime-metrics">{metrics.map(({ label, value, hint }) => <div key={label}><span>{translateText(label, language)}</span><strong>{value}</strong><small>{hint}</small></div>)}</div>
    <div className="local-detail-grid">
      <Card><SectionHeading title={translateText('Instance configuration', language)} description={instanceDescription} /><div className="local-detail-facts">{facts}</div></Card>
      <Card><SectionHeading title={processTitle} description={processDescription} /><div className="local-process-state"><span className={'local-process-indicator' + (active ? ' active' : '')} />
        <div><strong>{state}</strong><small>{detail}</small></div></div><div className="local-detail-facts compact">{processFacts}</div>{extra}</Card>
    </div>
  </>
}

export function WorkspaceNotice({ children, alert = false }: PropsWithChildren<{ alert?: boolean }>) {
  return <div className="local-runtime-alert" role={alert ? 'alert' : 'status'}><AlertTriangle size={16} /><span>{children}</span></div>
}

export function WorkspaceUnavailable({ title, text, children }: PropsWithChildren<{ title: string; text: string }>) {
  return <Card className="section-unavailable"><div className="local-console-empty"><Shield size={20} /><strong>{title}</strong><span>{text}</span>{children}</div></Card>
}
