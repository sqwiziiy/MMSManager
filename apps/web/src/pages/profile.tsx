import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowDownToLine, CircleUserRound, Clock3, KeyRound, LoaderCircle, Save, Trash2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { changePassword, removeAvatar, updateProfile, uploadAvatar } from '../api/auth'
import { Badge, Button, Card, Field, PageHeading, SectionHeading } from '../components/ui'
import { useAuth } from '../state/use-auth'
import { useUiPreferences } from '../i18n/locale-context'

import { AccountAvatar, NoticeBar } from './account-ui'
import { requestMessage, shortDate } from './account-format'
import type { Notice } from './account-format'

export function ProfilePage() {
  const auth = useAuth()
  const navigate = useNavigate()
  const { language } = useUiPreferences()
  const snapshot = auth.snapshot!
  const user = snapshot.user
  const [displayName, setDisplayName] = useState(user.displayName)
  const [profileBusy, setProfileBusy] = useState(false)
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => { setDisplayName(user.displayName) }, [user.displayName])
  const saveName = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setProfileBusy(true)
    setNotice(null)
    try {
      const next = await updateProfile(displayName.trim())
      auth.replaceSnapshot(next)
      setNotice({ tone: 'ok', message: 'Your display name was saved.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setProfileBusy(false) }
  }
  const changeAvatar = async (file: File | undefined) => {
    if (!file) return
    setAvatarBusy(true)
    setNotice(null)
    try {
      const next = await uploadAvatar(file)
      auth.replaceSnapshot(next)
      setNotice({ tone: 'ok', message: 'Your profile image was updated.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally {
      setAvatarBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }
  const deleteAvatar = async () => {
    setAvatarBusy(true)
    setNotice(null)
    try {
      const next = await removeAvatar()
      auth.replaceSnapshot(next)
      setNotice({ tone: 'ok', message: 'The profile image was removed.' })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setAvatarBusy(false) }
  }
  const submitPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setPasswordBusy(true)
    setNotice(null)
    try {
      await changePassword({ currentPassword, newPassword, confirmPassword })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      auth.expireSession()
      navigate('/login', { replace: true })
    } catch (error) { setNotice({ tone: 'error', message: requestMessage(error) }) }
    finally { setPasswordBusy(false) }
  }

  return <div className="page-stack">
    <PageHeading title="Profile" description="Your account, profile image and active local sessions." actions={<Badge tone="accent">{user.role === 'administrator' ? 'Administrator' : 'Member'}</Badge>} />
    <NoticeBar notice={notice} />
    <Card className="profile-card account-profile-card">
      <div className="profile-card-cover" />
      <div className="profile-card-main"><AccountAvatar name={user.displayName} fallback={user.username} url={user.avatarUrl} size="large" /><div className="profile-card-identity"><h2 data-no-translate>{user.displayName}</h2><p data-no-translate>@{user.username}</p><Badge tone="accent">{user.role === 'administrator' ? 'Administrator' : 'Member'}</Badge></div><span className="profile-created"><Clock3 size={14} />Joined {shortDate(user.createdAt, language)}</span></div>
      <div className="profile-details-grid"><div><span>Username</span><strong data-no-translate>@{user.username}</strong></div><div><span>Role</span><strong>{user.role === 'administrator' ? 'Administrator' : 'Member'}</strong></div><div><span>Last sign in</span><strong>{shortDate(user.lastLoginAt, language)}</strong></div><div><span>Workspace</span><strong data-no-translate>{snapshot.workspace.displayName}</strong></div></div>
    </Card>
    <div className="account-profile-grid">
      <Card><SectionHeading title="Profile details" description="Your display name is visible in the local workspace." /><form className="account-inline-form" onSubmit={(event) => void saveName(event)}><Field label="Display name"><input required maxLength={60} value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></Field><Button kind="primary" icon={profileBusy ? LoaderCircle : Save} disabled={profileBusy}>{profileBusy ? 'Saving' : 'Save profile'}</Button></form></Card>
      <Card className="avatar-settings-card"><SectionHeading title="Profile image" description="PNG, JPEG or WebP · max 1 MiB." /><div className="avatar-settings-content"><AccountAvatar name={user.displayName} fallback={user.username} url={user.avatarUrl} size="large" /><div><input ref={fileRef} className="sr-only" aria-label="Choose profile image" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void changeAvatar(event.target.files?.[0])} /><Button kind="secondary" icon={avatarBusy ? LoaderCircle : ArrowDownToLine} disabled={avatarBusy} onClick={() => fileRef.current?.click()}>{avatarBusy ? 'Uploading' : user.avatarUrl ? 'Change image' : 'Upload image'}</Button>{user.avatarUrl && <Button kind="quiet" icon={Trash2} disabled={avatarBusy} onClick={() => void deleteAvatar()}>Remove</Button>}</div></div></Card>
    </div>
    <div className="account-profile-grid">
      <Card><SectionHeading title="Change password" description="Changing your password revokes every active session, including this one." /><form className="account-password-form" onSubmit={(event) => void submitPassword(event)}><Field label="Current password"><input type="password" autoComplete="current-password" required value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></Field><Field label="New password" hint="At least 14 characters."><input type="password" autoComplete="new-password" required minLength={14} maxLength={128} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></Field><Field label="Confirm new password"><input type="password" autoComplete="new-password" required minLength={14} maxLength={128} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} /></Field><Button kind="primary" icon={passwordBusy ? LoaderCircle : KeyRound} disabled={passwordBusy}>{passwordBusy ? 'Changing password' : 'Change password'}</Button></form></Card>
      <Card><SectionHeading title="Active sessions" description="Sessions expire after 12 hours idle or 7 days absolute." /><div className="account-session-list">{snapshot.sessions.map((session) => <div className="account-session-row" key={session.id}><span className={session.current ? 'session-device-icon current' : 'session-device-icon'}><CircleUserRound size={16} /></span><div><strong>{session.current ? 'This browser' : `Session ${session.id}`}</strong><small>Last active {shortDate(session.lastSeenAt, language)}</small></div>{session.current && <Badge tone="good">Current</Badge>}</div>)}</div>{snapshot.sessions.length === 0 && <p className="audit-empty">No active sessions were returned.</p>}</Card>
    </div>
  </div>
}
