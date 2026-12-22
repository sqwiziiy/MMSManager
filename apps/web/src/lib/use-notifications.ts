import { useCallback, useEffect, useRef, useState } from 'react'
import type { NotificationsResponse } from '@mmsmanager/shared'
import { getNotifications, markAllNotificationsRead, markNotificationRead } from '../api/notifications'
import { ApiRequestError } from '../api/client'

// The navigation count and history share one server response. Serialize
// refresh/read operations so a slow GET cannot restore an obsolete count.
export function useNotifications(userId: string) {
  const [data, setData] = useState<NotificationsResponse | null>(null)
  const [busy, setBusy] = useState<string | null>('refresh')
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const working = useRef(false)
  const request = useCallback(async (action: string, signal?: AbortSignal) => {
    if (working.current) return
    const version = generation.current
    working.current = true
    setBusy(action)
    setError(null)
    try {
      const result = await (action === 'refresh' ? getNotifications(signal) : action === 'all' ? markAllNotificationsRead() : markNotificationRead(action))
      if (version === generation.current) setData(result)
    } catch (issue) {
      if (version === generation.current && !signal?.aborted) {
        setError(issue instanceof ApiRequestError ? issue.message : 'Notifications could not be loaded from the local API.')
      }
    } finally {
      if (version === generation.current) { working.current = false; setBusy(null) }
    }
  }, [])

  useEffect(() => {
    const version = generation.current
    const controller = new AbortController()
    setData(null)
    void request('refresh', controller.signal)
    return () => { generation.current = version + 1; working.current = false; controller.abort() }
  }, [request, userId])
  return { data, busy, error, request }
}
