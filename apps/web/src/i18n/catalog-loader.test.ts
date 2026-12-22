import { expect, it } from 'vitest'
import { loadRussianCatalog, translateApiError, translateText } from './catalog'

it('does not need Russian data for English and shares one import across language switches', async () => {
  expect(translateText('Dashboard', 'en')).toBe('Dashboard')
  expect(translateApiError('Bad request', null, 'en')).toBe('Bad request')
  const first = loadRussianCatalog()
  expect(loadRussianCatalog()).toBe(first)
  await first
  expect(translateText('Dashboard', 'ru')).toBe('Обзор')
  expect(translateText('Loading', 'ru')).toBe('Загрузка')
  expect(translateText('Loading', 'en')).toBe('Loading')
  expect(translateText('Dashboard', 'en')).toBe('Dashboard')
  expect(translateApiError('Private message', null, 'ru')).not.toContain('Private message')
  expect(loadRussianCatalog()).toBe(first)
})
