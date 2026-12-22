import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Upload } from 'lucide-react'
import type { ServerModEntry } from '@mmsmanager/shared'
import { discardPreparedServerJar, installServerJar, previewServerJar, type ManagedFilesTarget, type TransferDetail } from '../api/servers'
import { ApiRequestError, apiErrorMessage } from '../api/client'
import { currentLocale, translateText } from '../i18n/catalog'
import { canInstallReviewedJars, competingJarIds, existingJarConflict, prepareJarSelection } from '../lib/jar-batch'
import type { JarUploadItem } from '../lib/jar-batch'
import { formatRate } from '../lib/format'
import { Button } from './ui'

const labels = {
  waiting: 'Waiting', checking: 'Checking JAR', uploading: 'Uploading JAR', installed: 'Installed', skipped: 'Skipped', error: 'Upload error',
} as const

export function JarBatchUpload({ target, inventory, disabled, onBusyChange, onComplete, allowReplace=true }: {
  allowReplace?: boolean
  target: ManagedFilesTarget
  inventory: readonly ServerModEntry[]
  disabled: boolean
  onBusyChange: (busy: boolean) => void
  onComplete: () => void
}) {
  const t = (value: string) => translateText(value, currentLocale())
  const [items, setItems] = useState<JarUploadItem[]>([])
  const [selectionError, setSelectionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [phase, setPhase] = useState<'review' | 'install' | null>(null)
  const active = useRef<AbortController | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const staged = useRef(new Set<string>())

  function discard(token?: string) {
    if (token && staged.current.delete(token)) discardPreparedServerJar(target, token)
  }
  function discardAll() {
    for (const token of staged.current) discard(token)
  }
  useEffect(() => {
    const current = staged.current
    return () => {
      active.current?.abort()
      for (const token of current) discardPreparedServerJar(target, token)
      current.clear()
    }
  }, [target])

  const canReview = items.some((item) => item.status === 'waiting' && !item.preview)
  const canInstall = canInstallReviewedJars(items)

  async function run(nextPhase: 'review' | 'install') {
    if (active.current || disabled || (nextPhase === 'review' ? !canReview : !canInstall)) return
    const controller = new AbortController()
    active.current = controller
    onBusyChange(true)
    setPhase(nextPhase)
    setNotice(null)
    let installed = 0
    let restart = false
    const queue = [...items]
    const update = (index: number, patch: Partial<JarUploadItem>) => {
      queue[index] = { ...queue[index]!, ...patch }
      setItems([...queue])
    }
    try {
      for (let index = 0; index < queue.length; index += 1) {
        if (controller.signal.aborted) break
        const current = queue[index]!
        if (current.status !== 'waiting') continue
        if (nextPhase === 'review' && current.preview) continue
        update(index, { status: nextPhase === 'review' ? 'checking' : 'uploading', progress: 0, error: null, transfer: undefined })
        const progress = (percent: number, transfer?: TransferDetail) => update(index, { progress: percent, transfer })
        try {
          if (nextPhase === 'review') {
            const preview = await previewServerJar(target, current.file, controller.signal, progress)
            if (typeof target !== 'string') {
              if (controller.signal.aborted) {
                discardPreparedServerJar(target, preview.token)
                update(index, { status: 'skipped' })
                continue
              }
              staged.current.add(preview.token)
            }
            update(index, { status: 'waiting', preview })
          } else if (current.preview) {
            const result = await installServerJar(target, current.file, current.preview.token,
              current.decision ?? 'add', controller.signal, progress)
            staged.current.delete(current.preview.token)
            installed += 1
            restart ||= result.restartRequired
            update(index, { status: 'installed' })
          }
        } catch (issue) {
          if (!controller.signal.aborted && current.preview && issue instanceof ApiRequestError && issue.code === 'JAR_NOT_TRUSTED_ON_NODE') {
            update(index, { status: 'waiting', error: 'Approve this SHA-256 on the node before installing. Then retry installation.' })
          } else {
            discard(current.preview?.token)
            if (controller.signal.aborted && nextPhase === 'review') update(index, { status: 'skipped' })
            else update(index, { status: 'error', error: controller.signal.aborted
              ? 'The upload was cancelled. Refresh the JAR inventory to check whether the active file was installed.'
              : apiErrorMessage(issue, 'The mod upload could not be completed.') })
          }
        }
      }
      if (controller.signal.aborted) {
        discardAll()
        setItems(queue.map((item) => item.status === 'waiting' ? { ...item, status: 'skipped' } : item))
      }
      if (installed) setNotice(restart
        ? 'JAR files installed. Restart required before the changes take effect.'
        : 'JAR files installed. Changes take effect the next time the server starts.')
    } finally {
      active.current = null
      setPhase(null)
      onBusyChange(false)
      if (nextPhase === 'install') onComplete()
    }
  }

  function cancelBatch() {
    if (active.current) { active.current.abort(); return }
    discardAll()
    setItems((list) => list.map((item) => item.status === 'waiting' ? { ...item, status: 'skipped' } : item))
    if (inputRef.current) inputRef.current.value = ''
  }

  return <div className="local-mod-upload">
    <label className="local-mod-file-picker"><Upload size={16} /><span>{t('Choose JARs to install')}</span>
      <input ref={inputRef} name="mod-file" aria-label={t('Choose mod or plugin JAR')} type="file" accept=".jar,application/java-archive"
        multiple disabled={disabled || phase !== null} onChange={(event) => {
          discardAll()
          const prepared = prepareJarSelection(Array.from(event.target.files ?? []))
          setItems(prepared.items)
          setSelectionError(prepared.error)
          setNotice(null)
          event.target.value = ''
        }} />
    </label>
    <small>{t('Up to 12 JARs per batch and 128 MiB per file. Existing JARs are never replaced by default.')}</small>
    {typeof target !== 'string' && <small>{t('The node operator must approve a JAR’s SHA-256 before it can be installed.')} {t('Add the independently verified digest to')} <code data-no-translate>$MMS_AGENT_STATE_DIR/runtime/trusted-jars.sha256</code> (0600).</small>}
    {selectionError && <p className="local-inline-error jar-batch-selection" role="alert">{t(selectionError)}</p>}
    {items.length > 0 && <>
      <ol className="jar-batch-list" aria-label={t('Selected JAR files')}>
        {items.map((item, index) => {
          const conflict = existingJarConflict(item, inventory)
          const ids = competingJarIds(item, items)
          const idConflicts = item.preview?.modIdConflicts ?? []
          return <li className="jar-batch-item" key={`${index}:${item.file.name}`}>
            <div className="jar-batch-row">
              <strong data-no-translate>{item.file.name}</strong>
              <small data-no-translate>{(item.file.size / 1048576).toFixed(2)} MiB</small>
              <span className="jar-batch-status" aria-live="polite">{t(labels[item.status])}</span>
            </div>
            {conflict && item.status === 'waiting' && <p className="jar-batch-warning">{t('Filename already exists')}: <span data-no-translate>{conflict.fileName}</span> ({t(conflict.state)})</p>}
            {item.status === 'waiting' && (idConflicts.length > 0 || ids.length > 0) && <p className="jar-batch-warning">{t('The same mod or plugin ID is used by another JAR')}: <span data-no-translate>{[...idConflicts.map((match) => match.fileName), ...ids].join(', ')}</span>. {t('Skip the conflicting JAR to continue. No other file will be replaced.')}</p>}
            {item.status === 'waiting' && item.preview?.sha256 && <div className="jar-stage-digest"><code className="jar-stage-hash" data-no-translate>SHA-256 {item.preview.sha256}</code>
              <Button icon={Copy} kind="quiet" onClick={() => {
                if (!navigator.clipboard?.writeText) { setNotice('Select and copy the SHA-256 shown above.'); return }
                void navigator.clipboard.writeText(item.preview!.sha256!).then(() => setNotice('SHA-256 copied.'), () => setNotice('Select and copy the SHA-256 shown above.'))
              }}>{t('Copy SHA-256')}</Button>
            </div>}
            {item.error && <p className="local-inline-error" role="alert">{t(item.error)}</p>}
            {(item.status === 'checking' || item.status === 'uploading') && <>
              <progress aria-label={t('JAR upload progress')} max="100" value={item.progress} />
              {item.transfer && <small>{t(item.transfer.phase === 'hashing' ? 'Checking file hash' : item.transfer.phase === 'reconnecting' ? 'Waiting to resume transfer' : item.transfer.phase === 'checking' ? 'Verifying transfer' : 'Uploading files')}{item.transfer.bytesPerSecond !== undefined && <> · <span data-no-translate>{formatRate(item.transfer.bytesPerSecond)}</span></>}</small>}
            </>}
            {item.status === 'waiting' && phase === null && <div className="jar-batch-actions">
              {item.preview?.conflict && !idConflicts.length && !ids.length && <Button
                kind={item.decision === 'replace' ? 'primary' : 'quiet'} aria-pressed={item.decision === 'replace'} disabled={disabled || !allowReplace}
                onClick={() => setItems((list) => list.map((entry, at) => at === index ? { ...entry, decision: entry.decision ? null : 'replace' } : entry))}
              >{t('Replace')}</Button>}
              <Button kind="quiet" disabled={disabled} onClick={() => {
                discard(item.preview?.token)
                setItems((list) => list.map((entry, at) => at === index ? { ...entry, decision: null, status: 'skipped' } : entry))
              }}>{t('Skip')}</Button>
            </div>}
          </li>
        })}
      </ol>
      <small>{t('Review checks JAR metadata without installing files. Installation starts only after you confirm.')}</small>
      <div className="jar-batch-buttons">
        {canReview && <Button kind="quiet" disabled={disabled || phase !== null} onClick={() => void run('review')}>{t('Review JARs')}</Button>}
        <Button kind="primary" icon={Upload} disabled={disabled || phase !== null || !canInstall} onClick={() => void run('install')}>
          {t(items.length === 1 ? 'Upload JAR' : 'Upload JARs')}
        </Button>
        {(phase !== null || items.some((item) => item.status === 'waiting')) && <Button kind="quiet" onClick={cancelBatch}>{t('Cancel')}</Button>}
      </div>
    </>}
    {notice && <p className="local-saved-note jar-batch-selection" role="status"><Check size={15} />{t(notice)}</p>}
  </div>
}
