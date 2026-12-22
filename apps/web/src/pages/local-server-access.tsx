import { currentLocale } from '../i18n/catalog'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, LockKeyhole, RefreshCw, Shield, Users } from 'lucide-react'
import type { LocalServerSummary, ServerAccessPermissions } from '@mmsmanager/shared'
import { getRemoteAccess, putRemoteAccess, type RemotePermission, type WorkspaceAccessUser, type WorkspacePermissions } from '../api/remote-access'
import { useSearchParams } from 'react-router-dom'
import { ApiRequestError } from '../api/client'
import { useRemoteText } from '../lib/use-remote-servers'
import { getServerAccessUsers, updateServerAccess } from '../api/servers'
import { translateText } from '../i18n/catalog'
import { Badge, Button, Card, SectionHeading } from '../components/ui'
import { FileAccessEditor } from '../components/file-access-editor'
import { GranularAccess } from '../components/granular-access'

type AccessPermissionItem = { key: RemotePermission; label: string; description: string; adminOnly?: boolean;explicit?:boolean }
type AccessPermissionGroup = { title: string; permissions: AccessPermissionItem[] }
const accessGroups: AccessPermissionGroup[] = [
  { title: 'Server visibility', permissions: [{ key: 'viewServer', label: 'View overview and status', description: 'See this server in lists and inspect its status.' }] },
  { title: 'Console and logs', permissions: [
    { key: 'viewLogs', label: 'View console and process logs', description: 'Read live output and retained process sessions.' },
    { key: 'sendConsoleCommands', label: 'Unrestricted Minecraft console commands', description: 'Raw commands can bypass scoped permissions. Administrators only.', adminOnly: true },
  ] },
  { title: 'Server lifecycle', permissions: [
    { key: 'startServer', label: 'Start server', description: 'Start an eligible stopped managed server.' },
    { key: 'stopServer', label: 'Stop server', description: 'Gracefully stop a running panel-owned process.' },
    { key: 'restartServer', label: 'Restart server', description: 'Restart a running ready process; cannot start an offline server.' },
  ] },
  { title: 'Players', permissions: [
    { key: 'viewPlayers', label: 'View player names and events', description: 'Read the owned process player list and player history.' },
    { key: 'moderatePlayers', label: 'Moderate players', description: 'Submit fixed kick, ban, whitelist and operator commands.' },
  ] },
  { title: 'Mods and plugins', permissions: [
    { key: 'viewMods', label: 'View mod and plugin inventory', description: 'Read supported JAR metadata and status.' },
    { key: 'manageMods', label: 'Manage mod and plugin files', description: 'Executable artifacts require an Administrator.', adminOnly: true },
  ] },
  { title: 'Server files', permissions: [
    { key: 'viewFiles', label: 'View and download server files', description: 'Browse files, read supported text and download allowed items.' },
    { key: 'manageFiles', label: 'Change server files', description: 'File changes require an Administrator.', adminOnly: true },
  ] },
  { title: 'Properties', permissions: [
    { key: 'viewSettings', label: 'View server properties', description: 'Read supported settings; protected values remain hidden.' },
    { key: 'manageSettings', label: 'Edit server properties', description: 'Change supported settings with safety confirmations.' },
  ] },
  { title: 'Worlds', permissions: [{ key: 'viewWorlds', label: 'View world inventory', description: 'Inspect detected managed world folders.' }] },
  { title: 'Backups', permissions: [
    { key: 'viewBackups', label: 'View backup inventory', description: 'Read backup summaries. Archive contents require an Administrator.' },
    { key: 'createBackups', label: 'Create backups', description: 'Create a verified backup while the server is stopped.' },
  ] },
]
const accessDependencies: Partial<Record<RemotePermission, RemotePermission>> = {
  manageWorlds: 'viewWorlds', downloadBackups: 'viewBackups', manageAutomation: 'viewAutomation',
  moderatePlayers: 'viewPlayers', manageMods: 'viewMods', manageFiles: 'viewFiles', manageSettings: 'viewSettings', createBackups: 'viewBackups',
}

function accessText(value: string) { return translateText(value, currentLocale()) }
function applyPermissionChange(current: WorkspacePermissions, key: RemotePermission, checked: boolean, allAccessKeys: RemotePermission[]): WorkspacePermissions {
  const next = { ...current, [key]: checked }
  if (key === 'viewServer' && !checked) for (const field of allAccessKeys) next[field] = false
  const parent = accessDependencies[key]
  if (parent && checked) next[parent] = true
  if (checked && key !== 'viewServer') next.viewServer = true
  if (Object.values(accessDependencies).includes(key) && !checked) {
    for (const [dependent, dependency] of Object.entries(accessDependencies) as Array<[RemotePermission, RemotePermission]>) if (dependency === key) next[dependent] = false
  }
  return next
}

function AccessGroupCheckbox({ checked, mixed, disabled, label, onChange }: { checked: boolean; mixed: boolean; disabled: boolean; label: string; onChange: (checked: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => { if (ref.current) ref.current.indeterminate = mixed }, [mixed])
  return <input ref={ref} type="checkbox" aria-label={accessText(label)} aria-checked={mixed ? 'mixed' : checked} checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
}

function LegacyAccessPolicy({ server, isAdmin, selfPermissions, accessError, nodeId }: {
  server: Pick<LocalServerSummary, 'id' | 'name' | 'managed' | 'source'>; isAdmin: boolean; selfPermissions: WorkspacePermissions | null; accessError: string | null; nodeId?: string
}) {
  const t = useRemoteText()
  const [query]=useSearchParams()
  const member=nodeId?query.get('member'):null
  const groups = nodeId ? [...accessGroups.map(group=> ({
    ...group,permissions:group.permissions.filter(p=>p.key!=='manageMods')
      .map(p=>p.key==='viewFiles'?{...p,description:t('Read only the member-shared/ folder on this server.','Чтение только папки member-shared/ этого сервера.')}:p.key==='moderatePlayers'?{...p,description:t('Allow kick, ban and whitelist moderation. Operator privileges remain administrative.','Разрешить отключение игроков, блокировки и список доступа. Права оператора остаются административными.')}:p.key==='manageFiles'?{...p,explicit:true,adminOnly:false,label:t('Edit shared text files','Правка общих текстовых файлов'),description:t('Edit existing .txt files only inside member-shared/.','Правка только существующих .txt внутри member-shared/.')}:p)
      .concat(group.title==='Worlds'?[{key:'manageWorlds',label:t('Manage worlds','Управление мирами'),description:t('Manage this server’s worlds only; does not allow deleting the server.','Управление мирами только этого сервера, без права удаления сервера.')}]:group.title==='Backups'?[{key:'downloadBackups',explicit:true,label:t('Download complete archives','Скачивание полных архивов'),description:t('Archives can contain private game and configuration data. Grant only to trusted accounts.','Архивы могут содержать приватные игровые данные и настройки. Выдавайте право только доверенным пользователям.')}]:[]),

  })), {
    title:t('Statistics and automation','Статистика и расписание'),
    permissions:[
      {key:'viewStatistics' as const,label:t('View server statistics','Просмотр статистики сервера'),description:t('Read metrics and history for this server only.','Чтение метрик и истории только этого сервера.')},
      {key:'viewAutomation' as const,label:t('View automation','Просмотр расписания'),description:t('Read schedules and their results.','Чтение расписаний и результатов задач.')},
      {key:'manageAutomation' as const,adminOnly:true,label:t('Edit automation','Изменение расписания'),description:t('Create or edit scheduled actions within granted permissions.','Добавление и правка задач в пределах выданных прав.')},
    ],
  }] : accessGroups
  const allAccessKeys=groups.flatMap(g=>g.permissions.map(p=>p.key))
  const [users, setUsers] = useState<WorkspaceAccessUser[]>([])
  const [revision,setRevision]=useState<number|null>(null)
  const [selectedId, setSelectedId] = useState('')
  const [draft, setDraft] = useState<WorkspacePermissions | null>(null)
  const [loading, setLoading] = useState(isAdmin)
  const [saving, setSaving] = useState(false)
  const [accessMode, setAccessMode] = useState<'basic' | 'advanced'>('basic')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!isAdmin) { setLoading(false); return }
    setLoading(true)
    try {
      const policy = nodeId ? await getRemoteAccess(nodeId,server.id,signal) : null
      const result = policy?.users ?? await getServerAccessUsers(server.id, signal)
      if(signal?.aborted)return
      setRevision(policy?.revision??null)
      setUsers(result)
      setError(null)
      setSelectedId((current) => result.some((u)=>u.userId===member&&u.role==='member') ? member! : result.some((user) => user.userId === current) ? current : result.find((user) => user.role === 'member')?.userId ?? '')
    } catch (issue) {
      if (!(issue instanceof DOMException && issue.name === 'AbortError')) setError(accessText('Server access could not be loaded.'))
    } finally { setLoading(false) }
  }, [isAdmin, server.id, nodeId, member])
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort() }, [load])

  const selectedUser = users.find((user) => user.userId === selectedId) ?? null
  useEffect(() => { setDraft(selectedUser?.permissions ?? null) }, [selectedId, selectedUser?.permissions])
  useEffect(() => { setNotice(null) }, [selectedId])
  const dirty = Boolean(selectedUser && draft && JSON.stringify(selectedUser.permissions) !== JSON.stringify(draft))
  function changePermission(key: RemotePermission, checked: boolean) {
    setDraft((current) => current ? applyPermissionChange(current, key, checked,allAccessKeys) : current)
    setNotice(null)
  }
  function changePermissionGroup(group: AccessPermissionGroup, checked: boolean) {
    const keys = group.permissions.filter((item) => !item.adminOnly&&!item.explicit).map((item) => item.key)
    setDraft((current) => current ? keys.reduce((next, key) => applyPermissionChange(next, key, checked,allAccessKeys), current) : current)
    setNotice(null)
  }
  async function save() {
    if (!selectedUser || !draft || !dirty || !selectedUser.enabled) return
    if(nodeId && (revision===null || !window.confirm(t('Save access changes? Revocations take effect immediately.','Сохранить изменения? Отзыв доступа вступает в силу сразу.')))) return
    setSaving(true); setError(null); setNotice(null)
    try {
      const policy=nodeId ? await putRemoteAccess(nodeId,server.id,selectedUser.userId,draft,revision!) : null
      const updated=policy?.users ?? await updateServerAccess(server.id,selectedUser.userId,draft as ServerAccessPermissions)
      if(policy) setRevision(policy.revision)
      setUsers(updated)
      const savedUser = updated.find((user) => user.userId === selectedUser.userId)
      if (savedUser) setDraft(savedUser.permissions)
      setNotice(accessText('Permissions saved and active immediately.'))
    } catch (issue) {
      if (nodeId && issue instanceof ApiRequestError && issue.status===409) {
        await load()
        setError(t('The policy changed. Review the current permissions and try again.','Права изменились. Проверьте текущий набор прав и повторите.'))
      } else setError(accessText('Permissions could not be saved.'))
    }
    finally { setSaving(false) }
  }

  const visiblePermissions = selfPermissions ?? allAccessKeys.reduce((result, key) => ({ ...result, [key]: false }), {} as WorkspacePermissions)
  return <div className="local-access-layout access-control-layout">
    <Card className="local-access-card"><div className="local-access-heading"><span><Shield size={19} /></span><div><div className="card-kicker">{accessText('Server access')}</div><h3 data-no-translate>{server.name}</h3><p>{accessText(isAdmin ? 'Administrators have full access to this server.' : 'These are the permissions assigned to your account for this server.')}</p></div><Badge tone={isAdmin ? 'good' : 'neutral'}>{accessText(isAdmin ? 'Administrator' : 'Member')}</Badge></div>
      {accessError && <div className="local-inline-error" role="status">{accessText('Your current server access could not be refreshed.')}</div>}
      {error && <div className="local-inline-error" role="alert">{error}</div>}
      {notice && <div className="local-saved-note" role="status"><Check size={15} />{notice}</div>}
      {isAdmin ? <>
        <div className="access-editor-toolbar"><label><span>{accessText('Member account')}</span><select aria-label={accessText('Choose member account')} value={selectedId} disabled={loading || users.every((user) => user.role !== 'member')} onChange={(event) => { setSelectedId(event.target.value); setError(null); setNotice(null) }}><option value="">{accessText('Choose a Member')}</option>{users.filter((user) => user.role === 'member').map((user) => <option key={user.userId} value={user.userId} disabled={!user.enabled}>{user.displayName} · @{user.username}{user.enabled ? '' : ` · ${accessText('Disabled')}`}</option>)}</select></label><Button icon={RefreshCw} disabled={loading || saving} onClick={() => void load()}>{loading ? accessText('Loading…') : accessText('Refresh')}</Button></div>
        {loading ? <div className="local-files-empty"><span className="loading-pulse" />{accessText('Loading member permissions…')}</div>
          : !users.some((user) => user.role === 'member') ? <div className="local-files-empty"><Users size={20} /><strong>{accessText('No Member accounts')}</strong><span>{accessText('Create a Member account in Users before assigning server access.')}</span></div>
            : selectedUser && draft ? <>
              <div className="access-selected-user"><div><strong>{selectedUser.displayName}</strong><span>@{selectedUser.username}</span></div><Badge tone={selectedUser.enabled ? 'good' : 'warn'}>{accessText(selectedUser.enabled ? 'Enabled' : 'Disabled')}</Badge></div>
              <div className="access-mode-switch" role="group" aria-label={accessText('Permission detail')}><button type="button" aria-pressed={accessMode === 'basic'} onClick={() => setAccessMode('basic')}>{accessText('Basic')}</button><button type="button" aria-pressed={accessMode === 'advanced'} onClick={() => setAccessMode('advanced')}>{accessText('Advanced')}</button></div>
              <div className="access-permission-groups">{groups.map((group) => {
                const selectable = group.permissions.filter((item) => !item.adminOnly&&!item.explicit).map((item) => item.key)
                const count = selectable.filter((key) => draft[key]).length
                const all = selectable.length > 0 && count === selectable.length
                const mixed = count > 0 && !all
                const state = all ? 'All granted' : mixed ? 'Some granted' : 'None granted'
                return <fieldset key={group.title} className="access-permission-group" disabled={!selectedUser.enabled || saving}><legend>{accessText(group.title)}</legend>
                  {accessMode === 'basic' ? <label className="access-group-toggle"><AccessGroupCheckbox checked={all} mixed={mixed} disabled={!selectedUser.enabled || saving} label={group.title} onChange={(checked) => changePermissionGroup(group, checked)} /><span><strong>{accessText(group.title)}</strong><small>{accessText(state)}</small></span></label>
                    : group.permissions.map(({ key, label, description, adminOnly }) => adminOnly
                      ? <div className="access-permission-row access-admin-row" key={key}><LockKeyhole size={14} /><span><strong>{accessText(label)}</strong><small>{accessText(description)}</small></span><Badge tone="warn">{accessText('Administrator only')}</Badge></div>
                      : <label className="access-permission-row" key={key}><input type="checkbox" checked={draft[key]} disabled={!selectedUser.enabled || saving} onChange={(event) => changePermission(key, event.target.checked)} /><span><strong>{accessText(label)}</strong><small>{accessText(description)}</small></span></label>)}
                </fieldset>
              })}</div>
              {accessMode === 'basic' && <div className="access-admin-only"><LockKeyhole size={15} /><span>{accessText('Unrestricted console commands are Administrator-only because raw commands can bypass scoped permissions.')}</span></div>}
              <div className="access-admin-only"><LockKeyhole size={15} /><span>{accessText('Only Administrators can manage accounts, installations, runtime settings, schedules, backup restore and server deletion.')}</span></div>
              <div className="access-save-row"><span>{nodeId?t('Changes are recorded in the panel audit.','Изменения записываются в аудит панели.'):accessText('Changes are recorded in local audit history.')}</span><Button kind="primary" icon={saving ? RefreshCw : Check} disabled={!dirty || saving || !selectedUser.enabled} onClick={() => void save()}>{saving ? accessText('Saving…') : accessText('Save permissions')}</Button></div>
            </> : <div className="local-files-empty"><Users size={20} /><span>{accessText('Choose a Member account to review its access.')}</span></div>}
      </> : <>
        <SectionHeading title={accessText('Your server permissions')} description={accessText('Permission changes take effect immediately when an Administrator saves them.')} />
        <div className="access-permission-groups access-self-groups">{groups.map((group) => <section key={group.title} className="access-permission-group"><h4>{accessText(group.title)}</h4>{group.permissions.map(({ key, label, description, adminOnly }) => <div className="access-permission-row self" key={key}><span className={`access-permission-state ${visiblePermissions[key] ? 'granted' : ''}`}>{adminOnly ? <LockKeyhole size={13} /> : visiblePermissions[key] ? <Check size={14} /> : <LockKeyhole size={13} />}</span><span><strong>{accessText(label)}</strong><small>{accessText(description)}</small></span><Badge tone={adminOnly ? 'warn' : visiblePermissions[key] ? 'good' : 'neutral'}>{accessText(adminOnly ? 'Administrator only' : visiblePermissions[key] ? 'Granted' : 'Not granted')}</Badge></div>)}</section>)}</div>
        <div className="access-admin-only"><LockKeyhole size={15} /><span>{accessText('Only Administrators can manage accounts, installations, runtime settings, schedules, backup restore and server deletion.')}</span></div>
      </>}
    </Card>
    {isAdmin && !nodeId && server.managed && server.source === 'created' && selectedUser?.enabled && <FileAccessEditor key={selectedUser.userId} serverId={server.id} userId={selectedUser.userId} viewFiles={selectedUser.permissions.viewFiles} />}
    <Card className="local-access-summary"><SectionHeading title={accessText('Access rules')} description={accessText('Each account has its own permissions for this server.')} /><div><span>{accessText('Changes take effect as soon as they are saved.')}</span><Badge tone="good">{accessText('Immediate')}</Badge></div><div><span>{accessText('Members see only their own permissions.')}</span><Badge>{accessText('Private')}</Badge></div><div><span>{accessText(server.source === 'imported' ? 'Imported folders stay read only.' : 'Server management is available only for servers created by MMSManager.')}</span><Badge tone="warn">{accessText(server.source === 'imported' ? 'Read only' : 'Managed only')}</Badge></div></Card>
  </div>
}

export function LocalAccessPolicy(props: Parameters<typeof LegacyAccessPolicy>[0]) {
  const [query] = useSearchParams()
  return <GranularAccess
    key={[props.nodeId ?? 'local', props.server.id, props.isAdmin].join('/')}
    server={props.server}
    node={props.nodeId}
    isAdmin={props.isAdmin}
    preferredUser={query.get('member')}
    fallback={<LegacyAccessPolicy {...props} />}
  />
}
