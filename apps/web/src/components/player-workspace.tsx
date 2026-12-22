import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { RefreshCw, Shield, Users } from 'lucide-react'
import type { ServerPlayerAction, ServerPlayerList } from '@mmsmanager/shared'
import { currentLocale, translateText } from '../i18n/catalog'
import { Button, Card, SectionHeading } from './ui'

const playerActionLabels: Record<ServerPlayerAction, string> = {
  kick: 'Kick player', ban: 'Ban player', pardon: 'Pardon ban', op: 'Grant operator', deop: 'Remove operator',
  'whitelist-add': 'Add to whitelist', 'whitelist-remove': 'Remove from whitelist', 'whitelist-list': 'List whitelist',
}
const playerActions: ServerPlayerAction[] = ['kick', 'ban', 'pardon', 'op', 'deop', 'whitelist-add', 'whitelist-remove', 'whitelist-list']

type PlayerReceipt = { state: 'confirmed' | 'unverified'; confirmedAt: string | null }
export function PlayerWorkspace({ canView, canAct, load, submit, facts, description, noReading, note, error,allowedActions=playerActions }: {
  canView: boolean; canAct: boolean; load: (signal?: AbortSignal) => Promise<ServerPlayerList>
  submit: (action: ServerPlayerAction, username: string | null) => Promise<PlayerReceipt>
  facts: (players: ServerPlayerList | null) => ReactNode
  description: string; allowedActions?:ServerPlayerAction[]; noReading?: string; note?: string; error?: string | null
}) {
  const [players, setPlayers] = useState<ServerPlayerList | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [chosen, setAction] = useState<ServerPlayerAction>('kick')
  const action = allowedActions.includes(chosen) ? chosen : allowedActions[0] ?? 'kick'
  const [username, setUsername] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [actionMessage, setActionMessage] = useState<string | null>(null)
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!canView) return
    setLoading(true)
    try {
      const reading = await load(signal)
      if (signal?.aborted) return
      setPlayers(reading)
      setListError(null)
    } catch (issue) {
      if (!signal?.aborted) {
        setPlayers(null)
        setListError(issue instanceof Error ? issue.message : 'The owned process player list is unavailable.')
      }
    } finally { if (!signal?.aborted) setLoading(false) }
  }, [load, canView])
  async function submitAction(event: FormEvent) {
    event.preventDefault()
    const target = action === 'whitelist-list' ? null : username.trim()
    if (!canAct || !allowedActions.includes(action)) return
    if (action !== 'whitelist-list' && !/^[A-Za-z0-9_]{3,16}$/.test(target ?? '')) {
      setActionMessage('Enter a Minecraft username with 3 to 16 letters, numbers, or underscores.')
      return
    }
    const description = target ? `${playerActionLabels[action]} for ${target}` : playerActionLabels[action]
    if (!window.confirm(`${translateText(description, currentLocale())}? ${translateText('MMSManager will send this fixed command to the panel-owned server. Confirm the result in Console.', currentLocale())}`)) return
    setActionBusy(true)
    setActionMessage(null)
    try {
      const result = await submit(action, target)
      setActionMessage(result.state === 'confirmed'
        ? result.confirmedAt
          ? `The server confirmed ${playerActionLabels[action].toLowerCase()}${target ? ` for ${target}` : ''} at ${new Date(result.confirmedAt).toLocaleTimeString(currentLocale())}.`
          : translateText('The Minecraft process confirmed the player action.', currentLocale())
        : translateText('The command was sent, but the server response was not recognized. Check Console; the action may or may not have taken effect.', currentLocale()))
    } catch (issue) {
      setActionMessage(issue instanceof Error ? issue.message : 'The player command could not be submitted.')
    } finally { setActionBusy(false) }
  }
  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh])
  return <Card className="local-properties-card"><SectionHeading title="Player status" description={description} />
    {(error || listError) && <div className="local-inline-error" role="status">{error ?? listError}</div>}
    <div className="local-detail-facts">{facts(canView ? players : null)}</div>
    <div className="local-player-list"><div className="card-heading-row"><div><div className="card-kicker"><Users size={15} /> Owned process</div><h3>Online identities</h3></div>{canView && <Button icon={RefreshCw} disabled={loading} onClick={() => void refresh()}>Refresh list</Button>}</div>
      {!canView ? <p>{noReading ?? 'Player visibility has not been granted.'}</p>
        : loading && !players ? <p>Asking the owned process for its player list…</p>
          : players?.state === 'authoritative' ? <><p>{translateText('Reported by the owned console at', currentLocale())} <span data-no-translate>{new Date(players.sampledAt!).toLocaleString(currentLocale())}</span>{translateText('. Names are not UUID verified.', currentLocale())}</p>{players.names.length ? <div className="local-player-names">{players.names.map((name) => <strong key={name}>{name}</strong>)}</div> : <p>No players were reported by the owned process.</p>}</>
            : <p>{players?.reason ?? 'An owned, ready process is required for a verified player list.'}</p>}
    </div>
    {canAct && <div className="local-player-actions"><SectionHeading title="Player commands" description="Fixed Minecraft commands sent only to this panel-owned process." />
      <form onSubmit={(event) => void submitAction(event)}>
        <label><span>Action</span><select aria-label="Player action" value={action} onChange={(event) => setAction(event.target.value as ServerPlayerAction)}>{allowedActions.map((choice) => <option key={choice} value={choice}>{playerActionLabels[choice]}</option>)}</select></label>
        {action !== 'whitelist-list' && <label><span>Minecraft username</span><input aria-label="Minecraft username" autoComplete="off" maxLength={16} pattern="[A-Za-z0-9_]{3,16}" placeholder="Player name" required value={username} onChange={(event) => setUsername(event.target.value)} /></label>}
        <Button icon={Shield} disabled={!canAct || actionBusy} kind={action === 'kick' || action === 'ban' ? 'danger' : 'secondary'}>{actionBusy ? 'Sending…' : 'Send player command'}</Button>
      </form>
      <p>{canAct ? 'Actions are submitted, not assumed successful. Check the owned console response.' : 'Player commands require an administrator and a running panel-owned server.'}</p>
      {actionMessage && <div className="local-action-result" role="status">{actionMessage}</div>}
    </div>}
    <div className="local-detail-callout"><Users size={15} /><span>{note ?? 'The status ping never proves player identities. Moderation actions remain unavailable until their command results can be verified.'}</span></div>
  </Card>
}
