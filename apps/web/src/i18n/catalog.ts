import { loadChunk } from '../lib/load-chunk'

type Dictionary = Pick<typeof import('./catalog-ru'), 'translateText' | 'translateApiError'>
let dictionary: Dictionary | undefined
let pending: Promise<void> | undefined

/** One import for the lifetime of the document, shared across locale changes. */
export function loadRussianCatalog(): Promise<void> {
  return pending ??= loadChunk(() => import('./catalog-ru')).then(({ translateText, translateApiError }) => {
    dictionary = { translateText, translateApiError }
  })
}

export function translateText(value: string, language: 'en' | 'ru'): string {
  return language === 'ru' && dictionary ? dictionary.translateText(value, language) : value
}

export function translateApiError(message: string, code: string | null, language: 'en' | 'ru'): string {
  if (language === 'en') return message
  return dictionary?.translateApiError(message, code, language) ?? 'Не удалось выполнить запрос. Попробуйте ещё раз.'
}

export function currentLocale(): 'en' | 'ru' {
  return typeof document !== 'undefined' && document.documentElement.lang === 'ru' ? 'ru' : 'en'
}

export function pluralCount(value: number, language: 'en' | 'ru', forms: { en: [string, string]; ru: [string, string, string] }): string {
  const category = new Intl.PluralRules(language).select(value)
  const word = language === 'en' ? (category === 'one' ? forms.en[0] : forms.en[1])
    : category === 'one' ? forms.ru[0] : category === 'few' ? forms.ru[1] : forms.ru[2]
  return `${new Intl.NumberFormat(language).format(value)} ${word}`
}

export function unreadNotificationCount(count: number, language: 'en' | 'ru'): string {
  return pluralCount(count, language, { en: ['unread notification', 'unread notifications'], ru: ['непрочитанное уведомление', 'непрочитанных уведомления', 'непрочитанных уведомлений'] })
}
