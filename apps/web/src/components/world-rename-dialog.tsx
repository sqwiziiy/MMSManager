import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, LoaderCircle, PencilLine } from 'lucide-react'
import { renameServerWorld } from '../api/servers'
import { currentLocale, translateText } from '../i18n/catalog'
import { Button, Field } from './ui'

export function WorldRenameDialog({ serverId, source, onClose, onComplete }: {
  serverId: string; source: string; onClose: (interrupted: boolean) => void; onComplete: (backupId: string) => void
}) {
  const [destination, setDestination] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const tr = (value: string) => translateText(value, currentLocale())
  useEffect(() => () => request.current?.abort(), [])
  const expected = `RENAME ${source} TO ${destination}`
  const valid = /^world(?:[-_][A-Za-z0-9][A-Za-z0-9_-]{0,47})?$/i.test(destination) && source.toLowerCase() !== destination.toLowerCase()
  async function submit() {
    if (!valid || confirmation !== expected || busy) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true); setError('')
    try {
      const result = await renameServerWorld(serverId, source, destination, confirmation, controller.signal)
      onComplete(result.safetyBackupId)
    } catch (issue) {
      if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : tr('The world rename could not be completed.'))
    } finally { if (!controller.signal.aborted) setBusy(false) }
  }
  function close() {
    request.current?.abort()
    onClose(busy)
  }
  return <div className="local-file-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) close() }}>
    <section className="local-file-dialog" role="dialog" aria-modal="true" aria-labelledby="world-rename-title">
      <div className="local-file-dialog-heading"><span className="local-backup-icon"><PencilLine size={16} /></span><div><h3 id="world-rename-title">{tr('Rename world folder')}</h3><p data-no-translate>{source}</p></div></div>
      <div className="local-inline-error world-rename-warning"><AlertTriangle size={16} /><span>{tr('A verified full safety snapshot will be retained in Backups. The configured level-name stays unchanged. Starting the server may create a new world at the old path.')}</span></div>
      <Field label={tr('New world folder name')}><input autoFocus value={destination} maxLength={54} placeholder="world-copy" onChange={(event) => { setDestination(event.target.value); setConfirmation('') }} disabled={busy} /><small>{tr('Use world, world- or world_ followed by a name.')}</small></Field>
      <Field label={tr('Type the confirmation')}><input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} disabled={busy} autoComplete="off" /><small data-no-translate>{expected}</small></Field>
      {error && <p role="alert" className="local-inline-error">{error}</p>}
      <div className="local-file-dialog-actions"><Button type="button" onClick={close}>{tr(busy ? 'Cancel operation' : 'Cancel')}</Button>
        <Button type="button" kind="primary" icon={busy ? LoaderCircle : PencilLine} disabled={busy || !valid || confirmation !== expected} onClick={() => void submit()}>{tr('Rename world folder')}</Button></div>
    </section>
  </div>
}
