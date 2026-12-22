import { Component, Suspense, type ReactNode } from 'react'
import { ChunkLoadError } from '../lib/load-chunk'

type Props = { children: ReactNode; language?: 'en' | 'ru'; compact?: boolean; resetKey?: string; onDismiss?: () => void }

function Feedback({ children, onDismiss, ru }: { children: ReactNode; onDismiss?: () => void; ru: boolean }) {
  if (!onDismiss) return children
  return <div className="overlay-scrim"><section className="card" role="dialog" aria-modal="true" aria-label={ru ? 'Загрузка диалога' : 'Loading dialog'} data-no-translate>
    {children}<button autoFocus type="button" className="button button-secondary" onClick={onDismiss}>{ru ? 'Закрыть' : 'Close'}</button>
  </section></div>
}

class ImportBoundary extends Component<Props, { failed: boolean; resetKey?: string }> {
  override state = { failed: false, resetKey: this.props.resetKey }

  static getDerivedStateFromProps(props: Props, state: { resetKey?: string }) {
    return state.resetKey !== props.resetKey ? { failed: false, resetKey: props.resetKey } : null
  }

  static getDerivedStateFromError(error: unknown) {
    if (!(error instanceof ChunkLoadError)) throw error
    return { failed: true }
  }

  override render() {
    if (!this.state.failed) return this.props.children
    const ru = this.props.language === 'ru'
    return <Feedback onDismiss={this.props.onDismiss} ru={ru}><section className="card chunk-state" role="alert" data-no-translate>
      <strong>{ru ? 'Не удалось загрузить часть приложения' : 'Part of the application could not be loaded'}</strong>
      <p>{ru ? 'Проверьте подключение. Если панель обновилась, перезагрузите страницу. Несохранённые изменения могут быть потеряны.' : 'Check your connection. If the panel was updated, reload the page. Unsaved changes may be lost.'}</p>
      <button type="button" className="button button-secondary" onClick={() => window.location.reload()}>{ru ? 'Перезагрузить страницу' : 'Reload page'}</button>
    </section></Feedback>
  }
}

export function ChunkBoundary({ children, language, compact, resetKey, onDismiss }: Props) {
  const locale = language ?? (document.documentElement.lang === 'ru' ? 'ru' : 'en')
  const ru = locale === 'ru'
  return <ImportBoundary language={locale} resetKey={resetKey} onDismiss={onDismiss}>
    <Suspense fallback={<Feedback ru={ru} onDismiss={onDismiss}><div className={`card chunk-state chunk-pending${compact || onDismiss ? ' chunk-compact' : ''}`} role="status" aria-busy="true" data-no-translate>
      <span className="loading-pulse" aria-hidden="true" />{ru ? 'Загрузка…' : 'Loading…'}
    </div></Feedback>}>{children}</Suspense>
  </ImportBoundary>
}
