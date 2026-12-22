import { TourInvitation } from '../onboarding/invitation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  AlertTriangle, Archive, ArrowDownToLine, Check, Clock3, Eye, HardDrive, RefreshCw, RotateCcw, Save, Settings2, ShieldCheck, X,
} from 'lucide-react'
import type { ServerBackup, ServerBackupPreview } from '@mmsmanager/shared'
import { createServerBackup, downloadRemoteBackup, downloadServerBackup, getServerBackups, previewServerBackup, restoreServerBackup } from '../api/servers'
import { Badge, Button, Card, SectionHeading } from '../components/ui'
import { currentLocale, translateText } from '../i18n/catalog'
import { BackupDeletion } from '../components/backup-deletion'
import { getBackupPolicy, saveBackupPolicy } from '../api/servers'
import { DataOperationRecovered } from '../api/remote-data-operations'
import { ApiRequestError } from '../api/client'
import { BackupPolicyDialog } from '../components/backup-policy-dialog'

type Props = { serverId: string; remoteNodeId?: string; operationsRevision?: string; operationRunning?: boolean; serverName: string; managed: boolean; canView: boolean; canCreate: boolean; canDownload?:boolean; canRestore?:boolean; canDelete?:boolean; isAdmin: boolean; runtimeStatus: string }

function formatBytes(value: number | null): string {
  const locale = currentLocale()
  if (value === null) return translateText('Unavailable', locale)
  const russian = locale === 'ru'
  const units = russian ? ['Б', 'КБ', 'МБ', 'ГБ'] : ['B', 'KB', 'MB', 'GB']
  if (value < 1024) return `${new Intl.NumberFormat(locale).format(value)} ${units[0]}`
  const divisor = value < 1024 * 1024 ? 1024 : value < 1024 * 1024 * 1024 ? 1024 * 1024 : 1024 * 1024 * 1024
  const unit = value < 1024 * 1024 ? units[1] : value < 1024 * 1024 * 1024 ? units[2] : units[3]
  const digits = value >= 1024 * 1024 * 1024 ? 2 : 1
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value / divisor)} ${unit}`
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

export function LocalServerBackups({ serverId, remoteNodeId, operationsRevision, operationRunning, serverName, managed, canView, canCreate, canDownload, canRestore=false, canDelete=false, isAdmin, runtimeStatus }: Props) {
  const target = useMemo(() => remoteNodeId ? { serverId, nodeId: remoteNodeId } : serverId, [remoteNodeId, serverId])
  const cancelTransfer = useRef<(() => void) | null>(null)
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null)
  useEffect(() => () => cancelTransfer.current?.(), [])
  const navigate = useNavigate()
  const [selected, setSelected] = useState<string[]>([])
  const [policy, setPolicy] = useState<{ skipUnchanged: boolean; exclusions: string[] } | null>(null)
  const [savedPolicy, setSavedPolicy] = useState<{ skipUnchanged: boolean; exclusions: string[] } | null>(null)
  const [policyBusy, setPolicyBusy] = useState(false)
  const [rulesText, setRulesText] = useState('')
  const [policyPreviewOpen, setPolicyPreviewOpen] = useState(false)
  const [exclusionsActive, setExclusionsActive] = useState(false)
  useEffect(() => {
    if (!isAdmin || !managed) return
    let cancelled = false
    void getBackupPolicy(target).then((p) => { if (!cancelled) { setPolicy(p); setSavedPolicy(p); setRulesText(p.exclusions.join('\n')) } }).catch(() => undefined)
    return () => { cancelled = true }
  }, [target, isAdmin, managed])
  const [items, setItems] = useState<ServerBackup[]>([])
  const [storage, setStorage] = useState<{ used: number; limit: number | null; available: number | null; warning: boolean } | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [preview, setPreview] = useState<ServerBackupPreview | null>(null)
  const [confirmation, setConfirmation] = useState('')

  useEffect(() => { setPolicyPreviewOpen(false) }, [serverId, managed, isAdmin, runtimeStatus])

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!canView || !managed) { setLoading(false); return }
    try {
      const response = await getServerBackups(target, signal)
      setExclusionsActive(response.userExclusionsActive ?? false)
      setItems(response.items)
      setStorage({ used: response.storageUsedBytes, limit: response.storageLimitBytes, available: response.storageAvailableBytes, warning: response.quotaWarning })
      setTruncated(response.truncated)
      setError(null)
      setErrorCode(null)
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) { setError(issue instanceof Error ? issue.message : 'Backup inventory is unavailable.'); setErrorCode(issue instanceof ApiRequestError ? issue.code : null) }
    } finally { setLoading(false) }
  }, [canView, managed, target])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh, operationsRevision])

  async function create() {
    setBusy(true); setError(null); setErrorCode(null); setNotice(null)
    try {
      const backup = await createServerBackup(target)
      setNotice(`Backup verified and saved · ${formatBytes(backup.archiveSizeBytes)} archive`)
      await refresh()
    } catch (issue) {
      if (issue instanceof DataOperationRecovered) { setNotice(issue.message); await refresh() }
      else { setError(issue instanceof Error ? issue.message : 'The backup could not be created.'); setErrorCode(issue instanceof ApiRequestError ? issue.code : null) }
    }
    finally { setBusy(false) }
  }

  async function openPreview(backupId: string) {
    setBusy(true); setError(null); setErrorCode(null); setNotice(null); setConfirmation('')
    try { setPreview(await previewServerBackup(target, backupId)) }
    catch (issue) { setError(issue instanceof Error ? issue.message : 'The backup preview could not be verified.'); setErrorCode(issue instanceof ApiRequestError ? issue.code : null) }
    finally { setBusy(false) }
  }

  async function download(backup: ServerBackup) {
    setBusy(true); setError(null); setErrorCode(null); setNotice(null)
    try {
      if (typeof target !== 'string') {
        const transfer = downloadRemoteBackup(target, backup, setDownloadPercent)
        if (transfer.native) {
          setNotice(tr('Check the browser download manager for progress.'))
        } else {
          cancelTransfer.current = transfer.cancel
          setDownloadPercent(0)
          await transfer.promise
          setNotice(tr('Archive downloaded and verified.'))
        }
        return
      }
      const blob = await downloadServerBackup(serverId, backup.id)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `mmsmanager-${serverId}-${backup.id}.mmsbackup`
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setNotice('Verified backup download started.')
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) { setError(issue instanceof Error ? issue.message : 'The backup download could not be completed.'); setErrorCode(issue instanceof ApiRequestError ? issue.code : null) }
    } finally { cancelTransfer.current = null; setDownloadPercent(null); setBusy(false) }
  }

  async function restore() {
    if (!(isAdmin || canRestore) || !preview || !preview.canRestore || confirmation !== preview.confirmationText) return
    setBusy(true); setError(null); setErrorCode(null); setNotice(null)
    try {
      const result = await restoreServerBackup(target, preview.backup.id, confirmation)
      setPreview(null); setConfirmation('')
      setNotice(`Restore complete · safety snapshot ${result.safetyBackupId.slice(0, 8)}${result.rollbackCleanupPending ? ' · rollback cleanup needs attention' : ''}`)
      await refresh()
    } catch (issue) {
      if (issue instanceof DataOperationRecovered) { setPreview(null); setConfirmation(''); setNotice(issue.message); await refresh() }
      else { setError(issue instanceof Error ? issue.message : 'The server restore could not be completed.'); setErrorCode(issue instanceof ApiRequestError ? issue.code : null) }
    }
    finally { setBusy(false) }
  }

  const tr = (value: string) => translateText(value, currentLocale())
  const policyDirty = Boolean(policy && savedPolicy && (policy.skipUnchanged !== savedPolicy.skipUnchanged || rulesText !== savedPolicy.exclusions.join('\n')))
  async function savePolicy() {
    if (!policy || !policyDirty) return
    setPolicyBusy(true); setError(null); setErrorCode(null)
    try {
      const value = await saveBackupPolicy(target, { ...policy, exclusions: rulesText.split('\n').map((s) => s.trim()).filter(Boolean) })
      setPolicy(value); setSavedPolicy(value); setRulesText(value.exclusions.join('\n'))
      await refresh()
    } catch (issue) { setError(issue instanceof Error ? issue.message : tr('Policy could not be saved.')) }
    finally { setPolicyBusy(false) }
  }
  if (!canView) return <Card className="local-backups-card"><SectionHeading title="Backup access not granted" description="Ask an Administrator for access to this server's backups." /></Card>
  if (!managed) return <Card className="local-backups-card"><SectionHeading title="Backups unavailable" description="Imported folders remain read only. Only servers created by MMSManager can be backed up or restored." /></Card>

  const stopped = runtimeStatus === 'stopped'
  const usedPercent = storage?.limit ? Math.min(100, Math.round(storage.used / storage.limit * 100)) : 0
  const limitError = ['BACKUP_ARCHIVE_LIMIT', 'BACKUP_ENTRY_LIMIT', 'BACKUP_MANIFEST_LIMIT', 'BACKUP_QUOTA_EXCEEDED', 'BACKUP_DISK_SPACE', 'BACKUP_SPACE_UNAVAILABLE', 'BACKUP_TIMEOUT'].includes(errorCode ?? '')

  return <div className="local-backups-stack"><TourInvitation id="worlds"/>
    <Card className="local-backups-card">
      <div data-guide-target="backup-private" className="local-backups-head">
        <SectionHeading title="Private server snapshots" description="Stopped-server archives stored outside the live server folder." />
        {canCreate && <Button kind="primary" icon={busy ? RefreshCw : Archive} disabled={busy || operationRunning || !stopped} onClick={() => void create()}>
          {busy ? 'Working…' : 'Create backup'}
        </Button>}
      </div>
      <div className="local-backup-summary">
        <div className="local-backup-summary-icon"><HardDrive size={16} /></div>
        <div className="local-backup-summary-copy"><span>{translateText('Backup storage used', currentLocale())}</span><strong>{storage ? <><span data-no-translate>{formatBytes(storage.used)}</span>{storage.limit === null ? ` · ${translateText('No shared quota', currentLocale())}` : <> {translateText('of', currentLocale())} <span data-no-translate>{formatBytes(storage.limit)}</span></>}</> : translateText('Loading storage usage…', currentLocale())}</strong><small>{translateText('Free space on backup volume', currentLocale())}: <span data-no-translate>{storage ? formatBytes(storage.available) : '—'}</span></small>{storage?.limit !== null && storage && <div className="local-backup-meter" aria-label={translateText(`${usedPercent}% of private backup storage used`, currentLocale())}><span style={{ width: `${usedPercent}%` }} /></div>}</div>
        <Badge tone={storage?.warning ? 'warn' : 'good'}>{storage?.warning ? 'Budget alert' : storage?.limit === null ? 'Quota disabled' : 'No auto-delete'}</Badge>
      </div>
      {exclusionsActive && <div className="local-backup-inline-warning"><AlertTriangle size={15} /><span>{translateText('Full restore is blocked for snapshots with user exclusions.', currentLocale())}</span></div>}
      {!stopped && <div className="local-backup-inline-warning" role="status"><AlertTriangle size={15} /><span>Creation and restore require a confirmed stopped state. Current state: {runtimeStatus}.</span></div>}
      {storage?.warning && <div className="local-backup-inline-warning" role="status"><AlertTriangle size={15} /><span>Backup storage is nearing its configured quota. Existing backups are never deleted automatically.</span></div>}
      <div className="local-backup-policy"><ShieldCheck size={15} /><span>{remoteNodeId ? tr('Private archive on the node · SHA-256 verified · no scheduled deletion') : 'Local-only · private archive and manifest · SHA-256 checked · no scheduled deletion'}</span></div>
    </Card>

    {downloadPercent !== null && <div role="status" className="local-backup-message">
      <label>{tr('Downloading archive')} <progress max={100} value={downloadPercent} /></label>
      <Button onClick={() => cancelTransfer.current?.()}>{tr('Cancel')}</Button>
    </div>}
    {(error || notice) && <div className={error ? 'local-backup-message is-error' : 'local-backup-message is-success'} role="status">{error ? <AlertTriangle size={15} /> : <Check size={15} />}<span>{error ?? notice}</span>{error && isAdmin && limitError && <Button icon={Settings2} onClick={() => navigate('/settings?section=backup')}>{translateText('Backup settings', currentLocale())}</Button>}{error && <Button icon={RefreshCw} onClick={() => void refresh()}>{translateText('Retry', currentLocale())}</Button>}</div>}

    <Card className="local-backups-card">
      <div data-guide-target="backup-history" className="backup-section-heading"><SectionHeading title={tr('Backup history')} description={tr('Every listed archive has a private manifest and durable checksum ledger.')}
        action={(isAdmin || canDelete) && <div className="backup-heading-actions"><BackupDeletion selected={(operationRunning ? [] : items).filter((b) => selected.includes(b.id)).map((backup) => ({ serverId: target, backup }))} onDone={() => { setSelected([]); void refresh() }} /></div>} /></div>
      {loading ? <div className="local-backups-empty"><RefreshCw size={16} />Loading real backup inventory…</div>
        : items.length === 0 ? <div className="local-backups-empty"><Archive size={18} /><span>No backups yet. Create one while this server is stopped.</span></div>
          : <div className="local-backup-list">
            {items.map((backup) => <article className="local-backup-row" key={backup.id}>
              {(isAdmin || canDelete) && <input type="checkbox" aria-label={`${translateText('Select backup', currentLocale())} ${backup.id}`} checked={selected.includes(backup.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, backup.id] : selected.filter((id) => id !== backup.id))} />}
              <div className="local-backup-icon"><Archive size={15} /></div>
              <div className="local-backup-row-main"><strong data-no-translate>{formatDateTime(backup.createdAt)}</strong><span><span data-no-translate>{formatBytes(backup.archiveSizeBytes)}</span> {translateText('archive ·', currentLocale())} <span data-no-translate>{backup.fileCount.toLocaleString(currentLocale())}</span> {translateText('files ·', currentLocale())} <span data-no-translate>{formatBytes(backup.totalFileBytes)}</span> {translateText('content', currentLocale())}</span><small><span data-no-translate>SHA-256 {backup.archiveSha256.slice(0, 16)}…</span> · {backup.excludedCount ? `${backup.excludedCount} ${translateText('excluded paths', currentLocale())}` : translateText('No excluded paths', currentLocale())}</small></div>
              {backup.deletionPending && <Badge tone="warn">{translateText('Deletion pending', currentLocale())}</Badge>}
              <Badge tone={backup.kind === 'manual' ? 'good' : 'neutral'}>{translateText(backup.kind === 'manual' ? 'Manual' : 'Pre-restore safety', currentLocale())}</Badge>
              <div className="local-backup-row-actions">
                {(isAdmin || canDownload) && <Button className="local-row-icon-action" icon={ArrowDownToLine} title={translateText('Download', currentLocale())} aria-label={`${translateText('Download', currentLocale())} ${serverName}`} disabled={busy || backup.deletionPending} onClick={() => void download(backup)} />}
                {(isAdmin || canRestore) && <Button className="local-row-icon-action" icon={RotateCcw} title={translateText('Preview restore', currentLocale())} aria-label={`${translateText('Preview restore', currentLocale())} ${serverName}`} disabled={busy || backup.deletionPending} onClick={() => void openPreview(backup.id)} />}
              </div>
            </article>)}
            {truncated && <p className="data-note">Showing the 500 most recent snapshots. Storage usage includes all retained backups.</p>}
          </div>}
    </Card>

    {isAdmin && policy && <Card className="local-backups-card backup-policy-card"><SectionHeading title={tr('Backup policy')} />
      <div className="backup-policy-setting">
        <label className="property-toggle backup-policy-toggle"><input type="checkbox" checked={policy.skipUnchanged} disabled={policyBusy} aria-describedby="skip-unchanged-help" onChange={(e) => setPolicy({ ...policy, skipUnchanged: e.target.checked })} />
          <span aria-hidden="true" /><strong>{tr('Skip unchanged scheduled backups')}</strong></label>
        <p id="skip-unchanged-help" className="field-hint">{tr('Skip a scheduled snapshot when the server files match the last verified backup.')}</p>
      </div>
      <div className="field backup-policy-field"><label className="field-label" htmlFor="backup-exclusions">{tr('Excluded relative paths, one per line')}</label>
        <textarea id="backup-exclusions" aria-describedby="backup-exclusions-help" value={rulesText} disabled={policyBusy} onChange={(e) => setRulesText(e.target.value)} spellCheck={false} />
        <span id="backup-exclusions-help" className="field-hint">{tr('Use paths relative to the server folder.')}</span></div>
      <div className="local-backup-inline-warning"><AlertTriangle size={15} /><span>{tr('Full restore is blocked for snapshots with user exclusions.')}</span></div>
      <div className="backup-policy-actions"><Button icon={Eye} disabled={!stopped || policyBusy} onClick={() => setPolicyPreviewOpen(true)}>{tr('Preview saved policy')}</Button>
        <Button kind="primary" icon={Save} disabled={operationRunning || !policyDirty || policyBusy} onClick={() => void savePolicy()}>{tr('Save')}</Button>
        {policyDirty && <span className="field-hint">{tr('Preview shows saved rules.')}</span>}</div>
    </Card>}
    {policyPreviewOpen && isAdmin && managed && stopped && <BackupPolicyDialog key={serverId} serverId={target} dirty={policyDirty} onClose={() => setPolicyPreviewOpen(false)} />}
    {preview && <div className="local-file-dialog-backdrop"><section className="local-file-dialog local-backup-preview" role="dialog" aria-modal="true" aria-labelledby="backup-preview-title">
      <div className="local-file-dialog-heading"><span className="local-backup-icon"><RotateCcw size={16} /></span><div><h3 id="backup-preview-title">Preview server restore</h3><p>{new Date(preview.backup.createdAt).toLocaleString()} · {formatBytes(preview.backup.totalFileBytes)} content</p></div><button className="local-backup-close" aria-label="Close restore preview" onClick={() => setPreview(null)}><X size={16} /></button></div>
      <div className={preview.integrityValid ? 'local-backup-integrity is-good' : 'local-backup-integrity is-error'}>{preview.integrityValid ? <Check size={15} /> : <AlertTriangle size={15} />}<span>{translateText(preview.issue ?? (preview.integrityValid ? 'Archive, manifest and per-file checksums verified.' : 'Integrity check failed. Restore is disabled.'), currentLocale())}</span></div>
      {preview.integrityValid && <>
        <div className="local-backup-preview-stats"><div><span>Entries</span><strong>{preview.backup.entryCount.toLocaleString()}</strong></div><div><span>Files</span><strong>{preview.backup.fileCount.toLocaleString()}</strong></div><div><span>Archive</span><strong>{formatBytes(preview.backup.archiveSizeBytes)}</strong></div></div>
        {preview.excludedPaths.length > 0 && <div className="local-backup-inline-warning"><AlertTriangle size={15} /><span>{preview.backup.excludedCount} unsafe, credential-like, private-system or linked paths were skipped. The paths listed below are excluded from this snapshot.</span></div>}
        <div className="local-backup-path-list" aria-label="Sample of archived paths">{preview.entries.map((entry) => <div key={entry.path}><span>{entry.kind === 'directory' ? 'Folder' : 'File'}</span><code>{entry.path}</code><small>{entry.kind === 'file' ? formatBytes(entry.sizeBytes) : '—'}</small></div>)}{preview.entriesTruncated && <p className="data-note">Showing first 100 archive entries.</p>}</div>
        {preview.excludedPaths.length > 0 && <details className="local-backup-exclusions"><summary>Excluded paths ({preview.backup.excludedCount})</summary>{preview.excludedPaths.map((entry, index) => <div key={`${entry.path}-${index}`}><code>{entry.path}</code><small>{translateText(entry.reason, currentLocale())}</small></div>)}{preview.excludedPathsTruncated && <small>Additional excluded paths are summarized in the manifest.</small>}</details>}
      </>}
      <div className="local-backup-inline-warning"><AlertTriangle size={15} /><span>Restoring replaces this managed server folder. MMSManager first saves and verifies a pre-restore safety snapshot. Restore is refused unless the server is stopped.</span></div>
      {!preview.serverStopped && <div className="local-backup-inline-warning"><Clock3 size={15} /><span>{preview.issue ?? 'Stop this server before restoring.'}</span></div>}
      {preview.canRestore && (isAdmin || canRestore) && <label className="field local-backup-confirmation"><span className="field-label">Type <code>{preview.confirmationText}</code> to continue</span><input autoFocus value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" spellCheck={false} /></label>}
      {error && <div className="local-inline-error" role="alert">{error}</div>}
      <div className="local-file-dialog-actions"><Button disabled={busy} onClick={() => setPreview(null)}>Close</Button>{(isAdmin || canRestore) && <Button kind="primary" icon={busy ? RefreshCw : RotateCcw} disabled={busy || operationRunning || !preview.canRestore || !preview.integrityValid || confirmation !== preview.confirmationText} onClick={() => void restore()}>{busy ? 'Restoring…' : `Restore ${serverName}`}</Button>}</div>
    </section></div>}
  </div>
}
