import { useEffect, useState } from 'react'
import { Activity } from 'lucide-react'
import { readHistoryRange, type HistoryRange } from '../api/history-v2'
import { useMachineMonitor } from '../state/use-machine-monitor'
import { useUiPreferences } from '../i18n/locale-context'
import { LiveResourceChart } from './live-chart'
import { Button } from './ui'
import { historyResourcePoints } from '../lib/history-resource-points'

export function WorkspaceHistoryChart({ node, serverId }: { node: string; serverId: string }) {
  const { language } = useUiPreferences()
  const { current } = useMachineMonitor()
  const timeZone = current?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(part => [part.type, part.value]))
  const day = [parts['year'], parts['month'], parts['day']].join('-')
  const [state, setState] = useState<HistoryRange | 'error' | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setState(null)
    void readHistoryRange(node, serverId, day, day, timeZone, controller.signal).then(result => {
      if (!controller.signal.aborted) setState(result)
    }).catch(() => { if (!controller.signal.aborted) setState('error') })
    return () => controller.abort()
  }, [node, serverId, day, timeZone, attempt])
  if (!state) return <p role="status">{language === 'ru' ? 'Загрузка сохранённых замеров…' : 'Reading stored observations…'}</p>
  if (state === 'error') return <div className="history-range-error" role="status">{language === 'ru' ? 'Статистика недоступна.' : 'History unavailable.'} <Button icon={Activity} onClick={() => setAttempt(n => n + 1)}>{language === 'ru' ? 'Повторить' : 'Retry'}</Button></div>
  return <LiveResourceChart points={historyResourcePoints(state)} metric="cpuPercent" label="CPU utilization" timeZone={timeZone}
    bucketSeconds={state.detail === 'minute' ? 60 : state.detail === 'hour' ? 3600 : 86400} rangeLabel={day} />
}
