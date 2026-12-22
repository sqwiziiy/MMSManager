import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, ChevronDown, ChevronRight, LockKeyhole, RefreshCw, Shield } from 'lucide-react'
import { OPERATION_CATALOG, OPERATION_PROFILES, operationPrerequisites, type OperationId } from '@mmsmanager/shared'
import { ApiRequestError } from '../api/client'
import { readDelegation, readSelfDelegation, saveDelegation, type DelegationAccount, type DelegationPolicy, type DelegationSelf } from '../api/delegation'
import { useRemoteText } from '../lib/use-remote-servers'
import { currentLocale } from '../i18n/catalog'
import { FileAccessEditor } from './file-access-editor'
import { Badge, Button, Card, SectionHeading } from './ui'

type Label = readonly [string, string]
const profileLabels: Record<string, Label> = {
  Viewer: ['Viewer', 'Наблюдатель'], Operator: ['Operator', 'Оператор'], Moderator: ['Moderator', 'Модератор'],
  Developer: ['Developer', 'Разработчик'], 'Server Manager': ['Server Manager', 'Управляющий сервером'], Custom: ['Custom', 'Выборочно'],
}
const categoryLabels: Record<string, Label> = {
  general: ['General', 'Общие'], process: ['Process control', 'Управление процессом'],
  console: ['Console and logs', 'Консоль и журналы'], players: ['Players', 'Игроки'],
  files: ['Files', 'Файлы'], configuration: ['Configuration', 'Конфигурация'], config: ['Configuration', 'Конфигурация'],
  extensions: ['Mods and plugins', 'Моды и плагины'], mods: ['Mods and plugins', 'Моды и плагины'],
  software: ['Server software', 'Серверное ПО'], worlds: ['Worlds', 'Миры'], backups: ['Backups', 'Резервные копии'],
  automation: ['Automation', 'Расписание'], danger: ['Dangerous operations', 'Опасные операции'],
  lifecycle: ['Dangerous operations', 'Опасные операции'],
}

const order = (ids: Iterable<OperationId>): OperationId[] => [...new Set(ids)].sort()
function same(a: OperationId[], b: OperationId[]) { return order(a).join(',') === order(b).join(',') }

type Props = {
  server: { id: string; name: string; managed: boolean; source: string }
  node?: string
  isAdmin: boolean
  preferredUser?: string | null
  fallback: React.ReactNode
}
export function GranularAccess({ server, node, isAdmin, preferredUser, fallback }: Props) {
  const t = useRemoteText()
  const [policy, setPolicy] = useState<DelegationPolicy | null>(null)
  const [self, setSelf] = useState<DelegationSelf | null>(null)
  const [legacy, setLegacy] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const [selection, setSelection] = useState<OperationId[]>([])
  const [trusted, setTrusted] = useState(false)
  const [query, setQuery] = useState('')
  const [openGroups, setOpenGroups] = useState<string[]>(['general'])
  const [showAll, setShowAll] = useState(false)
  const [profile, setProfile] = useState('Custom')
  const [state, setState] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'error' | 'conflict'>('loading')
  const locale = currentLocale()
  const populate = useCallback((data: DelegationPolicy) => {
    setPolicy(data)
    setSelectedId(id => data.users.some(u => u.role === 'member' && u.userId === id)
      ? id : data.users.find(u => u.role === 'member' && u.userId === preferredUser)?.userId
        ?? data.users.find(u => u.role === 'member' && u.enabled)?.userId ?? '')
  }, [preferredUser])
  const load = useCallback(async (signal?: AbortSignal, refresh = false) => {
    if (!refresh) setState('loading')
    try {
      if (isAdmin) {
        const data = await readDelegation(server.id, node, signal)
        if (!signal?.aborted) populate(data)
      } else {
        const result = await readSelfDelegation(server.id, node, signal)
        if (!signal?.aborted) setSelf(result)
      }
      if (!signal?.aborted) { setLegacy(false); setState('ready') }
    } catch (issue) {
      if (signal?.aborted) return
      if (issue instanceof ApiRequestError && issue.status === 404 && !refresh) setLegacy(true)
      if (!isAdmin) setSelf(null)
      setState('error')
    }
  }, [isAdmin, node, populate, server.id])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])
  useEffect(() => {
    if (isAdmin || legacy) return
    const controller = new AbortController()
    const refresh = () => { if (!document.hidden) void load(controller.signal, true) }
    const timer = window.setInterval(refresh, 6000)
    window.addEventListener('focus', refresh)
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [isAdmin, legacy, load])

  const selected = policy?.users.find(u => u.userId === selectedId)
  useEffect(() => {
    setSelection(order(selected?.permissions ?? []))
    setTrusted(selected?.trusted ?? false)
    setProfile('Custom')
  }, [selected])

  const supported = useMemo(() => new Set(policy?.supported ?? self?.supported ?? []), [policy, self])
  const effective = isAdmin ? selected?.permissions ?? [] : self?.permissions ?? []
  const supportedSelection = selection.filter(id => supported.has(id))
  const dirty = Boolean(selected && (!same(selected.permissions, selection) || trusted !== selected.trusted))
  const allRisky = OPERATION_CATALOG.filter(row => row.risk === 'trusted')
  const highRisk = allRisky.some(row => selection.includes(row.id) && !selected?.permissions.includes(row.id))
  const confirmRisk = highRisk || Boolean(trusted && !selected?.trusted)
  const label = (row: typeof OPERATION_CATALOG[number]) => locale === 'ru' ? row.ru : row.label
  const category = (key: string) => {
    const pair = categoryLabels[key]
    return pair ? t(...pair) : key
  }
  const needle = query.trim().toLocaleLowerCase(locale)
  const categories = [...new Set(OPERATION_CATALOG.map(row => row.category))]
  function modify(next: (old: OperationId[]) => OperationId[]) {
    setSelection(old => order(next(old)))
    setProfile('Custom')
    if (state !== 'saving') setState('ready')
  }
  function applyProfile(name: string) {
    if (!Object.hasOwn(OPERATION_PROFILES, name)) return
    if (name !== 'Custom') {
      const proposed = OPERATION_PROFILES[name as keyof typeof OPERATION_PROFILES] as readonly OperationId[]
      const next = proposed.filter(id => supported.has(id) && !allRisky.some(row => row.id === id))
      setSelection(order(next))
      setOpenGroups([...new Set(['general', ...OPERATION_CATALOG.filter(row => next.includes(row.id)).map(row => row.category)])])
      setTrusted(false)
    }
    setProfile(name)
    setState('ready')
  }
  async function save(account: DelegationAccount) {
    if (!policy || !account.enabled || !dirty || state === 'saving') return
    const confirmation = confirmRisk && trusted ? t(
      'Confirm these high-risk rights only for a trusted operator on this server. Third-party code can access what the shared system account can access. Save the changes?',
      'Подтверждай эти опасные права только для доверенного оператора этого сервера. Сторонний код может получить доступ ко всему, что доступно общей системной учётной записи. Сохранить изменения?',
    ) : t('Save access changes? Revocations take effect immediately.', 'Сохранить изменения? Отзыв доступа вступает в силу сразу.')
    if (!window.confirm(confirmation)) return
    setState('saving')
    try {
      populate(await saveDelegation(server.id, node, {
        userId: account.userId, permissions: selection, trusted, revision: policy.revision,
        confirmRisk: confirmRisk && trusted,
      }))
      setState('saved')
    } catch (issue) {
      if (issue instanceof ApiRequestError && issue.status === 409) { await load(); setState('conflict') }
      else setState('error')
    }
  }
  if (legacy) return fallback
  const busy = state === 'loading' || state === 'saving'
  const needsView = selection.some(id => id !== 'server.view') && !selection.includes('server.view')
  const missing = order([
    ...(needsView ? ['server.view' as const] : []),
    ...supportedSelection.flatMap(id => (operationPrerequisites[id] ?? []).filter(dependency =>
      !selection.includes(dependency) &&
      (!selected?.permissions.includes(id) || selected.permissions.includes(dependency)))),
  ])
  const missingLabels = missing.map(id => {
    const row = OPERATION_CATALOG.find(item => item.id === id)
    return row ? label(row) : id
  }).join(', ')
  const fileListId = OPERATION_CATALOG.find(row => row.id === 'files.view')?.id
  return <div className="local-access-layout access-control-layout granular-access" data-testid="granular-access">
    <Card className="local-access-card">
      <div className="local-access-heading"><span><Shield size={19} /></span><div>
        <div className="card-kicker">{t('Server access', 'Доступ к серверу')}</div><h3 data-no-translate>{server.name}</h3>
        <p>{t('Each action is granted separately on this server.', 'Каждое действие разрешается отдельно для этого сервера.')}</p>
      </div><Badge tone={isAdmin ? 'good' : 'neutral'}>{isAdmin ? t('Administrator', 'Администратор') : t('Member', 'Участник')}</Badge></div>
      {state === 'loading' && <p role="status">{t('Loading permissions…', 'Загрузка прав…')}</p>}
      {state === 'saved' && <div role="status" className="local-saved-note"><Check size={15} />{t('Permissions saved and active immediately.', 'Права сохранены и действуют сразу.')}</div>}
      {state === 'error' && <div role="alert" className="local-inline-error">{t('The server policy is unavailable or the change was rejected.', 'Политика сервера недоступна или изменение отклонено.')}</div>}
      {state === 'conflict' && <div role="alert" className="local-inline-error">{t('The policy changed. Review the current permissions and try again.', 'Права изменились. Проверьте текущий набор прав и повторите.')}</div>}
      {isAdmin ? <div className="access-editor-toolbar">
        <label><span>{t('Member account', 'Учётная запись участника')}</span><select value={selectedId} disabled={busy} onChange={event => { setSelectedId(event.target.value); setState('ready') }}>
          <option value="">{t('Choose a Member', 'Выбрать участника')}</option>
          {policy?.users.filter(user => user.role === 'member').map(user => <option key={user.userId} value={user.userId} disabled={!user.enabled}>{user.displayName} · @{user.username}</option>)}
        </select></label>
        {selected && <label><span>{t('Permission profile', 'Профиль прав')}</span><select value={profile} disabled={busy} onChange={event => applyProfile(event.target.value)}>
          {Object.keys(profileLabels).map(name => <option value={name} key={name}>{t(...profileLabels[name]!)}</option>)}
        </select></label>}
        <Button type="button" disabled={busy} icon={RefreshCw} onClick={() => void load()}>{t('Refresh', 'Обновить')}</Button>
      </div> : <SectionHeading title={t('Your server permissions', 'Ваши права на сервер')} description={t('Only current effective permissions are marked as granted.', 'Отмечены только действующие права.')} />}
      {(isAdmin ? Boolean(selected) : Boolean(self)) && <>
        <div className="granular-tools"><label className="granular-search"><span>{t('Search permissions', 'Поиск прав')}</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t('Example: backups', 'Например: копии')} /></label>
          {isAdmin ? <Button type="button" onClick={() => setOpenGroups(openGroups.length === categories.length ? ['general'] : categories)}>{openGroups.length === categories.length ? t('Collapse categories', 'Свернуть категории') : t('Expand categories', 'Раскрыть категории')}</Button>
            : <Button type="button" aria-pressed={showAll} onClick={() => setShowAll(value => !value)}>{showAll ? t('Only granted', 'Только выданные') : t('Show all actions', 'Все действия')}</Button>}
        </div>
        {isAdmin && allRisky.some(row => supported.has(row.id)) && <label className="access-admin-only granular-warning">
          <AlertTriangle size={17} /><input type="checkbox" checked={trusted} disabled={busy} onChange={event => {
            const next = event.target.checked
            setTrusted(next)
            if (!next) modify(current => current.filter(id => !allRisky.some(row => row.id === id)))
          }} /><span><strong>{t('Trusted operator for this server', 'Доверенный оператор этого сервера')}</strong>
          <small>{t('Enables explicit high-risk grants only. Profiles and bulk selection never grant them.', 'Позволяет выдать опасные права по одному. Профили и массовый выбор их не выдают.')}</small></span>
        </label>}
        {needle && !OPERATION_CATALOG.some(row => [label(row), row.id, category(row.category)].some(value => value.toLocaleLowerCase(locale).includes(needle))) &&
          <p role="status">{t('No matching permissions.', 'Нет подходящих прав.')}</p>}
        <div className="access-permission-groups access-self-groups">
          {categories.map(group => {
            const all = OPERATION_CATALOG.filter(row => row.category === group)
            const rows = all.filter(row => (isAdmin || showAll || supported.has(row.id) && effective.includes(row.id)) && (!needle || [label(row), row.id, category(group)].some(v => v.toLocaleLowerCase(locale).includes(needle))))
            if (!rows.length) return null
            const open = !isAdmin || Boolean(needle) || openGroups.includes(group)
            const selectedCount = all.filter(row => (isAdmin ? selection : effective).includes(row.id)).length
            return <fieldset className="access-permission-group" key={group} disabled={busy}><legend>
              {isAdmin ? <button className="granular-group-heading" type="button" aria-expanded={open} onClick={() => {
                if (!needle) setOpenGroups(old => open ? old.filter(item => item !== group) : [...old, group])
              }}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{category(group)} <Badge>{selectedCount}</Badge></button> : category(group)}
              </legend>
              {open && isAdmin && <div className="granular-group-actions">
                <button type="button" onClick={() => modify(old => [...old, ...all.filter(r => r.risk === 'normal' && supported.has(r.id)).map(r => r.id)])}>{t('Select standard', 'Выбрать обычные')}</button>
                <button type="button" onClick={() => modify(old => old.filter(id => !all.some(r => r.id === id)))}>{t('Clear category', 'Снять всю категорию')}</button>
              </div>}
              {open && rows.map(row => {
                const active = supported.has(row.id)
                const checked = (isAdmin ? selection : effective).includes(row.id)
                return isAdmin ? <label className="access-permission-row" key={row.id}>
                  <input type="checkbox" checked={checked} disabled={(!active || (row.risk === 'trusted' && !trusted)) && !checked} onChange={event => {
                    const value = event.target.checked
                    modify(old => value ? [...old, row.id] : old.filter(id => id !== row.id))
                  }} />
                  <span><strong>{label(row)}</strong>
                    {!active ? <small>{t('Not supported by this provider', 'Не поддерживается провайдером')}</small> :
                      row.risk === 'trusted' && <small>{t('High risk · explicit confirmation', 'Высокий риск · отдельное подтверждение')}</small>}
                  </span>
                </label> : <div className="access-permission-row self" key={row.id}>
                  <span className={`access-permission-state ${active && checked ? 'granted' : ''}`}>{active && checked ? <Check size={13} /> : <LockKeyhole size={13} />}</span>
                  <span><strong>{label(row)}</strong></span><Badge tone={active && checked ? 'good' : 'neutral'}>{!active ? t('Unavailable', 'Недоступно') : checked ? t('Granted', 'Выдано') : t('Not granted', 'Не выдано')}</Badge>
                </div>
              })}
            </fieldset>
          })}
        </div>
        {isAdmin && selected && <div className="access-save-row">
          <span>{missing.length ? t('Also select: ', 'Выбери отдельно: ') + missingLabels :
            t(`${supportedSelection.length} selected actions`, `Выбрано действий: ${supportedSelection.length}`)}</span>
          <Button type="button" kind="primary" icon={Check} disabled={!dirty || busy || missing.length > 0 || highRisk && !trusted} onClick={() => void save(selected)}>{t('Save permissions', 'Сохранить права')}</Button>
        </div>}
      </>}
    </Card>
    {isAdmin && !node && server.managed && server.source === 'created' && selected?.enabled && fileListId && <FileAccessEditor key={selected.userId} serverId={server.id} userId={selected.userId} viewFiles={selected.permissions.includes(fileListId)} />}
    <Card className="local-access-summary">
      <SectionHeading title={t('Access rules', 'Правила доступа')} description={t('Server permissions do not grant panel administration.', 'Права сервера не дают доступ к управлению панелью.')} />
      <div><span>{t('Grants are scoped to this server and provider.', 'Права действуют только для этого сервера и провайдера.')}</span></div>
      <div><span>{t('Profiles can be adjusted permission by permission.', 'После выбора профиля каждое право можно изменить отдельно.')}</span></div>
      <div><span>{t('Shared system accounts are not a security boundary for executable content.', 'Общая системная учётная запись не изолирует исполняемый контент.')}</span><Badge tone="warn">{t('High risk', 'Высокий риск')}</Badge></div>
    </Card>
  </div>
}
