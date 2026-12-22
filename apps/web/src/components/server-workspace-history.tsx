import { useState } from 'react'
import { Activity, CalendarDays } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useUiPreferences } from '../i18n/locale-context'
import { lazyChunk } from '../lib/load-chunk'
import { ChunkBoundary } from './chunk-boundary'
import { Button, Card, SectionHeading } from './ui'

const Chart = lazyChunk(() => import('./workspace-history-chart').then(m => ({ default: m.WorkspaceHistoryChart })))

/** Chart code and minute rollups are fetched only if requested. No live-process permission is implied. */
export function WorkspaceHistory({ node, serverId }: { node: string; serverId: string }) {
  const { language } = useUiPreferences()
  const ru = language === 'ru'
  const [expanded, setExpanded] = useState(false)
  const source = node === 'local' ? serverId : `node:${node}:${serverId}`
  const query = new URLSearchParams({ source })
  return <Card className="workspace-history-card">
    <SectionHeading title={ru ? 'Статистика процесса' : 'Process history'} action={<div className="workspace-history-actions">
      <Button type="button" kind="quiet" icon={Activity} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {ru ? 'График ЦП за сегодня' : 'Today’s CPU chart'}</Button>
      <Link className="text-link" to={'/machine/history?' + query}><CalendarDays size={14} />{ru ? 'История' : 'History'}</Link>
      <Link className="text-link" to={'/machine/history?' + query + '&view=range'}>{ru ? 'За период' : 'Explore period'}</Link>
    </div>} />
    {expanded && <ChunkBoundary compact resetKey={source}><Chart node={node} serverId={serverId} /></ChunkBoundary>}
  </Card>
}
