import { currentLocale } from '../i18n/catalog'
import { formatBytes } from './format'

export function telemetryBytes(value: number | null) { return value === null ? '—' : formatBytes(value) }
export function telemetryPercent(value: number | null) { return value === null ? '—' : new Intl.NumberFormat(currentLocale(), { style: 'percent', maximumFractionDigits: 1 }).format(value / 100) }
export function telemetryDuration(seconds: number | null) {
  if (seconds === null) return '—'
  const whole = Math.floor(seconds)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${Math.floor(whole / 3600)}:${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}`
}

export function telemetryHistoryLink(nodeId: string, serverId?: string) {
  const query = new URLSearchParams({ source: `node:${nodeId}${serverId ? `:${serverId}` : ''}` })
  return `/machine/history?${query}`
}
