import type { RemoteState, RuntimeNode } from '../api/remote-servers'

type InventoryNode = { online: boolean; servers: { state: RemoteState }[] }
export type FleetFilter = 'All servers' | 'Running' | 'Other'
type Count = { value: number; complete: boolean }

/** A cached offline registration may already have changed; never count cached process state as live. */
export function fleetInventory(nodes: InventoryNode[], localStates: (string | null | undefined)[], options: {localKnown:boolean; inventoryKnown:boolean}) {
  const unknown = !options.localKnown || !options.inventoryKnown
  const total: Count = {value:localStates.length, complete:!unknown}
  const running: Count = {value:0, complete:!unknown}
  const other: Count = {value:0, complete:!unknown}
  const addState = (state: string | null | undefined) => {
    if (!state || state === 'unavailable') {running.complete = false; other.complete = false}
    else if (state === 'running') running.value++
    else other.value++
  }
  localStates.forEach(addState)
  for (const node of nodes) {
    total.value += node.servers.length
    if (!node.online || !options.inventoryKnown) {
      total.complete = running.complete = other.complete = false
    } else for (const server of node.servers) addState(server.state)
  }
  return {total,running,other}
}
export const inventoryCountText = ({value,complete}:Count):string => complete ? String(value) : value ? String(value) + '+' : '—'

export const registrationCountText = ({ value, complete }: Count): string =>
  complete ? String(value) : value ? '≈' + String(value) : '—'

export function visibleNodeServers(nodes:RuntimeNode[], failed:boolean, query:string, filter:FleetFilter) {
  return nodes.flatMap(node => node.servers.map(server => ({ node, server }))).filter(({ node, server }) => {
    const running = !failed && node.online && server.state === 'running'
    return (filter === 'All servers' || (filter === 'Running' ? running : !failed && node.online && server.state !== 'unavailable' && !running))
      && (node.name + ' ' + server.name + ' ' + server.software + ' ' + (server.version ?? '')).toLowerCase().includes(query.toLowerCase())
  })
}
