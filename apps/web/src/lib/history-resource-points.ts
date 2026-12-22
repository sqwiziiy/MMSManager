import type { HistoryRange } from '../api/history-v2'

export function historyResourcePoints(result: HistoryRange | null) {
  return (result?.points ?? []).filter(point => point.samples > 0).map(point => ({
    observedAt: new Date(point.at).toISOString(), sampleCount: point.samples, cpuPercent: point.cpuAvg,
    memoryUsedBytes: point.ramAvg, memoryTotalBytes: null, memoryPercent: null,
    storageUsedBytes: point.diskPeakBytes, storageTotalBytes: null, storagePercent: null,
    rxBytesPerSecond: null, txBytesPerSecond: null,
  }))
}
