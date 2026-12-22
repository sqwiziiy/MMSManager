import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertTriangle, Eye, RefreshCw, X } from 'lucide-react'
import { previewBackupPolicy, type ManagedFilesTarget } from '../api/servers'
import { apiErrorMessage } from '../api/client'
import { currentLocale, translateText } from '../i18n/catalog'
import { formatBytes } from '../lib/format'
import { Button } from './ui'

const reasonLabels: Record<string, string> = {
  'user-rule': 'User exclusion rule',
  'private-panel-data': 'Private panel data',
  'private-system-data': 'Private system data',
  'private-credential': 'Credential-like file',
  symlink: 'Symbolic link',
  hardlink: 'Hard link',
  'special-file': 'Special file',
  'nested-mount': 'Nested mount',
  'unsafe-path': 'Unsafe path',
}

export function BackupPolicyDialog({ serverId, dirty, onClose }: { serverId: ManagedFilesTarget; dirty: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Awaited<ReturnType<typeof previewBackupPolicy>> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const tr = (value: string) => translateText(value, currentLocale())
  const number = (value: number) => value.toLocaleString(currentLocale())

  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    element.showModal()
    closeButton.current?.focus()
    return () => {
      element.close()
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setResult(null)
    setError(null)
    void previewBackupPolicy(serverId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setResult(value)
    }).catch((issue: unknown) => {
      if (!controller.signal.aborted) setError(apiErrorMessage(issue, 'Preview failed.'))
    })
    return () => controller.abort()
  }, [serverId, attempt])

  return <dialog ref={dialog} className="local-file-dialog backup-policy-dialog" aria-labelledby="saved-policy-title"
    onCancel={(event) => { event.preventDefault(); onClose() }}
    onKeyDown={(event) => {
      if (event.key !== 'Tab') return
      const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]')]
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }}>
    <header className="backup-policy-dialog-header">
      <span className="local-backup-icon"><Eye size={16} aria-hidden="true" /></span>
      <div><h2 id="saved-policy-title">{tr('Saved policy preview')}</h2><p>{tr('Read-only preview of saved backup rules.')}</p></div>
      <button ref={closeButton} type="button" className="local-backup-close" aria-label={tr('Close')} onClick={onClose}><X size={16} /></button>
    </header>
    <div className="backup-policy-dialog-content" tabIndex={0} aria-label={tr('Preview details')}>
      {dirty && <p className="backup-policy-dialog-note"><AlertTriangle size={15} aria-hidden="true" />{tr('Unsaved edits are not included in this preview.')}</p>}
      {!result && !error && <p role="status">{tr('Loading saved policy preview…')}</p>}
      {error && <div className="backup-policy-dialog-error" role="alert"><p>{error}</p><Button type="button" icon={RefreshCw} onClick={() => { setError(null); setAttempt((value) => value + 1) }}>{tr('Retry')}</Button></div>}
      {result && <>
        <div className="backup-policy-dialog-stats">
          <div><span>{tr('Included entries')}</span><strong>{number(result.entryCount)}</strong></div>
          <div><span>{tr('Included size')}</span><strong>{formatBytes(result.totalBytes)}</strong></div>
          <div><span>{tr('Excluded paths')}</span><strong>{number(result.excludedCount)}</strong></div>
        </div>
        <section><h3>{tr('Included sample')}</h3>
          <p>{tr('Shown entries')} · {number(result.sample?.length ?? 0)} / {number(result.entryCount)}</p>
          {result.sample?.length ? <ul className="backup-policy-dialog-list" tabIndex={result.sample.length > 8 ? 0 : undefined} aria-label={tr('Included sample')}>{result.sample.map((entry) => <li key={entry.path}>
            <code data-no-translate>{entry.path}</code><small>{entry.kind === 'directory' ? tr('Folder') : formatBytes(entry.sizeBytes)}</small>
          </li>)}</ul> : <p>{tr('No included sample returned.')}</p>}
          {result.sample && result.sample.length < result.entryCount && <p>{tr('The sample is limited. The count includes all entries.')}</p>}
        </section>
        <section><h3>{tr('Excluded paths')}</h3>
          {result.excludedCount === 0 ? <p>{tr('No paths were excluded.')}</p> : <>
            <ul className="backup-policy-dialog-list" tabIndex={result.excluded.length > 8 ? 0 : undefined} aria-label={tr('Excluded paths')}>{result.excluded.map((entry, index) => <li key={`${entry.path}-${index}`}>
              <code data-no-translate>{entry.path}</code><small>{tr(reasonLabels[entry.reason] ?? entry.reason)}</small>
            </li>)}</ul>
            {result.truncated && <p>{tr('Additional excluded paths are not shown.')}</p>}
          </>}
        </section>
      </>}
    </div>
  </dialog>
}
