import { ApiRequestError } from '../api/auth'
import { currentLocale, translateText } from '../i18n/catalog'

export type Notice = { tone: 'ok' | 'error'; message: string }

export function requestMessage(error: unknown): string {
  return error instanceof ApiRequestError ? error.message : 'The local API could not complete this request.'
}

export function auditActionLabel(action: string): string {
  const locale = currentLocale()
  const label = translateText(action.replaceAll('.', ' '), locale)
  return label.replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase(locale))
}

export function shortDate(value: string | null, locale: 'en' | 'ru' = currentLocale()): string {
  if (!value) return 'Never'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'Unavailable' : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}
