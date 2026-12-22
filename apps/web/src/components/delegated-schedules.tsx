import { useEffect, useState, type FormEvent } from 'react'
import { CalendarClock, RefreshCw, X } from 'lucide-react'
import type { OperationId } from '@mmsmanager/shared'
import { apiRequest } from '../api/client'
import { remoteServerPrefix } from '../api/remote-access'
import { useRemoteText } from '../lib/use-remote-servers'
import { Badge, Button, Card, Field, SectionHeading } from './ui'

const actions = ['create', 'edit', 'delete'] as const
const operations = ['process.start', 'process.stop', 'process.restart', 'backups.create'] as const
type Action = typeof actions[number]
type Operation = typeof operations[number]
type Proposal = { id: string; user: string; action: Action; operation: Operation; description: string; created: number }
const response = { parse(value: unknown): Proposal[] {
  const values = (value as { proposals?: unknown })?.proposals
  if (!Array.isArray(values) || values.length > 500) throw new TypeError('Invalid proposal list')
  return values.map(item => {
    const row = item as Partial<Proposal>
    if (!row || typeof row.id !== 'string' || typeof row.user !== 'string' ||
      !actions.includes(row.action as Action) || !operations.includes(row.operation as Operation) ||
      typeof row.description !== 'string' || typeof row.created !== 'number' || !Number.isFinite(row.created)) throw new TypeError('Invalid proposal')
    return row as Proposal
  })
} }
const ack = { parse(value: unknown): unknown { return value } }

export function DelegatedSchedules({ server, node, administrator, allowed }: {
  server: string; node?: string; administrator: boolean; allowed: (permission: OperationId) => boolean
}) {
  const t = useRemoteText()
  const path = (node ? remoteServerPrefix(node, server) : '/api/v1/admin/servers/' + encodeURIComponent(server)) + '/delegation/schedule-proposals'
  const [list, setList] = useState<Proposal[]>([])
  const [kind, setKind] = useState<Action>('create')
  const [operation, setOperation] = useState<Operation>('process.restart')
  const [description, setDescription] = useState('')
  const [notice, setNotice] = useState<'pending' | 'error' | null>(null)
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const permitted = actions.filter(action => allowed(`schedule.${action}`))
  const action = permitted.includes(kind) ? kind : permitted[0] ?? 'create'
  const supportedOperations = operations.filter(item => allowed(item))
  const target = supportedOperations.includes(operation) ? operation : supportedOperations[0]
  const names: Record<Action, string> = { create: t('Create a task','Создать задачу'), edit: t('Change a task','Изменить задачу'), delete: t('Remove a task','Удалить задачу') }
  const descriptions: Record<Operation, string> = {
    'process.start': t('Start server','Запуск сервера'), 'process.stop': t('Stop server','Остановка сервера'),
    'process.restart': t('Restart server','Перезапуск сервера'), 'backups.create': t('Create backup','Создание резервной копии'),
  }
  useEffect(() => {
    const controller = new AbortController()
    void apiRequest(path, response, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setList(data)
    }).catch(() => { if (!controller.signal.aborted) setList([]) })
    return () => controller.abort()
  }, [path, revision])
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !target || !permitted.includes(action) || !description.trim()) return
    setBusy(true);setNotice(null)
    try {
      await apiRequest(path, ack, {
        method: 'POST', body: JSON.stringify({ action, operation: target, description: description.trim() }),
      })
      setDescription('');setNotice('pending');setRevision(n => n+1)
    } catch { setNotice('error') } finally { setBusy(false) }
  }
  async function dismiss(id: string) {
    if (!administrator || busy || !window.confirm(t('Close the proposal? Existing tasks are not changed.', 'Закрыть предложение? Существующие задачи не изменятся.'))) return
    setBusy(true);setNotice(null)
    try {
      await apiRequest(path+'/'+encodeURIComponent(id), ack, { method: 'DELETE' })
      setRevision(n => n+1)
    } catch { setNotice('error') } finally { setBusy(false) }
  }
  return <Card className="local-properties-card">
    <SectionHeading title={t('Schedule proposals', 'Предложения по расписанию')}
      description={t('Proposals never execute. An administrator reviews them and enters any accepted task separately.', 'Предложения не выполняются автоматически. Администратор проверяет их и отдельно настраивает принятые задачи.')}
      action={<Button type="button" icon={RefreshCw} disabled={busy} onClick={() => setRevision(n => n+1)}>{t('Refresh', 'Обновить')}</Button>} />
    {notice === 'pending' && <p role="status">{t('Sent for administrator review.', 'Отправлено администратору на проверку.')}</p>}
    {notice === 'error' && <p role="alert">{t('The proposal could not be saved or closed.', 'Не удалось сохранить или закрыть предложение.')}</p>}
    {!administrator && permitted.length > 0 && !target && <p>{t('A matching server action must also be granted.', 'Также требуется право на действие, которое будет выполнять задача.')}</p>}
    {!administrator && permitted.length > 0 && target && <form className="granular-schedule-form" onSubmit={event => void submit(event)}>
      <Field label={t('Proposed change', 'Предлагаемое изменение')}><select value={action} onChange={event => setKind(event.target.value as Action)}>{permitted.map(item => <option key={item} value={item}>{names[item]}</option>)}</select></Field>
      <Field label={t('Task type', 'Тип задачи')}><select value={target} onChange={event => setOperation(event.target.value as Operation)}>{supportedOperations.map(item => <option key={item} value={item}>{descriptions[item]}</option>)}</select></Field>
      <Field label={t('When, which task, and why', 'Когда, какая задача и зачем')}><input maxLength={360} required value={description} onChange={event => setDescription(event.target.value)} /></Field>
      <Button icon={CalendarClock} kind="primary" disabled={busy || !description.trim()}>{t('Send proposal', 'Отправить предложение')}</Button>
    </form>}
    {!list.length && <p>{t('No pending proposals.', 'Нет предложений на рассмотрении.')}</p>}
    {list.map(row => <div key={row.id} className="access-selected-user granular-proposal">
      <div><strong>{names[row.action]} · {descriptions[row.operation]}</strong><span>{row.description}</span></div>
      <Badge>{t('Pending review', 'На рассмотрении')}</Badge>
      {administrator && <Button type="button" icon={X} disabled={busy} onClick={() => void dismiss(row.id)}>{t('Close proposal', 'Закрыть предложение')}</Button>}
    </div>)}
  </Card>
}
