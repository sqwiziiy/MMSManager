type NodeCadence = { online: boolean; sample: { intervalMs: number } | null }

/** Poll no faster than the fastest available producer. Offline nodes cannot
 * dictate the cadence; when no source has a current sample, retry gently. */
export function telemetryPollMs(nodes: NodeCadence[], fallback: number): number {
  const values = nodes.flatMap(({online,sample}) =>
    online && sample && Number.isSafeInteger(sample.intervalMs) && sample.intervalMs >= 1000 && sample.intervalMs <= 60_000
      ? [sample.intervalMs] : [])
  return values.length ? Math.min(...values) : Math.max(2500, Math.min(60_000, fallback))
}
