import { useEffect, useState } from 'react'
import type { OperationId, ServerPlayerAction } from '@mmsmanager/shared'
import { readSelfDelegation, type DelegationSelf } from '../api/delegation'
import { ApiRequestError } from '../api/client'

type Snapshot = { key: string; state: 'ready' | 'legacy' | 'denied'; result?: DelegationSelf }
export function useDelegatedAccess(server: string, node: string | undefined, isAdmin: boolean, enabled = true) {
  const key = (node ?? 'local') + '/' + server
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  useEffect(() => {
    if (isAdmin || !enabled) return
    const controller = new AbortController()
    let epoch = 0
    let learnedModernPolicy = false
    const refresh = async () => {
      const current = ++epoch
      try {
        const result = await readSelfDelegation(server, node, controller.signal)
        if (!controller.signal.aborted && epoch === current) {
          learnedModernPolicy = true
          setSnapshot({ key, state: 'ready', result })
        }
      } catch (issue) {
        if (controller.signal.aborted || epoch !== current) return
        setSnapshot({
          key, state: issue instanceof ApiRequestError && issue.status === 404 && !learnedModernPolicy ? 'legacy' : 'denied',
        })
      }
    }
    void refresh()
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 5000)
    window.addEventListener('focus', refresh)
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [enabled, isAdmin, key, node, server])
  const active = snapshot?.key === key ? snapshot : null
  return {
    active: active?.state === 'ready',
    accountAllowed: active?.state !== 'denied',
    allows(id: OperationId, legacy = false): boolean {
      return isAdmin || (active?.state === 'ready'
        ? Boolean(active.result?.supported.includes(id) && active.result.permissions.includes(id))
        : active?.state === 'legacy' ? legacy : false)
    },
  }
}

export const playerOperations: Record<ServerPlayerAction, OperationId> = {
  kick: 'players.kick', ban: 'players.ban', pardon: 'players.unban',
  op: 'players.op', deop: 'players.deop',
  'whitelist-list': 'players.whitelist', 'whitelist-add': 'players.whitelist', 'whitelist-remove': 'players.whitelist',
}
