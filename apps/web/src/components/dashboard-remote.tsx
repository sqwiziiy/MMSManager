import { ArrowRight, Server } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { TelemetryNode } from '../api/remote-telemetry'
import type { RuntimeNode } from '../api/remote-servers'
import { useRemoteText } from '../lib/use-remote-servers'
import { RemoteHostReadings } from './remote-telemetry'
import { RemoteStateBadge } from './remote-server-ui'
import { Card, SectionHeading } from './ui'

export function DashboardNodeFilter({ nodes, selected, onSelect, allowLocal = true }: {
  nodes: RuntimeNode[]; selected: string; onSelect: (scope: string) => void; allowLocal?: boolean
}) {
  const t = useRemoteText()
  return <div className="remote-telemetry-switcher history-filter-row" data-no-translate>
    <label htmlFor="dashboard-node">{t('Show node', 'Показать узел')}</label>
    <select id="dashboard-node" value={selected} onChange={(event) => onSelect(event.target.value)}>
      {allowLocal && <option value="all">{t('All nodes', 'Все узлы')}</option>}
      {allowLocal && <option value="local">{t('Legacy local runtime', 'Прежняя локальная установка')}</option>}
      {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
    </select>
    {selected === 'all' && <span>{t('CPU usage is shown separately for each machine.', 'Загрузка CPU показана отдельно для каждой машины.')}</span>}
  </div>
}

export function DashboardRemoteHosts({ nodes, failed, inventory, detailed }: {
  nodes: TelemetryNode[] | null; failed: boolean; inventory: RuntimeNode[]; detailed: boolean
}) {
  const t = useRemoteText()
  if (!inventory.length) return null
  const byId = new Map(nodes?.map((node) => [node.id, node]))
  return <Card className="remote-dashboard-hosts" data-no-translate>
    <SectionHeading title={t('Game node load', 'Нагрузка игровых узлов')} action={<Link className="text-link" to="/nodes">{t('Nodes', 'Узлы')} <ArrowRight size={14} /></Link>} />
    {failed && <p role="status">{t('Could not refresh node metrics.', 'Не удалось обновить метрики узлов.')}</p>}
    <div className="remote-telemetry-grid">{inventory.map((item) => <RemoteHostReadings key={item.id} node={byId.get(item.id) ?? { id: item.id, name: item.name, online: false, lastSampleAt: null, sample: null }} detailed={detailed} failed={failed} />)}</div>
  </Card>
}

export function DashboardRemoteServers({ inventory, failed, includeNodeName }: {
  inventory: RuntimeNode[]; failed: boolean; includeNodeName: boolean
}) {
  const t = useRemoteText()
  const fleet = inventory.flatMap((node) => node.servers.map((server) => ({ node, server })))
  return <div className="fleet-list" data-no-translate>
    {fleet.slice(0, 5).map(({ node, server }) => <Link className="fleet-row" to={`/servers/nodes/${node.id}/${server.id}/overview`} key={`${node.id}:${server.id}`}>
      <span className="local-server-icon"><Server size={16} /></span>
      <span className="fleet-row-main"><strong>{server.name}</strong><small>{includeNodeName ? `${node.name} · ` : ''}{server.managed ? t('Managed', 'Управляемый') : t('Read only', 'Только чтение')}</small></span>
      <span className="fleet-row-right"><RemoteStateBadge online={node.online && !failed} state={server.state} /></span>
    </Link>)}
    {!fleet.length && <div className="local-server-empty">{failed || inventory.some(node => !node.online) ? t('Server inventory is unavailable.', 'Реестр серверов недоступен.') : t('No servers registered on the selected nodes.', 'На выбранных узлах нет зарегистрированных серверов.')}</div>}
  </div>
}
