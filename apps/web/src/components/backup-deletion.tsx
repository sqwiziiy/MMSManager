import { useState } from 'react'
import { Trash2, AlertTriangle } from 'lucide-react'
import type { ServerBackup } from '@mmsmanager/shared'
import { apiErrorMessage } from '../api/client'
import { deleteServerBackup, type ManagedFilesTarget } from '../api/servers'
import { Button } from './ui'
import { currentLocale, translateText } from '../i18n/catalog'
import { formatBytes } from '../lib/format'

export type BackupSelection = { serverId: ManagedFilesTarget; backup: ServerBackup }
export function BackupDeletion({ selected, onDone }: { selected: BackupSelection[]; onDone: () => void }) {
  const [confirmedSelection, setConfirmedSelection] = useState<BackupSelection[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<string[]>([])
  const tr = (s: string) => translateText(s, currentLocale())
  async function remove() {
    setBusy(true)
    const messages: string[] = []
    for (const { serverId, backup } of confirmedSelection ?? []) {
      try { await deleteServerBackup(serverId, backup.id); messages.push(`${backup.id.slice(0, 8)} · ${tr('Deleted')}`) }
      catch (error) { messages.push(`${backup.id.slice(0, 8)} · ${apiErrorMessage(error, 'Deletion failed')}`) }
    }
    setResults(messages); setBusy(false)
  }
  return <><Button icon={Trash2} disabled={!selected.length || busy} onClick={() => { setResults([]); setConfirmedSelection([...selected]) }}>{tr('Delete selected')}</Button>
    {confirmedSelection && <div className="local-file-dialog-backdrop"><section className="local-file-dialog" role="dialog" aria-modal="true" aria-label={tr('Delete backups')}>
      <h3>{tr('Delete backups')}</h3><div className="local-backup-inline-warning"><AlertTriangle size={16} /><span>{tr('Deletion is permanent and cannot be undone.')}</span></div>
      {!results.length && <p>{tr('Selected backups')} · {confirmedSelection.length} · {formatBytes(confirmedSelection.reduce((n, item) => n + item.backup.archiveSizeBytes + (item.backup.manifestSizeBytes ?? 0), 0))}</p>}
      {results.length > 0 && <ul>{results.map((r, index) => <li key={r+index}>{r}</li>)}</ul>}
      <div className="local-runtime-controls"><Button disabled={busy} onClick={() => { setConfirmedSelection(null); if (results.length) onDone() }}>{tr(results.length ? 'Close' : 'Cancel')}</Button>
        {!results.length && <Button icon={Trash2} disabled={busy} onClick={() => void remove()}>{tr('Confirm deletion')}</Button>}</div>
    </section></div>}</>
}
