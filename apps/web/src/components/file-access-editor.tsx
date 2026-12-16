import { useEffect, useState } from 'react'
import { Eye, LockKeyhole, Plus, RefreshCw, Shield, Trash2 } from 'lucide-react'
import {
  serverFileAccessSchema, serverFileAccessUpdateSchema, type FileAccessRule, type MemberFileOperation, type ServerFileAccess,
} from '@mmsmanager/shared'
import { apiRequest, ApiRequestError } from '../api/client'
import { currentLocale, translateText } from '../i18n/catalog'
import { Badge, Button, Card } from './ui'

const memberOperations: MemberFileOperation[] = ['list', 'read', 'download']
const operationLabels: Record<string, string> = { list: 'List folders', read: 'Read text', download: 'Download' }
const tr = (value: string) => translateText(value, currentLocale())
const endpoint = (serverId: string, userId: string) => `/api/v1/admin/servers/${encodeURIComponent(serverId)}/access/files/${encodeURIComponent(userId)}`

export function FileAccessEditor({ serverId, userId, viewFiles }: { serverId: string; userId: string; viewFiles: boolean }) {
  const [saved, setSaved] = useState<ServerFileAccess | null>(null)
  const [operations, setOperations] = useState<MemberFileOperation[]>([])
  const [rules, setRules] = useState<FileAccessRule[]>([])
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState(false)

  function adopt(value: ServerFileAccess) {
    setSaved(value); setOperations(value.operations); setRules(value.rules)
  }
  useEffect(() => {
    const controller = new AbortController()
    setBusy(true)
    void apiRequest(endpoint(serverId, userId), serverFileAccessSchema, { signal: controller.signal }).then(adopt)
      .catch((issue: unknown) => { if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : tr('File access could not be loaded.')) })
      .finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [serverId, userId])

  async function reload(preview = false) {
    setBusy(true); setError(null); setNotice(false)
    try {
      const value = await apiRequest(endpoint(serverId, userId) + '?path=' + encodeURIComponent(path), serverFileAccessSchema)
      if (preview) setSaved((current) => current ? { ...current, effective: value.effective } : value)
      else adopt(value)
    } catch (issue) { setError(issue instanceof Error ? issue.message : tr('File access could not be loaded.')) }
    finally { setBusy(false) }
  }
  async function save() {
    if (!saved) return
    setBusy(true); setError(null); setNotice(false)
    try {
      const input = serverFileAccessUpdateSchema.parse({ revision: saved.revision, operations, rules })
      const value = await apiRequest(endpoint(serverId, userId), serverFileAccessSchema, { method: 'PUT', body: JSON.stringify(input) })
      adopt(value); setPath(''); setNotice(true)
    } catch (issue) {
      setError(issue instanceof ApiRequestError && issue.code === 'FILE_ACCESS_CONFLICT' ? tr('File access changed. Reload before saving.') : issue instanceof Error ? issue.message : tr('File access could not be saved.'))
    } finally { setBusy(false) }
  }
  function changeRule(index: number, patch: Partial<FileAccessRule>) {
    setRules((current) => current.map((rule, position) => position === index ? { ...rule, ...patch } : rule))
    setNotice(false)
  }
  const dirty = Boolean(saved && (JSON.stringify(operations) !== JSON.stringify(saved.operations) || JSON.stringify(rules) !== JSON.stringify(saved.rules)))
  return <Card className="file-access-editor">
    <div className="file-access-heading"><Shield size={19} /><div><h3>{tr('Scoped file access')}</h3>
      <p>{tr('Grant operations and matching paths separately. Denied paths take precedence.')}</p></div></div>
    {!viewFiles && <p className="file-access-note">{tr('Enable server file viewing above before these rules can take effect.')}</p>}
    {saved && (saved.revoked.files || saved.revoked.mods) && <div className="file-access-note">
      <strong>{tr('Previous grants revoked')}</strong>
      <span>{[saved.revoked.files && tr('File changes'), saved.revoked.mods && tr('Mod changes')].filter(Boolean).join(' · ')}</span>
      <span>{tr('These grants were removed for safety and cannot be restored for Members.')}</span>
    </div>}
    {error && <div className="local-inline-error" role="alert">{error}</div>}
    {notice && <div className="local-saved-note" role="status">{tr('File access saved and active immediately.')}</div>}
    {!saved ? <p role="status">{busy ? tr('Loading…') : tr('File access is unavailable.')}</p> : <>
      <fieldset disabled={busy} className="file-access-operations"><legend>{tr('Operation grants')}</legend>
        {memberOperations.map((operation) => <label key={operation}><input type="checkbox" checked={operations.includes(operation)} onChange={(event) => {
          setOperations((current) => event.target.checked ? [...current, operation] : current.filter((item) => item !== operation)); setNotice(false)
        }} />{tr(operationLabels[operation]!)}</label>)}
      </fieldset>
      <div className="file-access-note"><LockKeyhole size={15} /><span>{tr('Server file changes remain Administrator-only. Mods and configuration can execute code on the host.')}</span></div>
      <fieldset className="file-access-rules" disabled={busy}><legend>{tr('Path rules')}</legend>
        <p>{tr('Use a relative path. An empty path with directory scope covers the server root.')}</p>
        {rules.map((rule, index) => <div className="file-access-rule" key={index}>
          <label>{tr('Operation')}<select value={rule.operation} onChange={(event) => changeRule(index, { operation: event.target.value as MemberFileOperation, ...(event.target.value === 'list' ? { scope: 'subtree' } : {}) })}>
            {memberOperations.map((operation) => <option key={operation} value={operation}>{tr(operationLabels[operation]!)}</option>)}
          </select></label>
          <label>{tr('Path')}<input value={rule.path} onChange={(event) => changeRule(index, { path: event.target.value })} placeholder={tr('Server root')} /></label>
          <label>{tr('Scope')}<select value={rule.scope} onChange={(event) => changeRule(index, { scope: event.target.value as FileAccessRule['scope'] })}>
            <option value="file" disabled={rule.operation === 'list'}>{tr('Exact file')}</option><option value="subtree">{tr('Directory and descendants')}</option>
          </select></label>
          <label>{tr('Effect')}<select value={rule.effect} onChange={(event) => changeRule(index, { effect: event.target.value as FileAccessRule['effect'] })}>
            <option value="allow">{tr('Allow')}</option><option value="deny">{tr('Deny')}</option>
          </select></label>
          <Button kind="quiet" icon={Trash2} type="button" aria-label={tr('Remove rule')} onClick={() => { setRules((current) => current.filter((_, position) => position !== index)); setNotice(false) }}>{tr('Remove')}</Button>
        </div>)}
        <Button type="button" icon={Plus} disabled={rules.length >= 100} onClick={() => { setRules((current) => [...current, { operation: 'list', path: '', scope: 'subtree', effect: 'allow' }]); setNotice(false) }}>{tr('Add path rule')}</Button>
      </fieldset>
      <div className="file-access-actions"><Button kind="primary" type="button" disabled={busy || !dirty} onClick={() => void save()}>{tr('Save file access')}</Button>
        <Button type="button" icon={RefreshCw} disabled={busy} onClick={() => { if (!dirty || window.confirm(tr('Discard unsaved edits?'))) void reload() }}>{tr('Reload')}</Button></div>
      <div className="file-access-preview"><h4><Eye size={16} />{tr('Effective saved access')}</h4>
        <small>{tr('Path policy preview. File types and filesystem checks also apply.')}</small>
        <label>{tr('Path')}<input value={path} onChange={(event) => setPath(event.target.value)} placeholder={tr('Server root')} /></label>
        <Button type="button" disabled={busy} onClick={() => void reload(true)}>{tr('Check access')}</Button>
        <div className="file-access-results">{saved.effective.map((item) => <div key={item.operation}>
          <strong>{tr(operationLabels[item.operation] ?? ({ edit: 'Edit', create: 'Create', upload: 'Upload', move: 'Move', rename: 'Rename', trash: 'Move to trash', restore: 'Restore' } as Record<string, string>)[item.operation] ?? item.operation)}</strong>
          <Badge tone={item.allowed ? 'good' : 'neutral'}>{tr(item.allowed ? 'Allowed' : 'Denied')}</Badge>
          <small>{tr(item.source === 'explicit' ? 'Explicit rule' : item.source === 'inherited' ? 'Inherited rule' : item.source === 'protected' ? 'Protected' : 'No matching rule')}{item.matchedPath !== null && <> · <span data-no-translate>{item.matchedPath || tr('Server root')}</span></>}{item.reason && <> · {tr(item.reason)}</>}</small>
        </div>)}</div>
      </div>
    </>}
  </Card>
}
