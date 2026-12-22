import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, HardDrive, RefreshCw, Save } from 'lucide-react'
import { cleanHistory, previewHistoryCleanup, readHistoryStorage, saveHistoryStorage,
  type HistoryCleanupPreview, type HistorySettings, type HistoryStorage } from '../api/history-v2'
import { apiErrorMessage } from '../api/client'
import { formatBytes } from '../lib/format'
import { useUiPreferences } from '../i18n/locale-context'
import { Badge, Button, Field } from './ui'
import './history-v2.css'

export function HistoryStoragePanel() {
  const { language } = useUiPreferences()
  const t = (en: string, ru: string) => language === 'ru' ? ru : en
  const [storage, setStorage] = useState<HistoryStorage | null>(null)
  const [draft, setDraft] = useState<HistorySettings | null>(null)
  const [before, setBefore] = useState('')
  const [preview, setPreview] = useState<HistoryCleanupPreview | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'saved' | 'cleaned' | null>(null)
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const current = await readHistoryStorage(signal)
      if (!signal?.aborted) { setStorage(current); setDraft(current.settings); setError(null) }
    } catch (issue) { if (!signal?.aborted) setError(apiErrorMessage(issue, 'History storage is unavailable.')) }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh])
  function edit(value: Partial<HistorySettings>) {
    setDraft(current => current ? { ...current, ...value } : null)
    setPreview(null); setConfirmation('')
  }
  async function save() {
    if (!draft || busy) return
    setBusy(true); setError(null); setNotice(null); setPreview(null)
    try { const next = await saveHistoryStorage(draft); setStorage(next); setDraft(next.settings); setNotice('saved') }
    catch (issue) { setError(apiErrorMessage(issue, 'Could not save history settings.')) }
    finally { setBusy(false) }
  }
  async function previewCleanup() {
    if (!before || busy) return
    setBusy(true); setError(null); setPreview(null); setConfirmation(''); setNotice(null)
    try { setPreview(await previewHistoryCleanup(before)) }
    catch (issue) { setError(apiErrorMessage(issue, 'Could not preview history cleanup.')) }
    finally { setBusy(false) }
  }
  async function cleanup() {
    if (!preview || preview.before !== before || confirmation !== 'CLEAR HISTORY' || busy) return
    setBusy(true); setError(null); setNotice(null)
    const selection = preview
    setPreview(null); setConfirmation('')
    try { await cleanHistory(selection); await refresh(); setNotice('cleaned') }
    catch (issue) { setError(apiErrorMessage(issue, 'Could not clear history.')) }
    finally { setBusy(false) }
  }
  const fmt = new Intl.NumberFormat(language)
  const numbers = (rows: HistoryStorage['rows']) => <span>
    {fmt.format(rows.minute)} {t('min', 'мин')}, {fmt.format(rows.hour)} {t('h', 'ч')}, {fmt.format(rows.day)} {t('days', 'дн')}
  </span>
  return <div className="account-settings-form history-storage-v2" data-no-translate>
    {error && <p role="alert" className="local-inline-error">{error}</p>}
    {notice && <p role="status">{notice === 'saved' ? t('Retention settings saved.', 'Настройки хранения сохранены.') : t('Selected history was cleared.', 'Выбранная история очищена.')}</p>}
    {!storage || !draft ? <><p role="status">{t('History storage status is unavailable or still loading.', 'Данные о хранилище недоступны или загружаются.')}</p>
      {error && <Button icon={RefreshCw} onClick={() => void refresh()}>{t('Retry', 'Повторить')}</Button>}</> : <>
      <div className="settings-readonly-row"><div><strong>{t('Stored history', 'Хранимая история')}</strong><small>{numbers(storage.rows)}</small></div>
        <span><HardDrive size={14} /> {formatBytes(storage.historyBytes)}</span></div>
      <div className="settings-readonly-row"><div><strong>{t('SQLite size', 'Размер SQLite')}</strong><small>{t('The database also contains data that history cleanup never touches.', 'База также содержит данные, которые очистка истории не затрагивает.')}</small></div>
        <span>{formatBytes(storage.databaseBytes)}</span></div>
      {storage.quotaReached && <p role="alert"><AlertTriangle size={15} /> {t('History quota reached. Review retention before expecting more detailed history.', 'Квота истории исчерпана. Проверьте сроки хранения, прежде чем сохранять новые подробные записи.')}</p>}
      <form className="history-v2-controls" onSubmit={(event) => { event.preventDefault(); void save() }}>
        <Field label={t('Minute retention, days', 'Минутные записи, дней')}><input required type="number" min={3} max={365} step={1} value={draft.minuteDays} disabled={busy}
          onChange={event => edit({ minuteDays: Number(event.target.value) })} /></Field>
        <Field label={t('Hourly retention, days', 'Часовые записи, дней')}><input required type="number" min={draft.minuteDays} max={3650} step={1} value={draft.hourDays} disabled={busy}
          onChange={event => edit({ hourDays: Number(event.target.value) })} /></Field>
        <Field label={t('Daily retention, days', 'Дневные записи, дней')}><input required type="number" min={draft.hourDays} max={36500} step={1} value={draft.dayDays ?? ''} disabled={busy || draft.dayDays === null}
          onChange={event => edit({ dayDays: Number(event.target.value) })} /></Field>
        <label><input type="checkbox" checked={draft.dayDays === null} disabled={busy}
          onChange={event => edit({ dayDays: event.target.checked ? null : 3650 })} /> {t('Keep daily history indefinitely', 'Хранить дневную историю бессрочно')}</label>
        <Field label={t('History quota, MiB', 'Квота истории, МиБ')}><input required type="number" min={16} max={65536} step={1} value={draft.quotaMiB} disabled={busy}
          onChange={event => edit({ quotaMiB: Number(event.target.value) })} /></Field>
        <Button type="submit" kind="primary" icon={Save} disabled={busy}>{t('Save retention', 'Сохранить сроки хранения')}</Button>
      </form>
      <div className="settings-readonly-row"><div><strong>{t('Clean historical statistics', 'Очистить историческую статистику')}</strong><small>
        {t('Only historical measurements are selected. Worlds, backups, audit and recovery journals stay unchanged.',
          'Выбираются только исторические замеры. Миры, резервные копии, аудит и журналы восстановления сохраняются.')}</small></div></div>
      <div className="history-v2-controls">
        <Field label={t('Delete before (UTC)', 'Удалить до даты (UTC)')}><input type="date" value={before} disabled={busy}
          onChange={event => { setBefore(event.target.value); setPreview(null); setConfirmation('') }} /></Field>
        <Button disabled={!before || busy} onClick={() => void previewCleanup()}>{t('Preview cleanup', 'Предпросмотр очистки')}</Button>
      </div>
      {preview && <section className="history-v2-cleanup" aria-label={t('Cleanup preview', 'Предпросмотр очистки')}>
        <Badge tone="warn">{t('Rows selected before', 'Выбрано записей до')} {preview.before}</Badge>
        <p>{numbers(preview.rows)}</p>
        <p>{t(`Also selected: ${preview.legacyRows} legacy statistics rows and ${preview.outageRows} outage intervals.`, `Также выбрано: записей прежней статистики — ${preview.legacyRows}, интервалов недоступности — ${preview.outageRows}.`)}</p>
        <Field label={t('Type CLEAR HISTORY to confirm', 'Введите CLEAR HISTORY для подтверждения')}><input autoComplete="off" disabled={busy}
          value={confirmation} onChange={event => setConfirmation(event.target.value)} /></Field>
        <Button onClick={() => { setPreview(null); setConfirmation('') }} disabled={busy}>{t('Cancel', 'Отмена')}</Button>{' '}
        <Button kind="danger" disabled={busy || confirmation !== 'CLEAR HISTORY'} onClick={() => void cleanup()}>{t('Clear selected history', 'Очистить выбранную историю')}</Button>
      </section>}
    </>}
  </div>
}
