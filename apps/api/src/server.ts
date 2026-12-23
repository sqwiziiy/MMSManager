import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { lstat } from 'node:fs/promises'
import Database from 'better-sqlite3'
import type { MonitoringSettings } from '@mmsmanager/shared'
import { fileURLToPath } from 'node:url'
import { API_HOST, getApiPort, getDataDirectory, getPanelMode, getDisplayTimeZone, getWebOrigin, secureCookiesEnabled } from './config.js'
import { openDatabase, type AppDatabase } from './db/client.js'
import { assertPanelActivation } from './deployment-preflight.js'
import { createApiApp } from './routes.js'
import { MachineCollector } from './machine/collector.js'
import { SystemInformationReader } from './machine/reader.js'
import { rolePathDefaults } from './machine/storage-volumes.js'
import { AuthService } from './auth/service.js'
import { AvatarStore } from './auth/avatar-store.js'
import { ServerRegistry } from './servers/registry.js'
import { JavaRuntimeRegistry } from './servers/java.js'
import { AppConfigStore } from './app-config.js'

async function legacyRuntime(db: AppDatabase, dataDirectory: string, timeZone: string, settings: MonitoringSettings) {
  const servers = new ServerRegistry(db, dataDirectory)
  await servers.prepare()
  const reader = new SystemInformationReader(settings.diskRefreshMs)
  reader.configureStoragePaths(rolePathDefaults(os.homedir(), dataDirectory, servers.managedRoot))
  return {
    mode: 'legacy-local' as const, servers, javaRuntimes: new JavaRuntimeRegistry(),
    collector: new MachineCollector(db, reader, timeZone, settings.fastSampleMs, Date.now, settings.historySaveMs),
    onMonitoringSettingsChanged: (next: MonitoringSettings) => reader.configureDiskRefresh(next.diskRefreshMs),
  }
}

async function main(): Promise<void> {
  const mode = getPanelMode()
  if (mode === 'legacy-local' && process.platform !== 'linux') throw new Error('Legacy local runtime requires Linux.')
  const timeZone = getDisplayTimeZone()
  const path = join(getDataDirectory(), 'mmsmanager.sqlite')
  // Refuse an unresolved ownership handoff before applying migrations or starting any worker.
  // ENOENT alone means a clean install; unreadable files, links and damaged databases fail closed.
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing) {
    if (!existing.isFile()) throw new Error('Panel database must be a regular file.')
    const readonly = new Database(path, { readonly: true, fileMustExist: true })
    try { assertPanelActivation(readonly, mode) } finally { readonly.close() }
  }
  const database = await openDatabase({path})
  assertPanelActivation(database.native, mode)
  const apiPort = getApiPort()
  const dataDirectory = dirname(database.path)
  const appConfig = new AppConfigStore(dataDirectory)
  const monitoringSettings = await appConfig.load()
  const auth = new AuthService(database.native, dataDirectory)
  await auth.prepare()
  const avatars = new AvatarStore(dataDirectory)
  await avatars.prepare()
  const runtime = mode === 'legacy-local'
    ? await legacyRuntime(database.db, dataDirectory, timeZone, monitoringSettings)
    : { mode: 'controller' as const }
  const app = await createApiApp({
    ...runtime,
    db: database.db,
    timeZone,
    auth,
    avatars,
    webOrigin: getWebOrigin(),
    apiPort,
    secureCookies: secureCookiesEnabled(),
    monitoringConfig: appConfig,
    staticWebDirectory: process.env['MMSMANAGER_SERVE_WEB'] === 'true'
      ? resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist')
      : undefined,
    rateLimitMax: process.env['MMSMANAGER_E2E'] === '1' ? 5_000 : undefined,
    authRateLimitMax: process.env['MMSMANAGER_E2E'] === '1' ? 5_000 : undefined,
  })
  await app.listen({ host: API_HOST, port: apiPort })
  if (runtime.mode === 'legacy-local') runtime.collector.start()
  console.info(`MMSManager ${mode} API listening on http://${API_HOST}:${apiPort}`)
  if (auth.getSetupRequired()) console.info(`First administrator setup is required. Read the one-time credential locally from: ${auth.bootstrapPath}`)

  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    await app.close()
    if (runtime.mode === 'legacy-local') await runtime.collector.stop()
    database.native.close()
  }
  process.once('SIGINT', () => { void close() })
  process.once('SIGTERM', () => { void close() })
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown startup error'
  console.error(`MMSManager API failed to start: ${message}`)
  process.exitCode = 1
})
