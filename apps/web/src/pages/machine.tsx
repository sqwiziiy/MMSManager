import { currentLocale, translateText } from '../i18n/catalog'
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Activity, CalendarDays, CircleHelp, Cpu, Database, HardDrive, MemoryStick, Monitor, RefreshCw, Wifi } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { MachineHistory, MachineResourcePoint } from '@mmsmanager/shared'
import { MetricTrack } from '../components/charts'
import { Badge, Button, Card, PageHeading, SectionHeading } from '../components/ui'
import { useMachineMonitor } from '../state/use-machine-monitor'
import { primaryStorageVolume, useMachineStorage } from '../state/use-machine-storage'
import { LiveResourceChart } from '../components/live-chart'
import { mergeResourcePoints } from '../lib/resource-points'
import { formatBytes, formatPercent, formatRate, formatTimestamp } from '../lib/format'
import { getMachineHistory } from '../api/machine'
import { JavaInventoryCard } from '../components/java-inventory'

export function MachinePage() {
  const monitor = useMachineMonitor()
  const { storage } = useMachineStorage()
  const primaryVolume = primaryStorageVolume(storage)
  const [historyRange, setHistoryRange] = useState<'15m' | '1h' | '24h' | '7d'>(() => {
    const saved = window.localStorage.getItem('mmsmanager.machineHistoryRange')
    return saved === '15m' || saved === '1h' || saved === '7d' ? saved : '24h'
  })
  const [selectedHistory, setSelectedHistory] = useState<MachineHistory | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  useEffect(() => { window.localStorage.setItem('mmsmanager.machineHistoryRange', historyRange) }, [historyRange])
  useEffect(() => {
    if (historyRange === '24h') { setSelectedHistory(null); setHistoryError(null); return }
    let active = true
    let inFlight = false
    const refresh = async () => {
      if (inFlight) return
      inFlight = true
      setHistoryLoading(true)
      const now = Date.now()
      const duration = historyRange === '15m' ? 15 * 60_000 : historyRange === '1h' ? 60 * 60_000 : 7 * 24 * 60 * 60_000
      try {
        const result = await getMachineHistory(new Date(now - duration), new Date(now), 500)
        if (active) { setSelectedHistory(result); setHistoryError(null) }
      } catch {
        if (active) setHistoryError('This history range could not be refreshed. Showing the last saved readings.')
      } finally {
        inFlight = false
        if (active) setHistoryLoading(false)
      }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 60_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [historyRange])
  const current = monitor.current
  const sample = current?.sample ?? null
  const host = current?.host ?? null
  const timeZone = current?.timeZone ?? monitor.history?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const connected = monitor.apiStatus === 'online' && current?.status === 'live'
  const chartHistory = historyRange === '24h' ? monitor.history : selectedHistory ?? monitor.history
  const selectedRangeMs = historyRange === '15m' ? 15 * 60_000 : historyRange === '1h' ? 60 * 60_000 : historyRange === '24h' ? 24 * 60 * 60_000 : 7 * 24 * 60 * 60_000
  const chartPoints = mergeResourcePoints(chartHistory?.points ?? [], monitor.livePoints, selectedRangeMs)
  const primaryVolumeHistory = storage?.history.find((item) => item.volumeId === primaryVolume?.id)
  const storageChartPoints = useMemo<MachineResourcePoint[]>(() => (primaryVolumeHistory?.points ?? []).map((point) => ({
    observedAt: point.collectedAt,
    sampleCount: 1,
    cpuPercent: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    memoryPercent: null,
    storageUsedBytes: point.usedBytes,
    storageTotalBytes: point.totalBytes,
    storagePercent: point.usedPercent,
    rxBytesPerSecond: null,
    txBytesPerSecond: null,
  })), [primaryVolumeHistory])
  const storageBucketSeconds = useMemo(() => {
    const steps = storageChartPoints.slice(1).map((point, index) => Date.parse(point.observedAt) - Date.parse(storageChartPoints[index]!.observedAt)).filter((step) => step > 0).sort((left, right) => left - right)
    const middle = steps[Math.floor(steps.length / 2)]
    return middle ? Math.max(10, Math.round(middle / 1000)) : 30
  }, [storageChartPoints])

  return <div className="page-stack">
    <PageHeading eyebrow={!connected ? current?.status === 'stale' ? 'Stale measurements' : 'Monitoring unavailable' : undefined} title="Machine" description="Host resources and recent measurements." actions={<Link className="button button-secondary" to="/machine/history"><CalendarDays size={15} /> Machine history</Link>} />
    {monitor.apiStatus === 'offline' && <div className="monitor-offline-banner" role="status"><span><Wifi size={16} /><strong>Machine readings are unavailable</strong><small>Saved readings are marked out of date.</small></span><Button icon={RefreshCw} onClick={monitor.refreshNow}>Try again</Button></div>}
    <div className="machine-hero"><div className="machine-hero-icon"><Monitor size={24} /></div><div className="machine-hero-copy"><div><h2 data-no-translate={host?.hostname ? '' : undefined}>{host?.hostname ?? 'Waiting for host details'}</h2>{!connected && <Badge tone={current?.status === 'stale' ? 'warn' : 'neutral'}>{current?.status === 'stale' ? 'Stale sample' : 'Collecting'}</Badge>}</div><p>{host ? <><span data-no-translate>{`${host.distro ?? host.platform} ${host.release ?? ''} · ${host.architecture}`}</span> · {translateText(`${host.coreCount ?? '—'} logical cores`, currentLocale())}</> : monitor.error ?? 'Host details will appear after the first reading.'}</p></div><div className="machine-hero-state"><span>Last successful sample</span><strong data-no-translate>{formatTimestamp(current?.lastSuccessfulAt ?? null, timeZone)}</strong></div></div>
    <div className="overview-strip machine-overview-strip">
      <MachineOverviewNumber icon={Cpu} label="CPU utilization" value={formatPercent(sample?.cpuPercent ?? null)} detail={sample?.coreCount ? translateText(`${sample.coreCount} logical cores`, currentLocale()) : translateText('No CPU sample', currentLocale())} />
      <MachineOverviewNumber icon={MemoryStick} label="Memory used" value={formatBytes(sample?.memory.usedBytes ?? null)} detail={sample ? <><span data-no-translate>{formatBytes(sample.memory.availableBytes)}</span> {translateText('available', currentLocale())} · <span data-no-translate>{formatBytes(sample.memory.totalBytes)}</span> {translateText('total', currentLocale())}</> : translateText('No memory sample', currentLocale())} />
      <MachineOverviewNumber icon={HardDrive} label={primaryVolume?.name ?? 'Server storage'} value={formatBytes(primaryVolume?.usedBytes ?? null)} detail={primaryVolume ? <><span data-no-translate>{formatBytes(primaryVolume.availableBytes)}</span> {translateText('available', currentLocale())}</> : translateText('No volume reading', currentLocale())} />
      <MachineOverviewNumber icon={Wifi} label="Network receive" value={formatRate(sample?.network.rxBytesPerSecond ?? null)} detail={sample?.network.interface ? <span data-no-translate>{sample.network.interface}</span> : translateText('Default interface unavailable', currentLocale())} />
    </div>
    <div className="machine-page-grid"><Card className="machine-chart-card"><div className="card-heading-row"><div><div className="card-kicker"><Activity size={15} /> Saved measurements</div><h2>Processor activity</h2></div><div className="history-chart-actions"><div className="history-range-controls" role="group" aria-label={translateText('History range', currentLocale())}>{(['15m', '1h', '24h', '7d'] as const).map((range) => <button key={range} type="button" aria-pressed={historyRange === range} className={historyRange === range ? 'selected' : ''} onClick={() => setHistoryRange(range)}>{translateText(range, currentLocale())}</button>)}</div>{historyLoading && <span className="history-range-loading" role="status">Updating</span>}{monitor.apiStatus !== 'online' && <Badge tone="warn">Offline</Badge>}</div></div>{historyError && <div className="history-range-error" role="status">{historyError}</div>}<LiveResourceChart points={chartPoints} metric="cpuPercent" label="CPU utilization" timeZone={timeZone} bucketSeconds={chartHistory?.bucketSeconds} coveragePercent={chartHistory?.coveragePercent} rangeLabel={historyRange} /></Card>
      <Card className="machine-resource-card"><div className="card-heading-row"><div><div className="card-kicker"><MemoryStick size={15} /> Memory and load</div><h2>Host resources</h2></div>{!connected && <Badge tone="warn">Unavailable</Badge>}</div><div className="resource-breakdown full">
        <MachineMetricTrack label={<span data-no-translate>CPU</span>} value={sample?.cpuPercent ?? null} detail={host?.cpuModel ? <span data-no-translate>{host.cpuModel}</span> : translateText('CPU model unavailable', currentLocale())} tone="accent" />
        <MachineMetricTrack label="Memory" value={sample?.memory.usedPercent ?? null} detail={<><span data-no-translate>{formatBytes(sample?.memory.usedBytes ?? null)}</span> {translateText('used', currentLocale())} · <span data-no-translate>{formatBytes(sample?.memory.availableBytes ?? null)}</span> {translateText('available', currentLocale())}</>} tone="blue" />
      <MachineMetricTrack label={primaryVolume?.name ? <span data-no-translate>{primaryVolume.name}</span> : 'Storage'} value={primaryVolume?.usedPercent ?? null} detail={primaryVolume ? <><span data-no-translate>{formatBytes(primaryVolume.usedBytes)}</span> {translateText('of', currentLocale())} <span data-no-translate>{formatBytes(primaryVolume.totalBytes)}</span></> : translateText('Volume reading unavailable', currentLocale())} tone="amber" />
      </div><p className="data-note"><CircleHelp size={14} /> Linux memory used is total minus MemAvailable; reclaimable cache stays in available memory.</p>
      <div className="load-average-row"><span>System load average</span><strong>{sample?.loadAverage ? `${sample.loadAverage.one.toFixed(2)} · ${sample.loadAverage.five.toFixed(2)} · ${sample.loadAverage.fifteen.toFixed(2)}` : 'Unavailable'}</strong><small>1, 5 and 15 minutes; not a CPU percentage</small></div></Card></div>
    <div className="machine-page-grid lower">
      <Card>
        <SectionHeading title="Storage volumes" description={`Local file systems used by the application and server data. Readings are saved for up to ${storage?.historyRetentionDays ?? 30} days.`} />
        {storage?.volumes.length ? (
          <div className="storage-volume-list">
            {storage.volumes.map((volume) => (
              <div className="volume-row" key={volume.id}>
                <div className="volume-heading">
                  <span className="volume-icon"><Database size={17} /></span>
                  <div>
                    <strong data-no-translate>{volume.name}</strong>
                    <small>{volume.roles.map((role) => translateText(role === 'application-data' ? 'Application data' : role === 'server-data' ? 'Server data' : role === 'system' ? 'System' : role === 'home' ? 'Home' : 'Local', currentLocale())).join(' · ')} · {translateText('measured', currentLocale())} <span data-no-translate>{formatTimestamp(volume.collectedAt, timeZone)}</span></small>
                  </div>
                  <span className="volume-space"><span data-no-translate>{formatBytes(volume.usedBytes)}</span> <small>{translateText('of', currentLocale())} <span data-no-translate>{formatBytes(volume.totalBytes)}</span></small></span>
                </div>
                {volume.usedPercent !== null && <>
                  <div className="volume-track"><span style={{ width: `${Math.round(volume.usedPercent)}%` }} /></div>
                  <div className="volume-footer"><span><span data-no-translate>{formatPercent(volume.usedPercent)}</span> {translateText('used', currentLocale())}</span><span><span data-no-translate>{formatBytes(volume.availableBytes)}</span> {translateText('available', currentLocale())}</span></div>
                </>}
              </div>
            ))}
          </div>
        ) : <div className="local-server-empty">{translateText(storage ? 'No local volume readings are available.' : 'Local volume readings are unavailable.', currentLocale())}</div>}
        {primaryVolumeHistory && <div className="storage-history-panel">
          <div className="card-heading-row"><div><div className="card-kicker"><Activity size={15} /> Saved volume readings</div><h3>{primaryVolumeHistory.name} · last 24 hours</h3></div><Badge tone="neutral">SQLite history</Badge></div>
          {storageChartPoints.length > 1
            ? <LiveResourceChart points={storageChartPoints} metric="storagePercent" label="Space used" timeZone={timeZone} bucketSeconds={storageBucketSeconds} rangeLabel="24h" />
            : <div className="local-server-empty">Saved volume history will appear as measurements accumulate.</div>}
        </div>}
      </Card>
      <Card><SectionHeading title="Network interface" description="Rates use sampled counters from the default interface." /><div className="network-detail-grid"><div><span>Interface</span><strong data-no-translate>{sample?.network.interface ?? 'Unavailable'}</strong></div><div><span>Receive</span><strong data-no-translate>{formatRate(sample?.network.rxBytesPerSecond ?? null)}</strong></div><div><span>Transmit</span><strong data-no-translate>{formatRate(sample?.network.txBytesPerSecond ?? null)}</strong></div><div><span>Sampled</span><strong data-no-translate>{formatTimestamp(sample?.collectedAt ?? null, timeZone)}</strong></div></div></Card>
    </div>
    <div className="machine-page-grid lower"><Card><SectionHeading title="Host summary" /><div className="machine-host-details"><div><span>Hostname</span><strong data-no-translate={host?.hostname ? '' : undefined}>{host?.hostname ?? 'Unavailable'}</strong></div><div><span>Operating system</span><strong data-no-translate={host ? '' : undefined}>{host ? `${host.distro ?? host.platform} ${host.release ?? ''}` : 'Unavailable'}</strong></div><div><span>Architecture</span><strong data-no-translate={host?.architecture ? '' : undefined}>{host?.architecture ?? 'Unavailable'}</strong></div><div><span>CPU cores</span><strong data-no-translate={host?.coreCount !== null && host?.coreCount !== undefined ? '' : undefined}>{host?.coreCount ?? 'Unavailable'}</strong></div><div><span>Uptime</span><strong data-no-translate={host?.uptimeSeconds !== null && host?.uptimeSeconds !== undefined ? '' : undefined}>{host?.uptimeSeconds === null || host?.uptimeSeconds === undefined ? 'Unavailable' : `${Math.floor(host.uptimeSeconds / 3600)} h`}</strong></div></div></Card>
      <JavaInventoryCard /></div>
  </div>
}

function MachineOverviewNumber({ icon: Icon, label, value, detail }: { icon: typeof Cpu; label: string; value: string; detail: ReactNode }) {
  const localizedLabel = label === 'Server storage' ? translateText(label, currentLocale()) : label
  const displayValue = value === 'Unavailable' ? translateText(value, currentLocale()) : value
  return <div className="overview-number"><span className="overview-icon"><Icon size={17} /></span><div><span data-no-translate={label === 'Server storage' ? undefined : ''}>{localizedLabel}</span><strong><span data-no-translate={value === 'Unavailable' ? undefined : ''}>{displayValue}</span><small>{detail}</small></strong></div></div>
}

function MachineMetricTrack({ label, value, detail, tone }: { label: ReactNode; value: number | null; detail: ReactNode; tone: 'accent' | 'blue' | 'amber' }) {
  if (value === null) return <div className="metric-unavailable"><div className="metric-track-copy"><span>{label}</span><strong>Unavailable</strong></div><p>{detail}</p></div>
  return <MetricTrack label={label} value={Math.round(value)} detail={detail} tone={tone} />
}
