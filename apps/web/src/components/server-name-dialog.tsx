import { useId, useState, type FormEvent } from 'react'
import { Check, PencilLine, RefreshCw } from 'lucide-react'
import { Button } from './ui'
import { currentLocale, translateText } from '../i18n/catalog'

export function ServerNameDialog({ name, save, close }: {
  name: string; save: (name: string) => Promise<void>; close: () => void
}) {
  const title = useId()
  const [draft, setDraft] = useState(name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const t = (text: string) => translateText(text, currentLocale())
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (saving || !draft.trim() || draft.trim() === name) return
    setSaving(true); setError(null)
    try { await save(draft.trim()); close() }
    catch (issue) { setError(issue instanceof Error ? issue.message : t('The server name could not be saved.')) }
    finally { setSaving(false) }
  }
  return <div className="local-file-dialog-backdrop" onMouseDown={(e) => { if (!saving && e.target === e.currentTarget) close() }}>
    <section className="local-file-dialog server-name-dialog" role="dialog" aria-modal="true" aria-labelledby={title} onKeyDown={(e) => { if (e.key === 'Escape' && !saving) close() }}>
      <div className="local-file-dialog-heading"><span className="local-backup-icon"><PencilLine size={16} /></span><div><h3 id={title}>{t('Edit server name')}</h3><p>{t('Only the display name changes.')}</p></div></div>
      <form onSubmit={(e) => void submit(e)}>
        <label className="server-name-field">{t('Server name')}<input autoFocus required maxLength={60} value={draft} onChange={(e) => setDraft(e.target.value)} /></label>
        {error && <div className="local-inline-error" role="alert">{error}</div>}
        <div className="local-file-dialog-actions"><Button type="button" disabled={saving} onClick={close}>{t('Cancel')}</Button><Button kind="primary" icon={saving ? RefreshCw : Check} disabled={saving || !draft.trim() || draft.trim() === name}>{saving ? t('Saving…') : t('Save name')}</Button></div>
      </form>
    </section>
  </div>
}
