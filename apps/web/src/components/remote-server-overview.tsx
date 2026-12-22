import { ProcessExitFact } from './process-exit-fact'
import { Link } from 'react-router-dom'
import { useUiPreferences } from '../i18n/locale-context'
import { translateText } from '../i18n/catalog'
import { useRemoteText } from '../lib/use-remote-servers'
import { telemetryBytes, telemetryDuration, telemetryPercent } from '../lib/remote-telemetry-format'
import type { RemoteServer, RuntimeNode } from '../api/remote-servers'
import type { TelemetryNode } from '../api/remote-telemetry'
import { WorkspaceOverview } from './server-workspace'
import { WorkspaceHistory } from './server-workspace-history'
import { SoftwareIdentity } from './software-identity'
import { statusLabel } from '../pages/server-status-label'

export function RemoteServerOverview({ server, node, telemetry, loading, failed, online,canViewHistory=true }: {
  server: RemoteServer; node: RuntimeNode; telemetry: TelemetryNode | undefined; online: boolean; loading: boolean; failed: boolean;canViewHistory?:boolean
}) {
  const t = useRemoteText()
  const { language } = useUiPreferences()
  const tr = (value: string) => translateText(value, language)
  const sample = telemetry?.sample?.servers.find(entry => entry.id === server.id)
  const time = telemetry?.lastSampleAt
  const hasSample = sample !== undefined && time != null
  // The backend verifies transport liveness AND freshness. A lifecycle transition
  // can arrive before its telemetry; never label a sample from the old state live.
  const fresh = hasSample && online && !failed && telemetry?.online === true && sample.state === server.state
  const freshness = fresh ? 'live' : hasSample ? 'stale' : loading && !failed ? 'loading' : 'missing'
  const state = online ? tr(statusLabel(server.state)) : t('Unknown', 'Неизвестно')
  const sampled = hasSample && <>{fresh ? t('Sampled', 'Замер') : t('Last verified reading', 'Последний достоверный замер')}: <time dateTime={new Date(time).toISOString()}>{new Date(time).toLocaleString(language)}</time></>
  const unavailable = t('No verified process sample yet.', 'Подтверждённых замеров процесса пока нет.')
  const reading = hasSample ? sample : undefined
  const hint = fresh ? t('Latest verified sample', 'Последний подтверждённый замер') : hasSample
    ? t('Last verified reading', 'Последний достоверный замер') : freshness === 'loading' ? tr('Loading') : tr('Unavailable')
  return <section className="page-stack remote-process-telemetry" data-testid="process-observations" data-freshness={freshness}>
    <WorkspaceOverview metrics={[
      { label: 'Players online', value: reading?.playersOnline?.toLocaleString(language) ?? '—', hint },
      { label: 'Process memory', value: telemetryBytes(reading?.memoryRssBytes ?? null), hint },
      { label: 'Uptime', value: telemetryDuration(reading?.uptimeSeconds ?? null), hint },
      { label: 'Process CPU', value: telemetryPercent(reading?.cpuPercent ?? null), hint },
    ]}
    instanceDescription={t('Registered server information.', 'Данные зарегистрированного сервера.')}
    facts={<>
      <div><span>{tr('Software')}</span><strong><SoftwareIdentity software={server.software} version={server.version} /></strong></div>
      <div><span>{tr('Configured port')}</span><strong>{server.port ?? '—'}</strong></div>
      <div><span>{t('Node', 'Узел')}</span><strong><Link to="/nodes" className="text-link" data-no-translate>{node.name}</Link></strong></div>
      <div><span>{tr('Management')}</span><strong>{server.managed ? tr('Panel managed') : tr('Read only')}</strong></div>
    </>}
    active={online && server.state === 'running'} state={state} processTitle={t('Minecraft process', 'Процесс Minecraft')}
    processDescription={tr('Runtime values are separate from machine-wide telemetry.')}
    detail={fresh ? sampled : hasSample ? t('No live readings. Showing the last verified sample.', 'Нет текущих замеров. Показаны последние достоверные данные.') : freshness === 'loading' ? tr('Loading') : unavailable}
    processFacts={<>
      {!fresh && hasSample && <div><span>{t('Observation time', 'Время замера')}</span><strong>{sampled}</strong></div>}
      <div><span>{tr('Last exit code')}</span><strong>{(online ? server.lastExitCode : (reading?.lastExitCode ?? server.lastExitCode)) ?? '—'}</strong></div>
      <ProcessExitFact value={server.lastExit}/>
      {reading && (reading.tps !== null || reading.mspt !== null) && <div><span>TPS / MSPT</span><strong>{reading.tps ?? '—'} / {reading.mspt ?? '—'}</strong></div>}
    </>} />
    {canViewHistory&&<WorkspaceHistory node={node.id} serverId={server.id} />}
  </section>
}
