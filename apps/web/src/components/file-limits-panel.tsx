import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { LoaderCircle, Save } from 'lucide-react'
import { DEFAULT_FILE_LIMITS, FILE_LIMIT_HARD_CAPS, fileLimitsSchema, type FileLimits } from '@mmsmanager/shared'
import { apiRequest } from '../api/client'
import { translateText } from '../i18n/catalog'
import { Button, Field } from './ui'

const fields: Array<{ key: keyof FileLimits; label: string }> = [
  { key: 'textBytes', label: 'Text editing limit' },
  { key: 'downloadBytes', label: 'Individual download limit' },
  { key: 'uploadBytes', label: 'Per-file upload limit' },
  { key: 'batchBytes', label: 'Batch upload limit' },
]

export function FileLimitsPanel({ language }: { language: 'en' | 'ru' }) {
  const [values, setValues] = useState<FileLimits | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const tr = (value: string) => translateText(value, language)
  useEffect(() => {
    const controller = new AbortController()
    void apiRequest('/api/v1/admin/file-limits', fileLimitsSchema, { signal: controller.signal }).then(setValues).catch((error: unknown) => {
      if (!controller.signal.aborted) { setFailed(true); setMessage(error instanceof Error ? error.message : 'File limits are unavailable.') }
    })
    return () => controller.abort()
  }, [])
  async function save(event?: FormEvent<HTMLFormElement>, reset = false) {
    event?.preventDefault()
    if (!values) return
    const parsed = fileLimitsSchema.safeParse(reset ? DEFAULT_FILE_LIMITS : values)
    if (!parsed.success) { setFailed(true); setMessage(tr('The batch limit must be at least the per-file upload limit.')); return }
    setBusy(true); setMessage(''); setFailed(false)
    try {
      setValues(await apiRequest('/api/v1/admin/file-limits', fileLimitsSchema, { method: 'PATCH', body: JSON.stringify(parsed.data) }))
      setMessage(tr('File limits were saved.'))
    } catch (error) { setFailed(true); setMessage(error instanceof Error ? error.message : tr('File limits are unavailable.')) }
    finally { setBusy(false) }
  }
  return <form className="account-settings-form backup-settings-form" onSubmit={(event) => void save(event)}>
    {message && <p role={failed ? 'alert' : 'status'} className={failed ? 'local-inline-error' : 'local-saved-note'}>{message}</p>}
    {values ? <>
      <div className="appearance-grid">{fields.map(({ key, label }) => <Field key={key} label={tr(label)}>
        <input type="number" min={1} max={FILE_LIMIT_HARD_CAPS[key] / 1024} step="any" value={values[key] / 1024} onChange={(event) => setValues({ ...values, [key]: Math.round(Number(event.target.value) * 1024) })} />
        <small>KiB · 1–{(FILE_LIMIT_HARD_CAPS[key] / 1024).toLocaleString(language)}</small>
      </Field>)}</div>
      <div className="settings-footer"><span>{tr('Text is bounded in memory. Downloads stream from disk. Batch limits must cover one file.')}</span>
        <div><Button type="button" disabled={busy} onClick={() => void save(undefined, true)}>{tr('Reset to defaults')}</Button>
          <Button type="submit" kind="primary" icon={busy ? LoaderCircle : Save} disabled={busy}>{tr('Save file limits')}</Button></div></div>
    </> : !failed && <p role="status">{tr('Loading…')}</p>}
  </form>
}
