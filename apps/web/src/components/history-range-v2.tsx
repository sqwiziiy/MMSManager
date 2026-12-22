import { historyResourcePoints } from '../lib/history-resource-points'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { CalendarRange, Clock3, RefreshCw } from 'lucide-react'
import { readHistoryRange, type HistoryRange } from '../api/history-v2'
import { apiErrorMessage } from '../api/client'
import { useUiPreferences } from '../i18n/locale-context'
import { formatBytes } from '../lib/format'
import { telemetryDuration } from '../lib/remote-telemetry-format'
import { LiveResourceChart } from './live-chart'
import { Badge, Button, Card, Field, PageHeading, SectionHeading } from './ui'
import './history-v2.css'

const dayMs = 86_400_000
type Preset = 'day' | 'week' | 'month' | 'year' | 'custom'
const days: Record<Exclude<Preset, 'custom'>, number> = { day: 1, week: 7, month: 30, year: 365 }

function dateKey(timeZone: string) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).map((part) => [part.type, part.value]))
  return `${values['year']}-${values['month']}-${values['day']}`
}
function offsetDate(date: string, offset: number) {
  return new Date(Date.parse(date + 'T00:00:00Z') + offset * dayMs).toISOString().slice(0, 10)
}

export function HistoryRangeV2({ node, scope, timeZone, initialDate, source, onCalendar }: {
  node: string; scope: string; timeZone: string; initialDate?: string; source: ReactNode; onCalendar: () => void
}) {
  const { language } = useUiPreferences()
  const t = (en: string, ru: string) => language === 'ru' ? ru : en
  const [preset, setPreset] = useState<Preset>(initialDate ? 'day' : 'week')
  const [window, setWindow] = useState(() => {
    const to = initialDate ?? dateKey(timeZone)
    return { from: initialDate ?? offsetDate(to, -6), to }
  })
  const [applied, setApplied] = useState(window)
  const [state, setState] = useState<{ value: HistoryRange | null; error: string | null }>({ value: null, error: null })
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setState({ value: null, error: null })
    void readHistoryRange(node, scope, applied.from, applied.to, timeZone, controller.signal).then(value => {
      if (!controller.signal.aborted) setState({ value, error: null })
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({ value: null, error: apiErrorMessage(error, 'History could not be loaded.') })
    })
    return () => controller.abort()
  }, [node, scope, applied, timeZone, revision])
  function choose(value: Preset) {
    setPreset(value)
    if (value === 'custom') return
    const to = value === 'day' && initialDate ? initialDate : dateKey(timeZone)
    const next = { from: offsetDate(to, 1 - days[value]), to }
    setWindow(next); setApplied(next)
  }
  const result = state.value
  const points = useMemo(() => historyResourcePoints(result), [result])
  const fmt = new Intl.NumberFormat(language, { maximumFractionDigits: 2 })
  const n = (value: number | null, tail = '') => value === null ? '—' : fmt.format(value) + tail
  const pct = (value: number | null) => n(value, '%')
  const bytes = (value: number | null) => value === null ? '—' : formatBytes(value)
  const timestamp = (value: number) => new Date(value).toLocaleString(language, { timeZone, dateStyle: 'medium', timeStyle: 'short' })
  const labels = result?.detail === 'minute' ? t('Minute', 'Минута') : result?.detail === 'hour' ? t('Hour', 'Час') : t('Day', 'День')
  const span = (Date.parse(window.to) - Date.parse(window.from)) / dayMs + 1
  const disabled = !Number.isInteger(span) || span < 1 || span > 3660
  return <div className="page-stack">
    <PageHeading title={t('Historical statistics', 'Историческая статистика')} description={t('Observed data only. Gaps do not mean the server stopped.', 'Только фактические замеры. Пробелы не означают остановку сервера.')}
      actions={<><Button icon={CalendarRange} onClick={onCalendar}>{t('Open calendar', 'Открыть календарь')}</Button>
        <Link className="button button-secondary" to="/settings?section=history-storage">{t('History storage', 'Хранение истории')}</Link></>} />
    {source}
    <Card className="history-v2-card" data-no-translate>
      <SectionHeading title={t('Observation period', 'Период наблюдений')} />
      <form className="history-v2-controls" onSubmit={(event) => {
        event.preventDefault()
        if (!disabled) { setApplied({ ...window }); setRevision(n => n + 1) }
      }}>
        <Field label={t('Period', 'Период')}><select value={preset} onChange={event => choose(event.target.value as Preset)}>
          <option value="day">{t('One day', 'День')}</option><option value="week">{t('Week', 'Неделя')}</option>
          <option value="month">{t('Month (30 days)', 'Месяц (30 дней)')}</option><option value="year">{t('Year (365 days)', 'Год (365 дней)')}</option>
          <option value="custom">{t('Custom range', 'Произвольный период')}</option>
        </select></Field>
        <Field label={t('From', 'С')}><input type="date" value={window.from} onChange={event => { setPreset('custom'); setWindow({ ...window, from: event.target.value }) }} /></Field>
        <Field label={t('Through', 'По')}><input type="date" value={window.to} onChange={event => { setPreset('custom'); setWindow({ ...window, to: event.target.value }) }} /></Field>
        <Button type="submit" icon={RefreshCw} disabled={disabled}>{t('Show period', 'Показать период')}</Button>
      </form>
      {disabled && <p role="status">{t('Choose a valid period of up to 3660 days.', 'Выберите корректный период до 3660 дней.')}</p>}
      <p><Clock3 size={14} /> {timeZone}{result && <> · <Badge>{labels}</Badge></>}</p>
    </Card>
    {state.error && <Card><p role="alert">{state.error}</p><Button icon={RefreshCw} onClick={() => setRevision(n => n + 1)}>{t('Retry', 'Повторить')}</Button></Card>}
    {!result && !state.error && <Card><p role="status">{t('Reading stored history…', 'Загрузка сохранённой истории…')}</p></Card>}
    {result && <Card className="history-v2-card">
      <SectionHeading title={t('Observed activity', 'Наблюдаемая активность')} />
      <LiveResourceChart points={points} metric="cpuPercent" label="CPU utilization" timeZone={timeZone}
        bucketSeconds={result.detail === 'minute' ? 60 : result.detail === 'hour' ? 3600 : 86400}
        coveragePercent={Math.min(100, result.summary.coveredMinutes * 6_000_000 / Math.max(1, result.to - result.from))}
        rangeLabel={t('Recorded period', 'Выбранный период')} sampleLabel={t('Latest aggregate', 'Последний агрегат')} />
      <dl className="history-v2-grid" data-no-translate>
        {[
          [t('CPU average / peak', 'ЦП среднее / пик'), `${pct(result.summary.cpuAvg)} / ${pct(result.summary.cpuPeak)}`],
          [t('RAM average / peak', 'ОЗУ среднее / пик'), `${bytes(result.summary.ramAvg)} / ${bytes(result.summary.ramPeak)}`],
          [t('Players average / peak', 'Игроки среднее / пик'), `${n(result.summary.playersAvg)} / ${n(result.summary.playersPeak)}`],
          [t('Samples / covered minutes', 'Замеры / минуты охвата'), `${n(result.summary.samples)} / ${n(result.summary.coveredMinutes)}`],
          [t('CPU / RAM / player samples', 'Замеры ЦП / ОЗУ / игроков'), [result.summary.cpuSamples, result.summary.ramSamples, result.summary.playerSamples].map(value => value === undefined ? '—' : n(value)).join(' / ')],
          [t('Observed running time', 'Наблюдаемое время работы'), result.summary.observedRunningMs === null ? '—' : telemetryDuration(result.summary.observedRunningMs / 1000)],
          [t('Starts / stops / crashes', 'Запуски / остановки / сбои'), `${n(result.summary.starts)} / ${n(result.summary.stops)} / ${n(result.summary.crashes)}`],
          [t('Disk peak', 'Пик на диске'), bytes(result.summary.diskPeakBytes)],
          [t('Network RX / TX', 'Сеть RX / TX'), `${bytes(result.summary.rxBytes)} / ${bytes(result.summary.txBytes)}`],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      {result.partialBoundaries && <p role="status">{t('Some range boundaries are coarser than the selected span. The report does not count unobservable partial buckets.', 'В части периода доступны только укрупнённые записи. Ненаблюдаемые части интервалов не учитываются.')}</p>}
      {!!result.outages.length && <details data-no-translate><summary>{t('Observed gaps and outages', 'Зафиксированные разрывы наблюдений')} ({result.outages.length})</summary>
        <ul>{result.outages.slice(0, 30).map((outage, i) => <li key={i}>{timestamp(outage.from)} → {timestamp(outage.to)}</li>)}</ul>
      </details>}
      {!!result.points.length && <details data-no-translate><summary>{t('Recent intervals', 'Последние интервалы')}</summary>
        <ul>{result.points.slice(-24).reverse().map(point => <li key={point.at}>{timestamp(point.at)} · {t('CPU peak', 'Пик ЦП')} {pct(point.cpuPeak)} · {t('Players peak', 'Пик игроков')} {n(point.playersPeak)}</li>)}</ul>
      </details>}
    </Card>}
  </div>
}
