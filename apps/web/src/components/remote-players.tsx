import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, Shield } from 'lucide-react'
import type { ServerPlayerAction } from '@mmsmanager/shared'
import { readRemotePlayerLists, readRemotePlayers, type RemotePlayerLists } from '../api/remote-players'
import { getRemoteCommand, requestRemoteCommand } from '../api/remote-servers'
import { currentLocale, translateText } from '../i18n/catalog'
import { pendingRemote } from '../lib/use-remote-servers'
import { PlayerWorkspace } from './player-workspace'
import { Button, Card, SectionHeading } from './ui'

type Props = { nodeId: string; serverId: string; generation: string | null; available: boolean; running: boolean;canModerate?:boolean;administrator?:boolean;allowedActions?:ServerPlayerAction[] }
const t = (value: string) => translateText(value, currentLocale())
const wait = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

export function RemotePlayers(props: Props) {
  // A new connection or process generation never reuses names from the previous process.
  const key = [props.nodeId, props.serverId, props.generation, props.available, props.running, props.canModerate, props.administrator, props.allowedActions?.join(',')].join(':')
  return <RemotePlayerSession key={key} {...props} />
}

function RemotePlayerSession({ nodeId, serverId, generation, available, running,canModerate=true,administrator=true,allowedActions }: Props) {
  const view = available && running && generation !== null
  const [lists, setLists] = useState<RemotePlayerLists | null>(null)
  const [loadingLists, setLoadingLists] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const binding = useRef<AbortController | null>(null)
  const refreshLists = useCallback(async (signal?: AbortSignal) => {
    if (!available) return
    const deadline = AbortSignal.timeout(6500)
    setLoadingLists(true)
    try {
      const current = await readRemotePlayerLists(nodeId, serverId, signal ? AbortSignal.any([signal, deadline]) : deadline)
      if (!signal?.aborted) { setLists(current); setListError(null) }
    } catch (issue) {
      if (!signal?.aborted) {
        setLists(null)
        setListError(issue instanceof Error ? issue.message : t('Player lists are unavailable.'))
      }
    } finally { if (!signal?.aborted) setLoadingLists(false) }
  }, [nodeId, serverId, available])

  useEffect(() => {
    const controller = new AbortController()
    binding.current = controller
    void refreshLists(controller.signal)
    return () => { controller.abort(); if (binding.current === controller) binding.current = null }
  }, [refreshLists])

  const read = useCallback((signal?: AbortSignal) => {
    const deadline = AbortSignal.timeout(6500)
    return readRemotePlayers(nodeId, serverId, signal ? AbortSignal.any([signal, deadline]) : deadline)
  }, [nodeId, serverId])

  const submit = useCallback(async (action: ServerPlayerAction, username: string | null) => {
    if (!view || !generation || !canModerate || (allowedActions ? !allowedActions.includes(action) : !administrator && ['op','deop'].includes(action))) throw new Error(t('The current server process is not available.'))
    const signal = binding.current?.signal
    const deadline = performance.now() + 16_000
    let receipt = await requestRemoteCommand(nodeId, {
      type: 'player', serverId, generation, action, confirmed: true, ...(username ? { username } : {}),
    })
    const id = receipt.id
    while (pendingRemote(receipt) && performance.now() < deadline && !signal?.aborted) {
      await wait(450)
      if (signal?.aborted) break
      try {
        const timeout = AbortSignal.timeout(3500)
        receipt = await getRemoteCommand(nodeId, id, signal ? AbortSignal.any([signal, timeout]) : timeout)
        if (receipt.id !== id || (receipt.serverId !== null && receipt.serverId !== serverId))
          throw new Error(t('The response did not match this server.'))
      } catch {
        // Only look up the receipt ID again. Never replay a mutation on ambiguous delivery.
        break
      }
    }
    if (signal?.aborted || receipt.id !== id || (receipt.serverId !== null && receipt.serverId !== serverId) ||
        pendingRemote(receipt) || ['unknown', 'expired'].includes(receipt.status))
      throw new Error(t('Player command outcome unknown. Check Console and the current lists before sending another command.'))
    if (receipt.status === 'unverified' && receipt.error === 'GAME_RESULT_UNVERIFIED') {
      void refreshLists(signal)
      return { state: 'unverified' as const, confirmedAt: null }
    }
    if (receipt.status !== 'succeeded') throw new Error(t('The player command was not confirmed. Check Console before trying again.'))
    void refreshLists(signal)
    return receipt.error === null
      ? { state: 'confirmed' as const, confirmedAt: null }
      : { state: 'unverified' as const, confirmedAt: null }
  }, [generation, nodeId, refreshLists, serverId, view,canModerate,administrator,allowedActions])

  const names = [
    { label: 'Operators', entries: lists?.ops ?? null },
    { label: 'Banned players', entries: lists?.bans ?? null },
    { label: 'Whitelisted players', entries: lists?.whitelist ?? null },
  ]
  return <div className="page-stack">
    <PlayerWorkspace canView={view} canAct={view&&canModerate} allowedActions={allowedActions ?? (administrator?undefined:['kick','ban','pardon','whitelist-add','whitelist-remove','whitelist-list'])} load={read} submit={submit}
      description={t('Player readings and moderation from the current node process.')}
      noReading={t('An online node and a confirmed Minecraft process are required for live players.')}
      note={t('Minecraft usernames are not proof of account identity. Check the node response before retrying an action.')}
      facts={players => <>
        <div><span>{t('Online count')}</span><strong>{players?.state === 'authoritative' ? players.names.length : '—'}</strong></div>
        <div><span>{t('Count source')}</span><strong>{players?.state === 'authoritative' ? t('Owned process') : '—'}</strong></div>
        <div><span>{t('Online mode')}</span><strong>{lists?.onlineMode == null ? '—' : t(lists.onlineMode ? 'Enabled' : 'Disabled')}</strong></div>
      </>} />
    <Card className="local-properties-card">
      <SectionHeading title={t('Player access lists')} description={t('Verified names from the managed instance, not Minecraft account UUIDs.')}
        action={<Button icon={RefreshCw} disabled={!available || loadingLists} onClick={() => void refreshLists(binding.current?.signal)}>{t('Refresh')}</Button>} />
      {listError && <p className="local-inline-error" role="status">{t(listError)}</p>}
      <div className="local-detail-facts">
        {names.map(({ label, entries }) => <div key={label}>
          <span><Shield size={13} aria-hidden="true" /> {t(label)}</span>
          {entries === null ? <strong>{t(loadingLists ? 'Loading' : 'Unavailable')}</strong>
            : entries.length ? <span className="local-player-names">{[...new Set(entries)].map(name => <strong key={name} data-no-translate>{name}</strong>)}</span>
            : <strong>{t('No entries')}</strong>}
        </div>)}
      </div>
    </Card>
  </div>
}
