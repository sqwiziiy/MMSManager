import { z } from '@mmsmanager/shared/file-link'
import { apiRequest } from './client'

const base = '/api/v1/admin/history/v2'
const measurement = z.number().nullable()
const total = z.number().nonnegative()
const metric = z.object({
  samples: total, coveredMinutes: total, cpuSamples: total.optional(), ramSamples: total.optional(), playerSamples: total.optional(), cpuAvg: measurement, cpuPeak: measurement, ramAvg: measurement, ramPeak: measurement,
  playersAvg: measurement, playersPeak: measurement, observedRunningMs: measurement, starts: total, stops: total, crashes: total,
  diskPeakBytes: measurement, rxBytes: measurement, txBytes: measurement,
})
const range = z.object({
  from: z.number(), to: z.number(), timeZone: z.string().max(80), detail: z.enum(['minute', 'hour', 'day']),
  points: z.array(metric.extend({ at: z.number(), end: z.number() })).max(4000),
  summary: metric, partialBoundaries: z.boolean(),
  outages: z.array(z.object({ from: z.number(), to: z.number(), reason: z.string() })).max(3000),
})
const counts = z.object({ minute: total, hour: total, day: total })
const settings = z.object({ minuteDays: total, hourDays: total, dayDays: total.nullable(), quotaMiB: total })
const storage = z.object({
  settings, rows: counts, historyBytes: total, databaseBytes: total, quotaReached: z.boolean(),
})
const preview = z.object({ before: z.string(), rows: counts, legacyRows: total, outageRows: total, token: z.string().max(512) })
const acknowledgement = { parse(value: unknown) { return value } }

export type HistoryRange = z.infer<typeof range>
export type HistoryStorage = z.infer<typeof storage>
export type HistorySettings = z.infer<typeof settings>
export type HistoryCleanupPreview = z.infer<typeof preview>

export function readHistoryRange(node: string, scope: string, from: string, to: string, timeZone: string, signal?: AbortSignal) {
  return apiRequest(base + '/range?' + new URLSearchParams({ node, scope, from, to, timeZone }), range, { signal })
}
export const readHistoryStorage = (signal?: AbortSignal) => apiRequest(base + '/storage', storage, { signal })
export const saveHistoryStorage = (draft: HistorySettings) => apiRequest(base + '/storage', storage, { method: 'PUT', body: JSON.stringify(draft) })
export const previewHistoryCleanup = (before: string) => apiRequest(base + '/cleanup/preview', preview, {
  method: 'POST', body: JSON.stringify({ before }),
})
export const cleanHistory = ({ before, token }: HistoryCleanupPreview) => apiRequest(base + '/cleanup', acknowledgement, {
  method: 'POST', body: JSON.stringify({ before, token, confirm: true }),
})
