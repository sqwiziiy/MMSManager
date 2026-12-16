import { useState } from 'react'
import { Trash2, AlertTriangle } from 'lucide-react'
import type { ServerBackup } from '@mmsmanager/shared'
import { apiErrorMessage } from '../api/client'
import { deleteServerBackup } from '../api/servers'
import { Button } from './ui'
import { currentLocale, translateText } from '../i18n/catalog'
import { formatBytes } from '../lib/format'

export type BackupSelection = { serverId: string; backup: ServerBackup }
export function BackupDeletion({ selected, onDone }: { selected: BackupSelection[]; onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<string[]>([])
  const tr = (s: string) => translateText(s, currentLocale())
  async function remove() {
    setBusy(true)
    const messages: string[] = []
    for (const { serverId, backup } of selected) {
      try { await deleteServerBackup(serverId, backup.id); messages.push(`${backup.id.slice(0, 8)} · ${tr('Deleted')}`) }
      catch (error) { messages.push(`${backup.id.slice(0, 8)} · ${apiErrorMessage(error, 'Deletion failed')}`) }
    }
    setResults(messages); setBusy(false)
  }
  return <><Button icon={Trash2} disabled={!selected.length || busy} onClick={() => { setResults([]); setOpen(true) }}>{tr('Delete selected')}</Button>
    {open && <div className="local-file-dialog-backdrop"><section className="local-file-dialog" role="dialog" aria-modal="true" aria-label={tr('Delete backups')}>
      <h3>{tr('Delete backups')}</h3><div className="local-backup-inline-warning"><AlertTriangle size={16} /><span>{tr('Deletion is permanent and cannot be undone.')}</span></div>
      {!results.length && <p>{tr('Selected backups')} · {selected.length} · {formatBytes(selected.reduce((n, item) => n + item.backup.archiveSizeBytes + (item.backup.manifestSizeBytes ?? 0), 0))}</p>}
      {results.length > 0 && <ul>{results.map((r) => <li key={r}>{r}</li>)}</ul>}
      <div className="local-runtime-controls"><Button disabled={busy} onClick={() => { setOpen(false); if (results.length) onDone() }}>{tr(results.length ? 'Close' : 'Cancel')}</Button>
        {!results.length && <Button icon={Trash2} disabled={busy} onClick={() => void remove()}>{tr('Confirm deletion')}</Button>}</div>
    </section></div>}</>
}
