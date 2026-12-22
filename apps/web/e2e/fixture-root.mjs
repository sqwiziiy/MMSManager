import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import process from 'node:process'

export const fixturePrefix = 'mmsmanager-stage3-e2e-'
export const leaseFile = '.mmsmanager-playwright-lease'

/** Require evidence of this runner's private, fresh fixture before touching test files. */
export function requireFixtureRoot(env = process.env) {
  const data = env.MMSMANAGER_DATA_DIR
  const lease = env.MMSMANAGER_E2E_LEASE
  const reject = () => { throw new Error('Run browser checks with the web package e2e script so test data stays isolated.') }
  if (!data || !isAbsolute(data) || !new RegExp('^' + fixturePrefix + '[a-zA-Z0-9]{6}$').test(basename(data))
    || !lease || !/^[a-f0-9]{64}$/.test(lease)
    || env.MMSMANAGER_SERVER_ROOT !== join(data, 'servers')
    || env.MMSMANAGER_IMPORT_ROOTS !== join(data, 'servers')) return reject()
  try {
    const dir = lstatSync(data)
    const marker = join(data, leaseFile)
    const file = lstatSync(marker)
    const uid = process.getuid?.()
    if (realpathSync(data) === data && dir.isDirectory() && (dir.mode & 0o077) === 0
      && file.isFile() && file.nlink === 1 && file.size === 64 && (file.mode & 0o077) === 0
      && (uid === undefined || (dir.uid === uid && file.uid === uid))
      && readFileSync(marker, 'utf8') === lease) return data
  } catch { /* Treat all missing or inaccessible fixture metadata as unsafe. */ }
  return reject()
}
