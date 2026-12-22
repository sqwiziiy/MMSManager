import { Badge } from './ui'

export function WorkspaceConsoleToolbar({ live, title, detail, state }: { live: boolean; title: string; detail: string; state: string }) {
  return <div className="local-console-toolbar"><div><span className={'console-live-dot' + (live ? '' : ' idle')} />
    <strong>{title}</strong><span>{detail}</span></div><Badge tone={live ? 'good' : 'neutral'}>{state}</Badge></div>
}
