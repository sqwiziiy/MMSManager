import { describe, expect, it, vi } from 'vitest'
import { parseCpuCounters, ProcessCpuSampler } from './process-cpu.js'

describe('process CPU as share of host capacity', () => {
  it('uses utime/stime and non-guest host ticks, even when the process name contains parentheses', () => {
    const fields = Array<string>(20).fill('0')
    fields[11] = '12'; fields[12] = '7'; fields[19] = '312'
    const stat = `20 (foo ) name) ${fields.join(' ')}`
    expect(parseCpuCounters(stat, 'cpu 35 5 10 100 0 0 0 0 30 3\ncpu0 12 0 0 0')).toEqual({ marker: '312', systemTicks: 150, processTicks: 19 })
    expect(parseCpuCounters(stat, 'cpu invalid 1 2 3')).toBeNull()
  })
  it('coalesces reads, preserves a valid 0%, and warms a new process or reset counters', async () => {
    let now = 0
    let sample = { marker: '11', processTicks: 30, systemTicks: 100 }
    const read = vi.fn(async () => sample)
    const sampler = new ProcessCpuSampler(read, () => now)
    const a = sampler.sample('server', 123, '11'), b = sampler.sample('server', 123, '11')
    expect(a).toBe(b)
    expect((await a).cpuSampleState).toBe('warming')
    now = 995
    expect((await sampler.sample('server', 123, '11')).cpuPercent).toBeNull()
    now = 1000; sample = { ...sample, processTicks: 40, systemTicks: 140 }
    expect(await sampler.sample('server', 123, '11')).toEqual({ cpuPercent: 25, cpuSampleState: 'ready' })
    now = 2000; sample = { ...sample, systemTicks: 175 }
    expect((await sampler.sample('server', 123, '11')).cpuPercent).toBe(0)
    now = 3000; sample = { ...sample, processTicks: 1, systemTicks: 3 }
    expect((await sampler.sample('server', 123, '11')).cpuSampleState).toBe('warming')
    expect((await sampler.sample('server', 123, 'different')).cpuSampleState).toBe('unavailable')
    expect(read).toHaveBeenCalledTimes(5)
  })
  it('does not use a late reading for a replacement process or fabricate data after a read error', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let now = 1
    const sampler = new ProcessCpuSampler(async pid => {
      if (pid === 1) await gate
      if (now === 2002) throw Error('unreadable')
      return { marker: String(pid), processTicks: now, systemTicks: now * 2 }
    }, () => now)
    const stale = sampler.sample('s', 1, '1')
    expect((await sampler.sample('s', 2, '2')).cpuSampleState).toBe('warming')
    release(); await stale
    now = 1002
    expect((await sampler.sample('s', 2, '2')).cpuPercent).toBe(50)
    now = 2002
    expect(await sampler.sample('s', 2, '2')).toEqual({ cpuPercent: null, cpuSampleState: 'unavailable' })
  })
})
