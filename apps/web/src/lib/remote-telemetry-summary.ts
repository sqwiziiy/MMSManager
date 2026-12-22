export type FleetCount = { count: number | null; complete: boolean }

/** Combine known observations, never treating a missing measurement as zero. */
export function combineFleetCounts(observations: FleetCount[]): FleetCount {
  const values = observations.flatMap(({ count }) => count === null ? [] : [count])
  return {
    count: values.length ? values.reduce((total, count) => total + count, 0) : observations.length === 0 ? 0 : null,
    complete: observations.every(({ count, complete }) => complete && count !== null),
  }
}

export function remoteCount(
  online: boolean,
  inventoryIds: string[],
  measured: { id: string; state: string; playersOnline: number | null }[] | null,
  type: 'players' | 'running',
): FleetCount {
  if (!online || measured === null) return { count: null, complete: false }
  const byId = new Map(measured.map((server) => [server.id, server]))
  return combineFleetCounts(inventoryIds.map((id) => {
    const server = byId.get(id)
    if (!server) return { count: null, complete: false }
    if (server.state === 'stopped' || server.state === 'crashed') return { count: 0, complete: true }
    if (server.state !== 'running') return { count: null, complete: false }
    const count = type === 'running' ? 1 : server.playersOnline
    return { count, complete: count !== null }
  }))
}
