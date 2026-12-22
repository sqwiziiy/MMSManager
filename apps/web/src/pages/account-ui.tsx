import { useEffect } from 'react'
import { AlertCircle, Check, X } from 'lucide-react'

import type { Notice } from './account-format'

function initials(name: string, fallback: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => word[0]?.toUpperCase() ?? '').join('') || fallback.slice(0, 2).toUpperCase()
}

export function AccountAvatar({ name, fallback, url, size = 'normal' }: { name: string; fallback: string; url: string | null; size?: 'normal' | 'large' }) {
  return <span className={`avatar account-avatar ${size === 'large' ? 'account-avatar-large' : ''} ${url ? 'avatar-with-image' : ''}`} data-no-translate>
    {url ? <img src={url} alt="" /> : initials(name, fallback)}
  </span>
}

export function NoticeBar({ notice }: { notice: Notice | null }) {
  if (!notice) return null
  return <div className={`account-notice ${notice.tone === 'error' ? 'notice-error' : ''}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
    {notice.tone === 'error' ? <AlertCircle size={15} /> : <Check size={15} />}{notice.message}
  </div>
}

export function Dialog({ title, description, children, onClose, className = '' }: { title: string; description?: string; children: React.ReactNode; onClose: () => void; className?: string }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return <div className="overlay-scrim account-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className={`account-dialog ${className}`} role="dialog" aria-modal="true" aria-labelledby="account-dialog-title">
      <header><div><h2 id="account-dialog-title">{title}</h2>{description && <p>{description}</p>}</div><button className="icon-button" type="button" aria-label="Close dialog" onClick={onClose}><X size={17} /></button></header>
      {children}
    </section>
  </div>
}
