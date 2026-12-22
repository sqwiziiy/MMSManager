// Linux exposes utime/stime and aggregate CPU time in the same clock ticks.
// guest and guest_nice are already included in user/nice; do not count them twice.
export function parseCpuCounters(stat: string, hostStat: string) {
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const host = hostStat.split('\n', 1)[0]?.trim().split(/\s+/)
  if (host?.[0] !== 'cpu' || host.length < 5) return null
  const marker = fields[19]
  const counters = [fields[11], fields[12], ...host.slice(1, 9)]
  if (!marker || !/^\d+$/.test(marker) || !counters.every(n => n !== undefined && /^\d+$/.test(n) && Number.isSafeInteger(Number(n)))) return null
  const processTicks = Number(fields[11]) + Number(fields[12])
  const systemTicks = host.slice(1, 9).reduce((sum, n) => sum + Number(n), 0)
  return Number.isSafeInteger(processTicks) && Number.isSafeInteger(systemTicks) ? { marker, processTicks, systemTicks } : null
}

type Counters = NonNullable<ReturnType<typeof parseCpuCounters>>
type Reading = { cpuPercent: number | null; cpuSampleState: 'warming' | 'ready' | 'unavailable' }
type Slot = { pid: number; marker: string; at: number; counters: Counters | null; reading: Reading; pending?: Promise<Reading> }
const unavailable: Reading = { cpuPercent: null, cpuSampleState: 'unavailable' }

export class ProcessCpuSampler {
  private slots = new Map<string, Slot>()
  constructor(private read: (pid: number) => Promise<Counters | null>, private clock = () => performance.now()) {}

  clear(id: string) { this.slots.delete(id) }

  sample(id: string, pid: number, marker: string): Promise<Reading> {
    let slot = this.slots.get(id)
    if (!slot || slot.pid !== pid || slot.marker !== marker) {
      slot = { pid, marker, at: -Infinity, counters: null, reading: unavailable }
      this.slots.set(id, slot)
    }
    const current = slot
    if (current.pending) return current.pending
    if (this.clock() - current.at < 1000) return Promise.resolve(current.reading)
    current.at = this.clock()
    current.pending = this.read(pid).then(sample => {
      if (!sample || sample.marker !== marker) {
        current.counters = null
        return unavailable
      }
      const previous = current.counters
      current.counters = sample
      if (!previous || sample.systemTicks < previous.systemTicks || sample.processTicks < previous.processTicks) {
        return { cpuPercent: null, cpuSampleState: 'warming' } as const
      }
      if (sample.systemTicks === previous.systemTicks) {
        current.counters = previous
        return current.reading
      }
      const percent = 100 * (sample.processTicks - previous.processTicks) / (sample.systemTicks - previous.systemTicks)
      return { cpuPercent: Math.min(100, percent), cpuSampleState: 'ready' } as const
    }).catch(() => { current.counters = null; return unavailable }).then(reading => {
      current.reading = reading
      current.pending = undefined
      return reading
    })
    return current.pending
  }
}
