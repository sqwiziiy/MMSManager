import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { fixturePrefix, leaseFile } from './fixture-root.mjs'

// A caller may choose the filesystem, but never an existing instance directory.
const parent = realpathSync(process.env.MMSMANAGER_E2E_FIXTURE_PARENT || tmpdir())
const dataDirectory = mkdtempSync(join(parent, fixturePrefix))
const lease = randomBytes(32).toString('hex')
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith('MMSMANAGER_') || name.startsWith('MMSMANAGER_E2E_') || name.startsWith('MMSMANAGER_CAPTURE_'))),
  MMSMANAGER_DATA_DIR: dataDirectory,
  MMSMANAGER_SERVER_ROOT: join(dataDirectory, 'servers'),
  MMSMANAGER_IMPORT_ROOTS: join(dataDirectory, 'servers'),
  MMSMANAGER_E2E_LEASE: lease,
  MMSMANAGER_E2E_ADMIN_PASSWORD: `${randomBytes(24).toString('base64url')}Aa1!`,
  MMSMANAGER_E2E_MEMBER_PASSWORD: `${randomBytes(24).toString('base64url')}Bb2!`,
}

try {
  writeFileSync(join(dataDirectory, leaseFile), lease, { flag: 'wx', mode: 0o600 })
  const code = await new Promise((resolve, reject) => {
    const args = process.argv.slice(2).filter((argument) => argument !== '--')
    const child = spawn('pnpm', ['exec', 'playwright', 'test', ...args], { env, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (status, signal) => resolve(signal ? 1 : status ?? 1))
  })
  process.exitCode = code
} finally {
  rmSync(dataDirectory, { recursive: true, force: true })
}
