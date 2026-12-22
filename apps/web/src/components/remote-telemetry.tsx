import { CalendarDays, Cpu } from 'lucide-react'
import { Link } from 'react-router-dom'
import { type TelemetryNode } from '../api/remote-telemetry'
import { Badge } from './ui'
import { useRemoteText } from '../lib/use-remote-servers'
import { useUiPreferences } from '../i18n/locale-context'
import { formatRate } from '../lib/format'
import { telemetryBytes, telemetryDuration, telemetryPercent, telemetryHistoryLink } from '../lib/remote-telemetry-format'
import './remote-telemetry.css'

export function RemoteHostReadings({ node, detailed = false, failed = false }: { node: TelemetryNode; detailed?: boolean; failed?: boolean }) {
  const t = useRemoteText()
  const { language } = useUiPreferences()
  const host = node.sample?.host
  const current = node.online && !failed && host !== undefined
  const updated = node.lastSampleAt
  const rate = (value: number | null) => value === null ? '—' : formatRate(value)
  return <section className="remote-telemetry-host" data-no-translate>
    <div className="remote-telemetry-heading">
      <strong><Cpu size={15} />{node.name}</strong>
      <Badge tone={current ? 'good' : 'warn'}>{current ? t('Current', 'Актуально') : t('No live readings', 'Нет текущих замеров')}</Badge>
    </div>
    <div className="remote-telemetry-facts">
      <Fact title="CPU" value={telemetryPercent(host?.cpuPercent ?? null)} />
      <Fact title={t('RAM', 'Память')} value={host ? `${telemetryBytes(host.memoryUsedBytes)} / ${telemetryBytes(host.memoryTotalBytes)}` : '—'} />
      <Fact title="RX / TX" value={host ? `${rate(host.rxBytesPerSecond)} / ${rate(host.txBytesPerSecond)}` : '—'} />
      {detailed && <>
        <Fact title={t('Processor / logical cores', 'Процессор / логические ядра')} value={host ? `${host.cpuModel ?? '—'} / ${host.coreCount ?? '—'}` : '—'} />
        <Fact title="Swap" value={host ? `${telemetryBytes(host.swapUsedBytes)} / ${telemetryBytes(host.swapTotalBytes)}` : '—'} />
        <Fact title={t('Machine uptime (h:mm:ss)', 'Время работы узла (ч:мм:сс)')} value={telemetryDuration(host?.uptimeSeconds ?? null)} />
        <Fact title={t('Load average (1 / 5 / 15 min)', 'Средняя нагрузка (1 / 5 / 15 мин)')} value={host?.loadAverage?.map((value) => value.toLocaleString(language, { maximumFractionDigits: 2 })).join(' / ') ?? '—'} />
        <Fact title={t('Temperatures', 'Температуры')} value={host?.temperatures.length ? host.temperatures.map((sensor) => `${sensor.name}: ${sensor.celsius.toLocaleString(language, { maximumFractionDigits: 1 })} °C`).join(' · ') : '—'} />
      </>}
    </div>
    {detailed && !!host?.disks.length && <ul className="remote-telemetry-disks" aria-label={t('Storage volumes', 'Диски')}>
      {host.disks.map((disk) => <li key={disk.id}>
        <strong>{disk.name}</strong><span>{t('Used', 'Занято')}: {telemetryBytes(disk.usedBytes)} · {t('Available', 'Свободно')}: {telemetryBytes(disk.availableBytes)} · {t('Total', 'Всего')}: {telemetryBytes(disk.totalBytes)}</span>
      </li>)}
    </ul>}
    <div className="remote-telemetry-foot">
      <small>{updated === null ? t('No verified sample yet', 'Подтверждённых замеров пока нет') : <>{current ? t('Sampled', 'Замер') : t('Last verified reading', 'Последний достоверный замер')}: <time dateTime={new Date(updated).toISOString()}>{new Date(updated).toLocaleString(language)}</time></>}</small>
      <Link to={telemetryHistoryLink(node.id)} className="text-link"><CalendarDays size={14} />{t('History', 'История')}</Link>
    </div>
  </section>
}

function Fact({ title, value }: { title: string; value: string }) {
  return <div><small>{title}</small><strong>{value}</strong></div>
}
