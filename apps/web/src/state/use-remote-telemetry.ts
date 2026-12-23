import { telemetryPollMs } from '../lib/telemetry-poll'
import { observationDeadline } from '../lib/observation-deadline'
import { ApiRequestError } from '../api/client'
import { useEffect, useState } from 'react'
import { getTelemetry, type TelemetryNode } from '../api/remote-telemetry'
import { useMachineMonitor } from './use-machine-monitor'

export function useRemoteTelemetry(active: boolean, nodeId?: string) {
  const { current } = useMachineMonitor()
  const intervalMs = current?.intervalMs ?? 1000
  const [nodes, setNodes] = useState<{ scope: string | undefined; values: TelemetryNode[] } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let nextPollMs = intervalMs
    const poll = async () => {
      try {
        if (document.visibilityState === 'visible') {
          const value = await getTelemetry(observationDeadline(controller.signal), nodeId)
          if (controller.signal.aborted) return
          nextPollMs = telemetryPollMs(value, intervalMs)
          setNodes({ scope: nodeId, values: value })
          setFailed(false)
        }
      } catch (issue) {
        if (!controller.signal.aborted) {
          if (issue instanceof ApiRequestError && (issue.status === 401 || issue.status === 403)) setNodes(null)
          setFailed(true)
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), nextPollMs)
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [active, intervalMs, nodeId])
  return { nodes: active && nodes && nodes.scope === nodeId ? nodes.values : null, failed: active && failed }
}
