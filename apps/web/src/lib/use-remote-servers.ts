import { useCallback, useContext, useEffect, useState } from 'react'
import { RuntimeNodesContext } from '../state/runtime-nodes-context'
import { observationDeadline } from './observation-deadline'
import { ApiRequestError } from '../api/client'
import { useUiPreferences } from '../i18n/locale-context'
import { getRemoteCommand, getRuntimeNodes, type RemoteCommand, type RuntimeNode } from '../api/remote-servers'

export function useRuntimeNodePolling(active = true) {
  const [nodes, setNodes] = useState<RuntimeNode[]>([])
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const value = await getRuntimeNodes(observationDeadline(controller.signal))
        if (!controller.signal.aborted) { setNodes(value); setFailed(false) }
      } catch (issue) {
        if (!controller.signal.aborted) {
          if (issue instanceof ApiRequestError && (issue.status === 401 || issue.status === 403)) setNodes([])
          setFailed(true)
        }
      } finally {
        if (!controller.signal.aborted) { setLoading(false); timer = setTimeout(() => void poll(), 2500) }
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [active, revision])
  const refresh = useCallback(() => setRevision(n => n + 1), [])
  return { nodes: active ? nodes : [], failed: active && failed, loading: active && loading, refresh }
}

export function useRuntimeNodes(active = true) {
  const shared = useContext(RuntimeNodesContext)
  const standalone = useRuntimeNodePolling(active && shared === null)
  if (!active || shared === null) return standalone
  return shared
}

export const pendingRemote = (job: RemoteCommand | null) => job?.status === 'queued' || job?.status === 'received' || job?.status === 'unconfirmed'

export function useRemoteReceipt(nodeId: string, receipt: RemoteCommand | null, onUpdate: (value: RemoteCommand) => void) {
  const id = receipt?.id
  const pending = pendingRemote(receipt)
  const unconfirmed = receipt?.status === 'unconfirmed'
  const uncertain = receipt?.status === 'unknown'
  const [lost, setLost] = useState(false)
  useEffect(() => {
    if (!id || !nodeId || (!pending && !uncertain)) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const started = Date.now()
    const poll = async () => {
      try {
        const value = await getRemoteCommand(nodeId, id, observationDeadline(controller.signal))
        if (controller.signal.aborted) return
        setLost(false)
        onUpdate(value)
        if (!pendingRemote(value) && value.status !== 'unknown') return
      } catch (error) {
        if (!controller.signal.aborted) {
          setLost(true)
          if (unconfirmed && error instanceof ApiRequestError && error.status === 404 && Date.now() - started > 20_000) {
            onUpdate({ id, status: 'unknown', error: null, serverId: null })
            return
          }
        }
      }
      if (!controller.signal.aborted && (!uncertain || Date.now() - started < 120_000)) timer = setTimeout(() => void poll(), uncertain ? 4500 : 1200)
    }
    timer = setTimeout(() => void poll(), 500)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, nodeId, onUpdate, pending, unconfirmed, uncertain])
  return lost && pending
}

export function useRemoteText() {
  const { language } = useUiPreferences()
  return useCallback((en: string, ru: string) => language === 'ru' ? ru : en,[language])
}
