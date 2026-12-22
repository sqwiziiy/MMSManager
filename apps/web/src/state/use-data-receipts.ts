import { useEffect, useState } from 'react'
import { getDataOperations, type DataOperation } from '../api/remote-data-operations'
import { managedFilesBase } from '../api/servers'

export function useDataReceipts(nodeId: string, serverId: string, available: boolean) {
  const [operations, setOperations] = useState<DataOperation[]>([])
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!available) return
    const base = managedFilesBase({ nodeId, serverId })
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const values = await getDataOperations(base, controller.signal)
        if (!controller.signal.aborted) { setOperations(values); setFailed(false) }
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2500)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [nodeId, serverId, available])
  return {
    operations,
    stale: !available || failed,
    running: operations.some((op) => op.state === 'running'),
    revision: operations.filter((op) => op.state !== 'running').map((op) => op.id + ':' + op.state).sort().join(','),
  }
}
