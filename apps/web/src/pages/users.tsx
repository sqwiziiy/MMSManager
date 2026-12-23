import { TourInvitation } from '../onboarding/invitation'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useRuntimeNodes,useRemoteText } from '../lib/use-remote-servers'
import type { FormEvent } from 'react'
import { AlertCircle, KeyRound, LoaderCircle, LockKeyhole, Plus, ShieldCheck, Trash2, UserRoundPlus, Users } from 'lucide-react'
import type { AdminUser, AuditRecord, UserRole } from '@mmsmanager/shared'
import { createAdminUser, deleteAdminUser, getAuditEvents, listAdminUsers, resetAdminUserPassword, updateAdminUser } from '../api/auth'
import { Badge, Button, Card, Field, PageHeading, SectionHeading } from '../components/ui'
import { useAuth } from '../state/use-auth'
import { currentLocale, translateText } from '../i18n/catalog'

import { AccountAvatar, NoticeBar, Dialog } from './account-ui'
import { requestMessage, auditActionLabel, shortDate } from './account-format'
import type { Notice } from './account-format'

export function UsersPage() {
  const auth = useAuth()
  const isAdmin = auth.snapshot?.user.role === 'administrator'
  const t=useRemoteText()
  const remote=useRuntimeNodes(isAdmin)
  const [accessUser,setAccessUser]=useState('')
  const [users, setUsers] = useState<AdminUser[]>([])
  const [audit, setAudit] = useState<AuditRecord[]>([])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null)
  const [toggleTarget, setToggleTarget] = useState<AdminUser | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const [userResult, auditResult] = await Promise.all([listAdminUsers(), getAuditEvents()])
      setUsers(userResult.users)
      setAudit(auditResult.events)
    } catch (error) {
      setNotice({ tone: 'error', message: requestMessage(error) })
    } finally { setLoading(false) }
  }

  useEffect(() => { if (isAdmin) void load(); else setLoading(false) }, [isAdmin])
  const visibleUsers = useMemo(() => users.filter((user) => `${user.username} ${user.displayName} ${user.role}`.toLowerCase().includes(search.toLowerCase())), [users, search])

  if (!isAdmin) return <div className="page-stack"><PageHeading title="Users" description="Workspace account administration." /><Card className="access-denied-card"><span><ShieldCheck size={19} /></span><div><h2>Administrator access required</h2><p>Members can view their own profile and explicitly permitted servers. User management is limited to administrators.</p></div></Card></div>

  const saveRole = async (user: AdminUser, role: UserRole) => {
    setSavingId(user.id)
    setNotice(null)
    try {
      await updateAdminUser(user.id, { role, enabled: user.enabled })
      setNotice({ tone: 'ok', message: `${user.displayName}'s role was updated. Active sessions were revoked.` })
      await load()
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setSavingId(null) }
  }

  const confirmToggle = async () => {
    if (!toggleTarget) return
    const target = toggleTarget
    setToggleTarget(null)
    setSavingId(target.id)
    setNotice(null)
    try {
      await updateAdminUser(target.id, { role: target.role, enabled: !target.enabled })
      setNotice({ tone: 'ok', message: `${target.displayName} was ${target.enabled ? 'disabled' : 'enabled'}.` })
      await load()
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setSavingId(null) }
  }

  return <div className="page-stack">
    <TourInvitation id="users" />
    {remote.nodes.some(node=>node.servers.length>0)&&<Card data-guide-target="user-grants" className="access-control-layout">
      <SectionHeading title={t('Remote server access','Доступ к удалённым серверам')} description={t('Choose a Member and open the policy of a specific node and server.','Выберите участника и откройте права для конкретного узла и сервера.')}/>
      <Field label={t('Member','Участник')}><select value={accessUser} onChange={(e)=>setAccessUser(e.target.value)}>
        <option value="">{t('Select a member','Выберите участника')}</option>
        {users.filter(user=>user.role==='member'&&user.enabled).map(user=><option key={user.id} value={user.id}>{user.displayName}</option>)}
      </select></Field>
      {accessUser&&<ul>{remote.nodes.flatMap(node=>node.servers.map(server=><li key={node.id+':'+server.id}>
        <Link className="text-link" to={'/servers/nodes/'+node.id+'/'+server.id+'/access?member='+encodeURIComponent(accessUser)} data-no-translate>{node.name} · {server.name}</Link>
      </li>))}</ul>}
    </Card>}

    <PageHeading tourTarget="user-directory" title="Users" description="Manage local workspace accounts, roles and access." actions={<Button kind="primary" icon={UserRoundPlus} onClick={() => setCreateOpen(true)}>Add user</Button>} />
    <NoticeBar notice={notice} />
    <Card className="data-table-card account-table-card">
      <div data-guide-target="user-account-heading" className="table-title-row"><div><h2>Accounts</h2></div><span className="table-count">{users.length} {users.length === 1 ? 'account' : 'accounts'}</span></div>
      <div className="account-toolbar"><label className="inline-search"><Users size={15} /><input aria-label="Search users" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find an account" /></label><span className="field-hint">Changes are recorded in the security audit.</span></div>
      {loading ? <div className="account-loading"><LoaderCircle className="auth-spinner" size={17} />Loading accounts</div> : users.length === 0 ? <div className="account-empty">No accounts are available.</div> : <>
        <div className="data-table account-users-table"><div className="data-table-head"><span>User</span><span>Role</span><span>Last sign in</span><span>Sessions</span><span>Access</span><span>Actions</span></div>
          {visibleUsers.map((user) => <div className="data-table-row account-user-row" key={user.id}>
            <span className="user-cell"><AccountAvatar name={user.displayName} fallback={user.username} url={user.avatarUrl} /><span><strong data-no-translate>{user.displayName}</strong><small data-no-translate>@{user.username}</small>{user.mustChangePassword && <Badge tone="warn">Password change required</Badge>}</span></span>
            <label className="sr-only" htmlFor={`role-${user.id}`}>Role for <span data-no-translate>{user.username}</span></label>
            <select id={`role-${user.id}`} className="account-role-select" value={user.role} disabled={savingId === user.id} onChange={(event) => void saveRole(user, event.target.value as UserRole)}><option value="administrator">Administrator</option><option value="member">Member</option></select>
            <span className="account-last-seen">{shortDate(user.lastLoginAt)}</span><span className="account-session-count">{user.activeSessionCount}</span>
            <Badge tone={user.enabled ? 'good' : 'neutral'}>{user.enabled ? 'Enabled' : 'Disabled'}</Badge>
            <span className="account-row-actions"><Button kind="quiet" icon={KeyRound} className="account-icon-action" title={translateText(`Reset password for ${user.username}`, currentLocale())} aria-label={translateText(`Reset password for ${user.username}`, currentLocale())} onClick={() => setResetTarget(user)} /><Button kind={user.enabled ? 'danger' : 'secondary'} icon={user.enabled ? LockKeyhole : ShieldCheck} className="account-icon-action" title={`${translateText(user.enabled ? 'Disable account' : 'Enable account', currentLocale())} ${user.username}`} aria-label={`${translateText(user.enabled ? 'Disable account' : 'Enable account', currentLocale())} ${user.username}`} disabled={savingId === user.id} onClick={() => setToggleTarget(user)} /><Button kind="quiet" icon={Trash2} className="account-icon-action" title={translateText(`Delete ${user.username}`, currentLocale())} aria-label={translateText(`Delete ${user.username}`, currentLocale())} disabled={savingId === user.id || user.id === auth.snapshot?.user.id} onClick={() => setDeleteTarget(user)} /></span>
          </div>)}
        </div>
        <div className="account-users-mobile">{visibleUsers.map((user) => <article className="account-mobile-user" key={`${user.id}-mobile`}>
          <div className="account-mobile-header"><AccountAvatar name={user.displayName} fallback={user.username} url={user.avatarUrl} /><div><strong data-no-translate>{user.displayName}</strong><small data-no-translate>@{user.username}</small>{user.mustChangePassword && <Badge tone="warn">Password change required</Badge>}</div><Badge tone={user.enabled ? 'good' : 'neutral'}>{user.enabled ? 'Enabled' : 'Disabled'}</Badge></div>
          <div className="account-mobile-fields"><label>Role<select value={user.role} disabled={savingId === user.id} onChange={(event) => void saveRole(user, event.target.value as UserRole)}><option value="administrator">Administrator</option><option value="member">Member</option></select></label><span><small>Last sign in</small><strong>{shortDate(user.lastLoginAt)}</strong></span><span><small>Active sessions</small><strong>{user.activeSessionCount}</strong></span></div>
          <div className="account-mobile-actions"><Button kind="secondary" icon={KeyRound} onClick={() => setResetTarget(user)}>Reset password</Button><Button kind={user.enabled ? 'danger' : 'secondary'} icon={user.enabled ? LockKeyhole : ShieldCheck} disabled={savingId === user.id} onClick={() => setToggleTarget(user)}>{user.enabled ? 'Disable account' : 'Enable account'}</Button><Button kind="quiet" icon={Trash2} title={user.id === auth.snapshot?.user.id ? 'You cannot delete the account you are using.' : undefined} disabled={savingId === user.id || user.id === auth.snapshot?.user.id} onClick={() => setDeleteTarget(user)}>Delete account</Button></div>
        </article>)}</div>
      </>}
    </Card>
    <Card data-guide-target="user-audit" className="audit-card"><SectionHeading title="Recent security activity" description="Real local account events. Passwords and session tokens are never included." /><div className="audit-list">{audit.slice(0, 8).map((event) => <div className="audit-row" key={event.id}><span className={`audit-state ${event.outcome === 'success' ? 'audit-state-ok' : ''}`} /><div><strong>{auditActionLabel(event.action)}</strong><small>{event.actor ? <span data-no-translate>{event.actor}</span> : 'System'}{event.subject ? <> · <span data-no-translate>{event.subject}</span></> : null}</small></div><time>{shortDate(event.occurredAt)}</time></div>)}</div>{audit.length === 0 && <p className="audit-empty">No security events have been recorded yet.</p>}</Card>

    {createOpen && <CreateUserDialog onClose={() => setCreateOpen(false)} onCreated={async () => { setCreateOpen(false); setNotice({ tone: 'ok', message: 'Account created. The user must change this password at first sign in.' }); await load() }} />}
    {resetTarget && <ResetPasswordDialog user={resetTarget} onClose={() => setResetTarget(null)} onReset={async () => { setResetTarget(null); setNotice({ tone: 'ok', message: 'Temporary password set. The user must change it at next sign in.' }); await load() }} />}
    {toggleTarget && <Dialog title={`${toggleTarget.enabled ? 'Disable' : 'Enable'} ${toggleTarget.displayName}?`} description={toggleTarget.enabled ? 'This account will lose access immediately and all sessions will be revoked.' : 'This account will be able to sign in again.'} onClose={() => setToggleTarget(null)} className="account-confirm-dialog"><div className="account-dialog-footer"><Button kind="secondary" onClick={() => setToggleTarget(null)}>Cancel</Button><Button kind={toggleTarget.enabled ? 'danger' : 'primary'} onClick={() => void confirmToggle()}>{toggleTarget.enabled ? 'Disable account' : 'Enable account'}</Button></div></Dialog>}
    {deleteTarget && <DeleteUserDialog user={deleteTarget} onClose={() => setDeleteTarget(null)} onDelete={async (user, avatarCleanup) => { setDeleteTarget(null); setNotice({ tone: avatarCleanup === 'done' ? 'ok' : 'error', message: avatarCleanup === 'done' ? `${user.displayName} was deleted. Their sessions were revoked; past activity remains anonymous.` : `${user.displayName} was deleted, but the profile image could not be cleaned up.` }); await load() }} />}
  </div>
}

function DeleteUserDialog({ user, onClose, onDelete }: { user: AdminUser; onClose: () => void; onDelete: (user: AdminUser, avatarCleanup: 'done' | 'pending') => Promise<void> }) {
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (confirmation !== user.username) return
    setBusy(true)
    setError(null)
    try {
      const result = await deleteAdminUser(user.id, confirmation)
      await onDelete(user, result.avatarCleanup)
    } catch (failure) { setError(requestMessage(failure)) }
    finally { setBusy(false) }
  }
  return <Dialog title={`Delete ${user.displayName}?`} description="This removes the account, sessions, profile image and personal preferences. Past activity remains without a user link." onClose={onClose} className="account-confirm-dialog">
    <form className="account-dialog-form" onSubmit={(event) => void submit(event)}>
      <p className="delete-warning">This cannot be undone. Deleting the last enabled administrator is blocked.</p>
      <Field label={`Type ${user.username} to confirm`}><input autoComplete="off" required value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></Field>
      {error && <div className="auth-error" role="alert"><AlertCircle size={15} />{error}</div>}
      <div className="account-dialog-footer"><Button type="button" kind="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button kind="danger" icon={busy ? LoaderCircle : Trash2} disabled={busy || confirmation !== user.username}>{busy ? 'Deleting account' : 'Delete account'}</Button></div>
    </form>
  </Dialog>
}

function CreateUserDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (name: string) => Promise<void> }) {
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<UserRole>('member')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await createAdminUser({ username: username.trim(), displayName: displayName.trim(), password, role })
      setPassword('')
      await onCreated(displayName.trim())
    } catch (failure) { setError(requestMessage(failure)) }
    finally { setBusy(false) }
  }
  return <Dialog title="Add a user" description="Create a local account and assign its initial role." onClose={onClose}>
    <form className="account-dialog-form" onSubmit={(event) => void submit(event)}>
      {error && <div className="auth-error" role="alert"><AlertCircle size={15} />{error}</div>}
      <Field label="Username"><input autoComplete="off" required minLength={3} maxLength={32} pattern="[A-Za-z0-9._\-]+" value={username} onChange={(event) => setUsername(event.target.value)} /></Field>
      <Field label="Display name"><input autoComplete="off" required maxLength={60} value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></Field>
      <Field label="Initial password" hint="At least 14 characters. The user must change it before using the workspace."><input type="password" autoComplete="new-password" required minLength={14} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
      <Field label="Role"><select value={role} onChange={(event) => setRole(event.target.value as UserRole)}><option value="member">Member</option><option value="administrator">Administrator</option></select></Field>
      <div className="account-dialog-footer"><Button type="button" kind="secondary" onClick={onClose}>Cancel</Button><Button kind="primary" icon={busy ? LoaderCircle : Plus} disabled={busy}>{busy ? 'Creating account' : 'Create user'}</Button></div>
    </form>
  </Dialog>
}

function ResetPasswordDialog({ user, onClose, onReset }: { user: AdminUser; onClose: () => void; onReset: (name: string) => Promise<void> }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await resetAdminUserPassword(user.id, password)
      setPassword('')
      await onReset(user.displayName)
    } catch (failure) { setError(requestMessage(failure)) }
    finally { setBusy(false) }
  }
  return <Dialog title={`Reset ${user.displayName}'s password`} description="All sessions will be revoked. The user must change this temporary password at next sign in." onClose={onClose}>
    <form className="account-dialog-form" onSubmit={(event) => void submit(event)}>
      {error && <div className="auth-error" role="alert"><AlertCircle size={15} />{error}</div>}
      <Field label="New password" hint="At least 14 characters. Share it outside this app."><input type="password" autoComplete="new-password" required minLength={14} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
      <div className="account-dialog-footer"><Button type="button" kind="secondary" onClick={onClose}>Cancel</Button><Button kind="primary" icon={KeyRound} disabled={busy}>{busy ? 'Resetting' : 'Reset password'}</Button></div>
    </form>
  </Dialog>
}
