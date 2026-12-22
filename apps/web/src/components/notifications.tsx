import { Bell, Check, CheckCheck, CircleAlert, CircleCheck, ExternalLink, RefreshCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { NotificationItem } from '@mmsmanager/shared'
import type { useNotifications } from '../lib/use-notifications'
import { Badge, Button } from './ui'
import { unreadNotificationCount, translateText } from '../i18n/catalog'
import type { UiLanguage } from '../i18n/locale-context'

export function NotificationsPanel({ notifications, language }: { notifications: ReturnType<typeof useNotifications>; language: UiLanguage }) {
  const { data, busy, error, request } = notifications
  const t = (text: string) => translateText(text, language)
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'long' })
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'short' })
  const groups = new Map<string, NotificationItem[]>()
  for (const item of data?.items ?? []) {
    const day = date.format(new Date(item.event.occurredAt))
    if (!groups.has(day)) groups.set(day, [])
    groups.get(day)!.push(item)
  }

  return <div className="notification-panel">
    <div className="notification-toolbar">
      <div aria-live="polite"><Badge tone={data?.unreadCount ? 'accent' : 'neutral'}>{data ? unreadNotificationCount(data.unreadCount, language) : t(busy ? 'Updating' : 'Unavailable')}</Badge></div>
      <div className="notification-actions">
        <Button icon={CheckCheck} disabled={busy !== null || !data?.unreadCount} onClick={() => void request('all')}>{t('Mark all as read')}</Button>
        <Button icon={RefreshCw} disabled={busy !== null} onClick={() => void request('refresh')}>{t('Refresh')}</Button>
      </div>
    </div>
    {error && <div className="notification-error" role="alert"><CircleAlert size={16} /><span>{t(error)}</span><Button disabled={busy !== null} onClick={() => void request('refresh')}>{t('Retry')}</Button></div>}
    {busy && !data ? <div className="notification-empty"><RefreshCw size={18} /><strong>{t('Loading saved alerts')}</strong><span>{t('Checking operational history for this account.')}</span></div>
      : groups.size ? <div className="notification-list">{[...groups].map(([day, items]) => <section key={day}>
        <h3 className="notification-day">{day}</h3>
        {items.map(({ event, eventId, readAt }) => <article className={`notification-row ${readAt ? 'notification-read' : 'notification-unread'}`} key={eventId}>
          <span className={`notification-icon ${event.outcome === 'failure' ? 'notification-icon-failure' : ''}`}>{event.outcome === 'failure' ? <CircleAlert size={17} /> : <Bell size={17} />}</span>
          <div className="notification-copy">
            <div className="notification-title"><strong>{t(event.title)}</strong>{event.serverName && <span data-no-translate><Badge>{event.serverName}</Badge></span>}{!readAt && <span className="notification-unread-dot" aria-label={t('Unread')} />}</div>
            <p>{t(event.description)}</p>
            <time dateTime={event.occurredAt}>{time.format(new Date(event.occurredAt))}</time>
            {event.serverId && <Link className="notification-server-link" to={`/servers/${event.serverId}`}>{t('Open server')} <ExternalLink size={12} /></Link>}
          </div>
          <div className="notification-state">{readAt ? <span className="notification-read-label"><CircleCheck size={14} /> {t('Read')}</span>
            : <Button icon={Check} disabled={busy !== null} onClick={() => void request(eventId)}>{t(busy === eventId ? 'Saving…' : 'Mark read')}</Button>}</div>
        </article>)}</section>)}</div>
        : !error ? <div className="notification-empty"><CircleCheck size={20} /><strong>{t("You're all caught up")}</strong><span>{t('Failures, missed backups and pending restarts will appear here when recorded.')}</span></div> : null}
  </div>
}
