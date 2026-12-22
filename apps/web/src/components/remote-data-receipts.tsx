import { dataOperationErrorText, type DataOperation } from '../api/remote-data-operations'
import { currentLocale, translateText } from '../i18n/catalog'
import { formatBytes } from '../lib/format'
import { Badge, Card, SectionHeading } from './ui'

const states = { running: 'In progress', succeeded: 'Completed', failed: 'Failed', uncertain: 'Check operation outcome' }
const kinds: Record<string, string> = {
  worldTrash: 'Move to trash', worldRestore: 'Restore world', worldPurge: 'Delete permanently',
  worldRecover: 'Retry recovery', worldActive: 'Set as active world', worldRename: 'Rename world folder',
  backupCreate: 'Create backup', backupRestore: 'Restore backup', backupDelete: 'Delete backups',
  policyUpdate: 'Backup policy', automationUpdate: 'Scheduled backups',
}

export function RemoteDataReceipts({ operations, stale }: { operations: DataOperation[]; stale: boolean }) {
  const tr = (value: string) => translateText(value, currentLocale())
  if (!operations.length && !stale) return null
  const visible = operations.filter((op) => op.state === 'running' || op.state === 'uncertain')
  const finished = operations.filter((op) => op.state === 'succeeded' || op.state === 'failed')
  const primary = visible.length ? visible.slice(0, 5) : finished.slice(0, 1)
  const older = operations.filter((op) => !primary.some(({ id }) => id === op.id)).slice(0, 10)
  const row = (op: DataOperation) => <div key={op.id} className="local-backup-row">
    <div className="local-backup-row-main">
      <strong>{tr(kinds[op.kind] ?? 'Node operation')}</strong>
      <small data-no-translate>{op.id.slice(0, 8)} · {new Date(op.updatedAt).toLocaleString(currentLocale())}</small>
      {op.error && <small>{dataOperationErrorText(op.error)}</small>}
      {op.processedBytes > 0 && <span>{tr('Processed')}: <span data-no-translate>{formatBytes(op.processedBytes)}</span></span>}
    </div>
    <Badge tone={op.state === 'succeeded' ? 'good' : op.state === 'failed' ? 'danger' : 'warn'}>{tr(states[op.state])}</Badge>
  </div>
  return <Card className="local-backups-card">
    <SectionHeading title={tr('Node operations')} />
    {stale && <p role="status">{tr('Current operation status is unavailable. Showing the last known results.')}</p>}
    <div className="local-backup-list" aria-live="polite">{primary.map(row)}</div>
    {older.length > 0 && <details className="local-backup-exclusions">
      <summary>{tr('Earlier operations')}</summary><div className="local-backup-list">{older.map(row)}</div>
    </details>}
  </Card>
}
