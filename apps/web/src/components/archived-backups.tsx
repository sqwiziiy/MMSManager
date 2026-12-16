import { useEffect, useState } from 'react'
import { Archive, RefreshCw } from 'lucide-react'
import { getBackupInventory } from '../api/servers'
import { apiErrorMessage } from '../api/client'
import { BackupDeletion } from './backup-deletion'
import { Card, Button, SectionHeading } from './ui'
import { currentLocale, translateText } from '../i18n/catalog'
import { formatBytes } from '../lib/format'

export function ArchivedBackups() {
  const [items, setItems] = useState<Awaited<ReturnType<typeof getBackupInventory>>>([])
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [more, setMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const tr = (value: string) => translateText(value, currentLocale())
  useEffect(() => {
    let cancelled = false
    void getBackupInventory().then((rows) => { if (!cancelled) { setItems(rows); setMore(rows.length === 500); setError(null) } })
      .catch((e: unknown) => { if (!cancelled) setError(apiErrorMessage(e, 'Backup inventory could not be loaded')) })
    return () => { cancelled = true }
  }, [revision])
  async function loadMore() {
    setLoadingMore(true)
    try {
      const rows = await getBackupInventory(items.length)
      setItems((previous) => [...previous, ...rows])
      setMore(rows.length === 500)
      setError(null)
    } catch (e) { setError(apiErrorMessage(e, 'Backup inventory could not be loaded')) }
    finally { setLoadingMore(false) }
  }
  if (error) return <Card><p role="alert">{error}</p><Button icon={RefreshCw} onClick={() => setRevision((n) => n + 1)}>{tr('Retry')}</Button></Card>
  if (!items.length) return null
  return <Card className="data-table-card backup-archived-card"><div className="backup-section-heading">
    <SectionHeading title={tr('Archived server backups')} description={tr('These registrations are inactive. Deletion affects private backups only.')}
      action={<div className="backup-heading-actions"><BackupDeletion selected={items.filter((r) => selected.includes(r.backup.id))} onDone={() => { setSelected([]); setRevision((n) => n + 1) }} /></div>} /></div>
    <div className="local-backup-list">{items.map((r) => <article className="archived-backup-row" key={r.backup.id}>
      <input type="checkbox" aria-label={`${tr('Select backup')} ${r.backup.id}`} checked={selected.includes(r.backup.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, r.backup.id] : selected.filter((id) => id !== r.backup.id))} />
      <Archive size={16} /><span data-no-translate>{r.serverName}</span><small>{new Intl.DateTimeFormat(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(r.backup.createdAt))} · {formatBytes(r.backup.archiveSizeBytes)}</small>
    </article>)}</div>
    {more && <Button disabled={loadingMore} onClick={() => void loadMore()}>{tr('Load more')}</Button>}
  </Card>
}
