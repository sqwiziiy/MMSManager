import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { requireFixtureRoot } from './fixture-root.mjs'
import type { ServerAutomation, ServerRestartScheduleUpdate } from '@mmsmanager/shared'
import { isLocalizedText } from '../src/i18n/catalog-ru'

const screenshotDir = resolve(process.env['MMSMANAGER_E2E_SCREENSHOT_DIR'] ?? resolve(process.cwd(), '../../reports/screenshots'))
function screenshotPath(name: string): string { return resolve(screenshotDir, `stage-06h-${name}`) }
mkdirSync(screenshotDir, { recursive: true })
const captureReadme = process.env['MMSMANAGER_CAPTURE_README'] === '1'
const captureReadmeAbout = process.env['MMSMANAGER_CAPTURE_README_ABOUT'] === '1'
const captureReadmeMobile = process.env['MMSMANAGER_CAPTURE_README_MOBILE'] === '1'
const captureReadmeLoaders = process.env['MMSMANAGER_CAPTURE_README_LOADERS'] === '1'

let adminPassword = process.env['MMSMANAGER_E2E_ADMIN_PASSWORD']!
const memberPassword = process.env['MMSMANAGER_E2E_MEMBER_PASSWORD']!
const browserSessionPath = resolve(process.env['MMSMANAGER_DATA_DIR']!, 'browser-session.json')
const adminPasswordPath = resolve(process.env['MMSMANAGER_DATA_DIR']!, 'admin-password.txt')
const changedPasswords = new Map<string, string>()

test.use({
  storageState: async ({ browser: _browser }, use) => {
    void _browser
    await use(existsSync(browserSessionPath) ? browserSessionPath : undefined)
  },
})
async function signIn(page: Page, username = 'stage-admin', password = adminPassword): Promise<void> {
  await page.goto('/login')
  const authHeading = page.getByRole('heading', { name: /^(Dashboard|Обзор|Sign in to MMSManager)$/ })
  await expect(authHeading).toBeVisible()
  if (await page.getByRole('heading', { name: 'Sign in to MMSManager' }).isVisible()) {
    await page.getByLabel('Username').fill(username)
    const savedAdminPassword = username === 'stage-admin' && existsSync(adminPasswordPath) ? readFileSync(adminPasswordPath, 'utf8') : password
    await page.locator('input[name="password"]').fill(changedPasswords.get(username) ?? savedAdminPassword)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.profile-trigger').or(page.locator('#required-password-title'))).toBeVisible()
    if (await page.locator('#required-password-title').isVisible()) {
      const nextPassword = `MMSManager ${username} private update 2026!`
      await page.locator('input[name="currentPassword"]').fill(changedPasswords.get(username) ?? password)
      await page.locator('input[name="newPassword"]').fill(nextPassword)
      await page.locator('input[name="confirmPassword"]').fill(nextPassword)
      await page.getByRole('button', { name: 'Change password' }).click()
      changedPasswords.set(username, nextPassword)
    }
    await expect(page.locator('.profile-trigger')).toBeVisible()
    await page.goto('/')
    await expect(page.getByRole('heading', { name: /^(Dashboard|Обзор)$/ })).toBeVisible()
    if (username === 'stage-admin') await page.context().storageState({ path: browserSessionPath })
  }
}

async function signOut(page: Page): Promise<void> {
  await page.locator('.profile-trigger').click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
}

async function restoreEnglishPreferences(page: Page): Promise<void> {
  const status = await page.evaluate(async () => {
    const csrfCookie = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('mmsmanager_csrf='))
    const csrfToken = csrfCookie ? decodeURIComponent(csrfCookie.slice('mmsmanager_csrf='.length)) : ''
    const response = await fetch('/api/v1/profile/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-mms-csrf': csrfToken }, body: JSON.stringify({ language: 'en' }) })
    return response.status
  })
  expect(status).toBe(200)
  await page.goto('/settings')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
}

test.afterEach(async ({ page }) => {
  const shouldRestore = await page.evaluate(() => document.documentElement.lang === 'ru' && Boolean(document.querySelector('.profile-trigger'))).catch(() => false)
  if (shouldRestore) await restoreEnglishPreferences(page)
})

async function expectNoHorizontalOverflow(page: Page, route: string): Promise<void> {
  const size = await page.evaluate(() => {
    const viewport = window.innerWidth
    const offenders = [...document.querySelectorAll<HTMLElement>('body *')]
      .map((element) => {
        const bounds = element.getBoundingClientRect()
        const chain: string[] = []
        let scrollContainer = ''
        let parent: HTMLElement | null = element
        while (parent && chain.length < 4) {
          chain.push(`${parent.tagName.toLowerCase()}.${String(parent.className).split(/\s+/).filter(Boolean).join('.')}`)
          const overflowX = getComputedStyle(parent).overflowX
          if (!scrollContainer && ['auto', 'scroll', 'hidden', 'clip'].includes(overflowX)) scrollContainer = `${parent.tagName.toLowerCase()}.${String(parent.className).split(/\s+/).filter(Boolean).join('.')}`
          parent = parent.parentElement
        }
        return { element: chain.join(' < '), scrollContainer, right: Math.round(bounds.right), left: Math.round(bounds.left), width: Math.round(bounds.width), text: element.textContent?.trim().slice(0, 60) ?? '', position: getComputedStyle(element).position }
      })
      .filter((item) => item.right > viewport + 1 && !item.scrollContainer)
      .sort((left, right) => right.right - left.right)
      .slice(0, 5)
    return { viewport, content: document.documentElement.scrollWidth, scrollX: window.scrollX, offenders }
  })
  expect(size.content, `horizontal overflow on ${route}: ${JSON.stringify(size.offenders)}`).toBeLessThanOrEqual(size.viewport)
}

async function expectAccessBadgeFits(page: Page, route: string): Promise<void> {
  const badge = page.locator('.local-access-heading > .badge')
  await expect(badge).toBeVisible()
  await expect.poll(async () => badge.evaluate((element) => {
    const card = element.closest<HTMLElement>('.local-access-card')!
    const bounds = card.getBoundingClientRect()
    const badgeBounds = element.getBoundingClientRect()
    const paddingRight = Number.parseFloat(getComputedStyle(card).paddingRight)
    if (!bounds.width || !badgeBounds.width || !Number.isFinite(paddingRight)) return false
    return badgeBounds.right <= bounds.right - paddingRight + 1
  }).catch(() => false), { message: `Administrator badge clipped on ${route}` }).toBe(true)
}

async function findUnaccentedGreenUi(page: Page): Promise<string[]> {
  return page.locator('.app-frame').evaluate((frame) => {
    const intentionalColorAreas = '.world-blocks, .world-scene, .template-visual, .metric-delta, .timeline-change'
    const properties = ['color', 'backgroundColor', 'borderColor', 'accentColor', 'fill', 'stroke', 'backgroundImage'] as const
    const findings: string[] = []
    const colorPattern = /rgba?\([^)]*\)|#[\da-f]{3,8}\b/gi
    for (const element of frame.querySelectorAll<HTMLElement>('*')) {
      if (!element.getClientRects().length || element.closest(intentionalColorAreas)) continue
      const style = getComputedStyle(element)
      if (style.visibility === 'hidden') continue
      const label = `${element.tagName.toLowerCase()}.${String(element.className ?? '').trim().replace(/\s+/g, '.')}`
      for (const property of properties) {
        for (const color of style[property].match(colorPattern) ?? []) {
          const channels = color.startsWith('#')
            ? color.slice(1).match(/[\da-f]{2}/gi)?.map((channel) => Number.parseInt(channel, 16)) ?? []
            : color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? []
          if (channels.length < 3) continue
          const [red, green, blue] = channels.map((channel) => channel / 255)
          const maximum = Math.max(red!, green!, blue!)
          const minimum = Math.min(red!, green!, blue!)
          const delta = maximum - minimum
          const saturation = maximum === 0 ? 0 : delta / maximum
          if (saturation < .18 || maximum < .12) continue
          let hue = 0
          if (delta > 0) {
            if (maximum === red) hue = 60 * (((green! - blue!) / delta) % 6)
            else if (maximum === green) hue = 60 * ((blue! - red!) / delta + 2)
            else hue = 60 * ((red! - green!) / delta + 4)
          }
          if (hue < 0) hue += 360
          if (hue >= 65 && hue <= 165) findings.push(`${label} ${property}=${color}`)
        }
      }
    }
    return findings.slice(0, 12)
  })
}

type LocalServerFixtureOverrides = {
  software?: 'vanilla' | 'fabric' | 'forge' | 'neoforge' | 'paper'
  version?: string
  jarName?: string | null
  javaMajor?: number | null
  eula?: 'accepted' | 'not-accepted' | 'unknown'
}

async function mockLocalServer(page: Page, runtimeStatus = 'running', overrides: LocalServerFixtureOverrides = {}, viewDistance = 10) {
  let maintenance = false
  const serverId = 'e03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const backupId = 'c03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const now = new Date().toISOString()
  const server = { id: serverId, name: 'Local Fixture', source: 'created', software: 'paper', version: '1.21.4', jarName: 'server.jar', javaMajor: 21, minMemoryMb: 1024, maxMemoryMb: 4096, port: 25565, portStatus: 'valid' as const, portErrorCode: null, eula: 'accepted', managed: true, worldFolders: ['world'], createdAt: now, runtimeStatus, ...overrides }
  let settings = { onlineMode: true, motd: 'A local fixture', gameMode: 'survival', difficulty: 'normal', maxPlayers: 20, viewDistance, simulationDistance: 8, spawnProtection: 16, pvp: true, whiteList: false, allowNether: true }
  let advancedProperties: Record<string, string> = { 'server-port': '25565', 'allow-flight': 'false' }
  let propertyHash = 'c'.repeat(64)
  let restartRequired = false
  let runtimeSettings = {
    serverId, javaPath: '/tmp/mmsmanager-e2e-java-21', javaMajor: 21, requiredJavaMajor: 21,
    javaSelectionMode: 'auto' as const, javaSelectionReason: 'automatic-exact-minimum' as const, javaCompatibilityOverrideConfirmed: false,
    minMemoryMb: 1024, maxMemoryMb: 4096,
    jvmOptions: { collector: 'default' as const, maxGCPauseMs: null, parallelGcThreads: null, alwaysPreTouch: false, disableExplicitGc: false },
    compatibility: 'meets-minimum' as const, runtimeStatus, restartRequired: false, startScript: 'synchronized' as const,
  }
  const missedJobId = 'd03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const consoleSessionIds = ['a03c1cf8-e2a1-4a4e-9de4-4536c7796091', 'b13c1cf8-e2a1-4a4e-9de4-4536c7796091']
  let currentConsoleSessionId = consoleSessionIds[0]!
  const consoleSessionRows: Array<{ id: string; startedAt: string; endedAt: string | null; outcome: 'running' | 'stopped'; entryCount: number; oldestEntryId: number | null; latestEntryId: number | null; live: boolean }> = []
  const consoleEntrySession = new Map<number, string>()
  let automation: ServerAutomation = {
    serverId, enabled: false, frequency: 'daily' as const, localTime: '03:00', weekday: null,
    timeZone: 'Europe/Paris', nextRunAt: null, lastRunAt: now, lastStatus: 'missed' as const,
    lastError: 'The API was unavailable past the catch-up window. No backup was run.', unacknowledgedCount: 1,
    jobs: [{ id: missedJobId, kind: 'backup' as const, scheduledFor: now, status: 'missed' as const, startedAt: null, finishedAt: now, backupId: null, errorMessage: 'The API was unavailable past the catch-up window. No backup was run.', acknowledgedAt: null, createdAt: now }],
    restartSchedule: { enabled: false, frequency: 'daily', localTime: '03:00', weekday: null, timeZone: 'Europe/Paris', onlyWhenEmpty: true, waitPolicy: 'skip', retryIntervalMinutes: 5, waitDeadlineMinutes: 30, nextRunAt: null, lastRunAt: null, lastStatus: null, lastOutcome: null },
    restartJobs: [],
  }
  const properties = () => ({
    settings, advancedProperties, sha256: propertyHash, serverVersion: server.version, serverSoftware: server.software,
    configuredPort: server.port, portStatus: server.portStatus, portErrorCode: server.portErrorCode,
    presentKeys: ['online-mode', 'motd', 'gamemode', 'difficulty', 'max-players', 'view-distance', 'simulation-distance', 'spawn-protection', 'pvp', 'white-list', 'allow-nether', ...Object.keys(advancedProperties), 'server-ip'],
    unknownKeys: ['custom.fixture-key'], protectedProperties: [{ key: 'server-ip', reason: 'The panel keeps server binding settings separate from the local web interface.', configured: true }],
    unsupportedKeys: [], backups: restartRequired ? [{ id: backupId, createdAt: now, sha256: 'a'.repeat(64) }] : [], restartRequired,
  })
  const consoleResponse = { entries: [
    { id: 1, occurredAt: now, source: 'system', severity: 'info', message: 'MMSManager launched this local process.' },
    { id: 2, occurredAt: now, source: 'stdout', severity: 'info', message: 'Done (1.2s)! For help, type "help"' },
  ], nextAfter: null }
  for (let id = 3; id <= 42; id += 1) consoleResponse.entries.push({ id, occurredAt: now, source: id % 9 === 0 ? 'stderr' : 'stdout', severity: id % 9 === 0 ? 'warn' : 'info', message: `Fixture process output line ${id}` })
  consoleResponse.entries.forEach((entry) => consoleEntrySession.set(entry.id, currentConsoleSessionId))
  consoleSessionRows.push({ id: currentConsoleSessionId, startedAt: now, endedAt: runtimeStatus === 'running' ? null : now, outcome: runtimeStatus === 'running' ? 'running' : 'stopped', entryCount: consoleResponse.entries.length, oldestEntryId: 1, latestEntryId: 42, live: runtimeStatus === 'running' })
  await page.route('**/api/v1/servers', (route) => route.fulfill({ json: { servers: [server] } }))
  const allAccess = { viewServer: true, viewLogs: true, sendConsoleCommands: false, controlLifecycle: false, startServer: true, stopServer: true, restartServer: true, viewPlayers: true, moderatePlayers: true, viewMods: true, manageMods: true, viewFiles: true, manageFiles: true, viewSettings: true, manageSettings: true, viewWorlds: true, viewBackups: true, createBackups: true }
  await page.route(`**/api/v1/servers/${serverId}/access`, (route) => route.fulfill({ json: { administrator: true, permissions: allAccess } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/access`, (route) => route.fulfill({ json: { users: [] } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/access/files/**`, (route) => route.fulfill({ json: {
    revision: 0, operations: [], rules: [], revoked: { files: false, mods: false },
    effective: ['list', 'read', 'download', 'edit', 'create', 'upload', 'move', 'rename', 'trash', 'restore'].map((operation, index) => ({
      operation, allowed: false, source: index < 3 ? 'none' : 'protected', matchedPath: null, reason: 'No matching path rule grants this operation.',
    })),
  } }))
  await page.route('**/api/v1/admin/servers', (route) => route.fulfill({ json: { servers: [{ ...server, directory: '/tmp/mmsmanager-e2e/local-fixture', javaPath: '/tmp/fake-java' }], managedRoot: '/tmp/mmsmanager-e2e/servers', importRoots: ['/tmp/mmsmanager-e2e/servers'] } }))
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [
    { path: '/tmp/mmsmanager-e2e-java-21', version: '21.0.4', major: 21, vendor: 'Temurin', source: 'discovered' },
    { path: '/tmp/mmsmanager-e2e-java-8', version: '1.8.0_402', major: 8, vendor: 'Temurin', source: 'discovered' },
  ] } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/runtime-settings`, async (route) => {
    if (route.request().method() === 'PUT') {
      const input = route.request().postDataJSON() as Partial<typeof runtimeSettings> & { confirmCompatibilityOverride?: boolean }
      const { confirmCompatibilityOverride, ...savedInput } = input
      runtimeSettings = { ...runtimeSettings, ...savedInput, javaSelectionReason: savedInput.javaSelectionMode === 'auto' ? 'automatic-exact-minimum' : 'manual-selection', javaCompatibilityOverrideConfirmed: Boolean(confirmCompatibilityOverride), compatibility: savedInput.javaPath?.includes('java-8') ? 'below-minimum' : 'meets-minimum', restartRequired: runtimeStatus === 'running' }
      restartRequired = runtimeSettings.restartRequired
    }
    return route.fulfill({ json: { settings: { ...runtimeSettings, runtimeStatus } } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/automation`, async (route) => {
    if (route.request().method() === 'PUT') {
      const input = route.request().postDataJSON() as Pick<typeof automation, 'enabled' | 'frequency' | 'localTime' | 'weekday'>
      automation = { ...automation, ...input, nextRunAt: input.enabled ? new Date(Date.now() + 86_400_000).toISOString() : null }
    }
    return route.fulfill({ json: { automation } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/automation/restart-schedule`, async (route) => {
    if (route.request().method() === 'PUT') {
      const input = route.request().postDataJSON() as ServerRestartScheduleUpdate
      automation = { ...automation, restartSchedule: {
        ...automation.restartSchedule, ...input, timeZone: 'Europe/Paris',
        nextRunAt: input.enabled ? new Date(Date.now() + 86_400_000).toISOString() : null,
      } }
    }
    return route.fulfill({ json: { automation } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/automation/jobs/${missedJobId}/acknowledge`, (route) => {
    automation = { ...automation, unacknowledgedCount: 0, jobs: automation.jobs.map((job) => job.id === missedJobId ? { ...job, acknowledgedAt: now } : job) }
    return route.fulfill({ json: { automation } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/restart`, (route) => {
    const previousSession = consoleSessionRows.find((session) => session.id === currentConsoleSessionId)
    if (previousSession) { previousSession.endedAt = now; previousSession.outcome = 'stopped'; previousSession.live = false }
    currentConsoleSessionId = consoleSessionIds[1]!
    consoleSessionRows.unshift({ id: currentConsoleSessionId, startedAt: now, endedAt: null, outcome: 'running', entryCount: 1, oldestEntryId: 43, latestEntryId: 43, live: true })
    consoleResponse.entries.push({ id: 43, occurredAt: now, source: 'system', severity: 'info', message: 'A new panel-owned process session started.' })
    consoleEntrySession.set(43, currentConsoleSessionId)
    runtimeStatus = 'running'
    runtimeSettings = { ...runtimeSettings, runtimeStatus, restartRequired: false }
    restartRequired = false
    return route.fulfill({ json: { runtime: { serverId, status: runtimeStatus, startedAt: now, uptimeSeconds: 0, memoryRssBytes: null, cpuPercent: null, ready: true, playersOnline: null, eula: 'accepted', configuredPort: server.port, processPort: server.port, portStatus: server.portStatus, portErrorCode: server.portErrorCode, restartRequired: false, lastExitCode: 0, errorMessage: null } } })
  })
  await page.route(`**/api/v1/servers/${serverId}/runtime`, (route) => route.fulfill({ json: { runtime: { serverId, status: runtimeStatus, startedAt: runtimeStatus === 'running' ? now : null, uptimeSeconds: runtimeStatus === 'running' ? 153 : null, memoryRssBytes: null, cpuPercent: null, ready: runtimeStatus === 'running', playersOnline: null, eula: 'accepted', configuredPort: server.port, processPort: runtimeStatus === 'running' ? server.port : null, portStatus: server.portStatus, portErrorCode: server.portErrorCode, restartRequired, lastExitCode: null, errorMessage: null, ...(maintenance ? { maintenancePending: true } : {}) } } }))
  await page.route(`**/api/v1/servers/${serverId}/status`, (route) => route.fulfill({ json: { status: { serverId, checkedAt: now, source: 'local-status-ping', state: 'reachable', configuredPort: server.port, processPort: runtimeStatus === 'running' ? server.port : null, portStatus: server.portStatus, portErrorCode: server.portErrorCode, restartRequired, playersOnline: 3, playersMax: 20, versionName: 'Paper 1.21.4', description: 'Local fixture', latencyMs: 4, errorCode: null, authoritativePlayerList: false } } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/players`, (route) => route.fulfill({ json: { players: { serverId, state: 'authoritative', source: 'owned-console-list', sampledAt: now, names: ['FixturePlayer'], reason: null } } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/worlds`, (route) => route.fulfill({ json: { worlds: {
    serverId, status: 'available', levelName: 'maple-valley', levelNameSource: 'server.properties', reason: null,
    entries: [
      { name: 'maple-valley', path: 'maple-valley', dimension: 'overworld', state: 'available', sizeBytes: 7340032, sizeComplete: true, modifiedAt: now, backupAvailable: false, reason: null },
      { name: 'maple-valley_nether', path: 'maple-valley_nether', dimension: 'nether', state: 'missing', sizeBytes: null, sizeComplete: false, modifiedAt: null, backupAvailable: false, reason: 'No directory exists at the configured server-relative world path.' },
    ],
  } } }))
  const modItems = [{ id: 'fixture-plugin.jar', fileName: 'fixture-plugin.jar', sizeBytes: 768, state: 'enabled', metadataKind: 'paper', metadataState: 'known', modId: 'FixturePlugin', name: 'Fixture Plugin', artifactVersion: '1.3.0', minecraftConstraint: '1.21', loaderConstraint: null, dependencies: ['LuckPerms'] }]
  const modsInventory = () => ({ serverId, supported: true, loader: 'paper', loadDirectory: 'plugins', items: modItems, truncated: false, restartRequired, runtimeStatus: 'running' })
  await page.route(`**/api/v1/servers/${serverId}/mods`, (route) => route.fulfill({ json: { mods: modsInventory() } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/mods**`, async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/mods/preview')) {
      return route.fulfill({ json: { token: 'a'.repeat(64), modId: null, conflict: null, modIdConflicts: [] } })
    }
    if (path.endsWith('/mods') || path.endsWith('/mods/install')) {
      const body = route.request().postDataBuffer()?.toString('latin1') ?? ''
      const fileName = /filename="([^"]+)"/.exec(body)?.[1] ?? 'uploaded-fixture.jar'
      modItems.push({ id: fileName, fileName, sizeBytes: 512, state: 'enabled', metadataKind: 'unknown', metadataState: 'unknown', modId: null, name: null, artifactVersion: null, minecraftConstraint: null, loaderConstraint: null, dependencies: [] })
      restartRequired = true
      return route.fulfill({ status: 201, json: path.endsWith('/mods/install') ? { installed: true, restartRequired } : { mods: modsInventory() } })
    }
    const restore = /\/quarantine\/([0-9a-f-]{36})\/restore$/.exec(path)
    if (restore) {
      const item = modItems.find((candidate) => candidate.id === restore[1])
      if (item) item.state = 'enabled'
    } else {
      const fileName = decodeURIComponent(path.split('/').at(-2) ?? '')
      const item = modItems.find((candidate) => candidate.fileName === fileName)
      if (item) {
        if (path.endsWith('/disable')) item.state = 'disabled'
        else if (path.endsWith('/enable')) item.state = 'enabled'
        else if (path.endsWith('/quarantine')) { item.state = 'quarantined'; item.id = 'c03c1cf8-e2a1-4a4e-9de4-4536c7796091' }
      }
    }
    restartRequired = true
    return route.fulfill({ json: { mods: modsInventory() } })
  })
  await page.route(`**/api/v1/servers/${serverId}/console/sessions`, (route) => {
    const sessions = consoleSessionRows.map((session) => ({ ...session, live: session.id === currentConsoleSessionId && runtimeStatus === 'running', endedAt: session.id === currentConsoleSessionId && runtimeStatus === 'running' ? null : session.endedAt ?? now }))
    return route.fulfill({ json: { sessions } })
  })
  await page.route(`**/api/v1/servers/${serverId}/console?*`, (route) => {
    const url = new URL(route.request().url())
    const sessionId = url.searchParams.get('sessionId') ?? currentConsoleSessionId
    const after = Number(url.searchParams.get('after') ?? 0)
    const before = Number(url.searchParams.get('before') ?? 0)
    const limit = Number(url.searchParams.get('limit') ?? 200)
    if (after > 0 && runtimeStatus === 'running' && sessionId === currentConsoleSessionId) {
      const id = (consoleResponse.entries.at(-1)?.id ?? 0) + 1
      consoleResponse.entries.push({ id, occurredAt: new Date().toISOString(), source: 'stdout', severity: 'info', message: `Live fixture output ${id}` })
      consoleEntrySession.set(id, sessionId)
      const session = consoleSessionRows.find((item) => item.id === sessionId)
      if (session) { session.entryCount += 1; session.latestEntryId = id }
    }
    const all = consoleResponse.entries.filter((entry) => consoleEntrySession.get(entry.id) === sessionId && (!before || entry.id < before) && (!after || entry.id > after))
    const descending = before > 0 || after === 0
    const ordered = descending ? [...all].sort((a, b) => b.id - a.id).slice(0, limit + 1) : [...all].sort((a, b) => a.id - b.id).slice(0, limit + 1)
    const more = ordered.length > limit
    const selected = ordered.slice(0, limit)
    if (descending) selected.reverse()
    return route.fulfill({ json: { sessionId, entries: selected, nextAfter: before === 0 && after > 0 && more ? selected.at(-1)?.id ?? null : null, olderThan: descending && more ? selected[0]?.id ?? null : null } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/properties`, async (route) => {
    if (route.request().method() === 'PATCH') {
      const input = route.request().postDataJSON() as Partial<typeof settings> & { advancedProperties?: Record<string, string> }
      settings = { ...settings, ...Object.fromEntries(Object.entries(input).filter(([key]) => key in settings)) }
      advancedProperties = { ...advancedProperties, ...(input.advancedProperties ?? {}) }
      propertyHash = 'd'.repeat(64)
      restartRequired = true
    }
    return route.fulfill({ json: { properties: properties() } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/properties/backups/${backupId}/preview`, (route) => route.fulfill({ json: { preview: {
    backupId, createdAt: now, checksumValid: true, backupSha256: 'a'.repeat(64), currentSha256: 'c'.repeat(64), running: true, restartRequiredAfterRestore: true, otherContentDiffers: false,
    changedSettings: [{ key: 'motd', current: settings.motd, restored: 'A previous fixture message' }],
  } } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/properties/backups/${backupId}/restore`, async (route) => {
    settings = { ...settings, motd: 'A previous fixture message' }
    propertyHash = 'e'.repeat(64)
    restartRequired = true
    return route.fulfill({ json: { properties: properties(), recoveryBackupId: 'd03c1cf8-e2a1-4a4e-9de4-4536c7796091' } })
  })

  const serverBackupId = 'b03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const safetyBackupId = 'a03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const backupRecord = (id: string, kind: 'manual' | 'pre-restore') => ({ id, serverId, kind, origin: kind === 'pre-restore' ? 'system' : 'manual', createdAt: now, archiveSizeBytes: 512, archiveSha256: 'a'.repeat(64), manifestSha256: 'b'.repeat(64), entryCount: 3, fileCount: 2, totalFileBytes: 200, excludedCount: 0 })
  let backupItems = [backupRecord(serverBackupId, 'manual')]
  await page.route(`**/api/v1/admin/servers/${serverId}/backups**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (path.endsWith('/preview')) return route.fulfill({ json: { preview: {
      backup: backupItems.find((item) => item.id === path.split('/').at(-2)) ?? backupRecord(serverBackupId, 'manual'),
      integrityValid: true, serverStopped: runtimeStatus === 'stopped', canRestore: runtimeStatus === 'stopped', confirmationText: 'RESTORE Local Fixture', issue: null,
      entries: [{ path: 'server.properties', kind: 'file', sizeBytes: 64, sha256: 'c'.repeat(64) }, { path: 'world', kind: 'directory', sizeBytes: 0, sha256: null }, { path: 'world/level.dat', kind: 'file', sizeBytes: 136, sha256: 'd'.repeat(64) }],
      entriesTruncated: false, excludedPaths: [], excludedPathsTruncated: false,
    } } })
    if (path.endsWith('/download')) return route.fulfill({ status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${serverBackupId}.mmsbackup"` }, body: Buffer.from('MMSBACK1 fixture archive') })
    if (path.endsWith('/restore')) {
      const input = request.postDataJSON() as { confirmation: string }
      if (input.confirmation !== 'RESTORE Local Fixture') return route.fulfill({ status: 409, json: { error: { code: 'RESTORE_CONFIRMATION_FAILED', message: 'Type RESTORE Local Fixture exactly to confirm replacement.' } } })
      backupItems = [backupItems[0]!, backupRecord(safetyBackupId, 'pre-restore')]
      return route.fulfill({ json: { ok: true, restoreId: '903c1cf8-e2a1-4a4e-9de4-4536c7796091', backupId: serverBackupId, safetyBackupId, restoredFileCount: 2, restoredDirectoryCount: 1, restoredBytes: 200, completedAt: now, rollbackCleanupPending: false } })
    }
    if (request.method() === 'POST') return route.fulfill({ status: 201, json: { backup: backupRecord(serverBackupId, 'manual') } })
    return route.fulfill({ json: { serverId, items: backupItems, truncated: false, storageUsedBytes: backupItems.length * 512, storageLimitBytes: 107374182400, storageAvailableBytes: 500 * 1024 ** 3, quotaWarning: false, runtimeStatus } })
  })

  const filePath = 'config/server-note.txt'
  let fileText = 'Fixture notes from the managed server.\n'
  let fileHash = 'b'.repeat(64)
  let fileRecoveryText = 'Earlier fixture notes.\n'
  let filePresent = true
  let fileParent = 'config'
  let fileName = 'server-note.txt'
  let folderCreated = false
  let fileRecoveries: Array<{ id: string; path: string; sizeBytes: number; sha256: string; createdAt: string }> = []
  let fileTrash: Array<{ id: string; name: string; originalPath: string; kind: 'file' | 'folder'; sizeBytes: number | null; deletedAt: string }> = []
  const uploadedPaths = new Set<string>()
  const uploadRequests: Array<{ path: string; body: string }> = []
  const renameRequests: Array<{ path: string; newName: string }> = []
  const moveRequests: Array<{ sourcePath: string; destinationDirectory: string }> = []
  const safeFileEntry = (name: string, path: string) => ({ name, path, kind: 'file' as const, sizeBytes: fileText.length, modifiedAt: now, contentState: 'editable' as const, reason: null, canRead: true, canDownload: true, canEdit: true, canRename: true, canTrash: true })
  const fileInventory = (path: string) => ({
    serverId, path, breadcrumbs: path.split('/').filter(Boolean).map((name, index, parts) => ({ name, path: parts.slice(0, index + 1).join('/') })),
    entries: path === '' ? [
      { name: 'config', path: 'config', kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'read-only', reason: null, canRead: false, canDownload: false, canEdit: false, canRename: true, canTrash: true },
      { name: 'server.properties', path: 'server.properties', kind: 'file', sizeBytes: 180, modifiedAt: now, contentState: 'protected', reason: 'Use the typed Properties editor for this configuration file.', canRead: false, canDownload: false, canEdit: false, canRename: false, canTrash: false },
      { name: 'versions', path: 'versions', kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'protected', reason: 'Minecraft runtime files and loader metadata are protected from generic file operations.', canRead: false, canDownload: false, canEdit: false, canRename: false, canTrash: false },
      { name: 'libraries', path: 'libraries', kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'protected', reason: 'Minecraft runtime files and loader metadata are protected from generic file operations.', canRead: false, canDownload: false, canEdit: false, canRename: false, canTrash: false },
      { name: '.fabric', path: '.fabric', kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'protected', reason: 'Minecraft runtime files and loader metadata are protected from generic file operations.', canRead: false, canDownload: false, canEdit: false, canRename: false, canTrash: false },
      { name: 'user_jvm_args.txt', path: 'user_jvm_args.txt', kind: 'file', sizeBytes: 12, modifiedAt: now, contentState: 'protected', reason: 'Minecraft runtime files and loader metadata are protected from generic file operations.', canRead: false, canDownload: false, canEdit: false, canRename: false, canTrash: false },
      ...(fileParent === '' && filePresent ? [safeFileEntry(fileName, fileName)] : []),
      ...Array.from(uploadedPaths).filter((entry) => !entry.includes('/')).map((entry) => ({ name: entry, path: entry, kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'read-only', reason: null, canRead: false, canDownload: false, canEdit: false, canRename: true, canTrash: true })),
    ] : [
      ...(filePresent && path === fileParent ? [safeFileEntry(fileName, `${fileParent ? `${fileParent}/` : ''}${fileName}`)] : []),
      ...(folderCreated ? [{ name: 'notes', path: 'config/notes', kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'read-only', reason: null, canRead: false, canDownload: false, canEdit: false, canRename: true, canTrash: true }] : []),
      ...Array.from(uploadedPaths).filter((entry) => entry.startsWith(`${path}/`) && !entry.slice(path.length + 1).includes('/')).map((entry) => {
        const name = entry.slice(path.length + 1)
        return uploadedPaths.has(`${entry}/`) || Array.from(uploadedPaths).some((other) => other.startsWith(`${entry}/`))
          ? { name, path: entry, kind: 'folder', sizeBytes: null, modifiedAt: now, contentState: 'read-only', reason: null, canRead: false, canDownload: false, canEdit: false, canRename: true, canTrash: true }
          : safeFileEntry(name, entry)
      }),
    ],
    truncated: false, trashCount: fileTrash.length, canCreate: true, canUpload: true, mutationReason: null,
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/files**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname
    const method = request.method()
    if (method === 'GET' && pathname.endsWith('/files/read')) return route.fulfill({ json: { path: filePath, sizeBytes: fileText.length, modifiedAt: now, sha256: fileHash, text: fileText, contentState: 'editable', reason: null } })
    if (method === 'GET' && pathname.endsWith('/files/recoveries')) return route.fulfill({ json: { items: fileRecoveries } })
    if (method === 'GET' && pathname.endsWith('/files/trash')) return route.fulfill({ json: { items: fileTrash } })
    if (method === 'GET' && pathname.endsWith('/files/download')) return route.fulfill({ status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''server-note.txt` }, body: Buffer.from(fileText) })
    if (method === 'GET') return route.fulfill({ json: fileInventory(url.searchParams.get('path') ?? '') })
    if (method === 'PUT') {
      fileRecoveryText = fileText
      fileRecoveries = [{ id: 'f03c1cf8-e2a1-4a4e-9de4-4536c7796091', path: filePath, sizeBytes: fileText.length, sha256: fileHash, createdAt: now }, ...fileRecoveries]
      fileText = (request.postDataJSON() as { text: string }).text
      fileHash = 'd'.repeat(64)
      return route.fulfill({ json: { path: filePath, sizeBytes: fileText.length, modifiedAt: now, sha256: fileHash, text: fileText, contentState: 'editable', reason: null } })
    }
    if (method === 'POST' && pathname.endsWith('/files/recoveries/f03c1cf8-e2a1-4a4e-9de4-4536c7796091/restore')) {
      const previous = fileText
      fileText = fileRecoveryText
      fileRecoveryText = previous
      fileHash = 'e'.repeat(64)
      return route.fulfill({ json: { path: filePath, sizeBytes: fileText.length, modifiedAt: now, sha256: fileHash, text: fileText, contentState: 'editable', reason: null } })
    }
    if (method === 'POST' && pathname.endsWith('/files/trash/f03c1cf8-e2a1-4a4e-9de4-4536c7796091/restore')) {
      fileTrash = []
      filePresent = true
      return route.fulfill({ json: fileInventory('config') })
    }
    if (method === 'POST' && pathname.endsWith('/files/create')) {
      const input = request.postDataJSON() as { path: string; kind: 'file' | 'folder' }
      if (input.path.endsWith('/notes') && input.kind === 'folder') folderCreated = true
      return route.fulfill({ status: 201, json: fileInventory(input.path.includes('/') ? input.path.split('/').slice(0, -1).join('/') : '') })
    }
    if (method === 'POST' && pathname.endsWith('/files/rename')) {
      const input = request.postDataJSON() as { path: string; newName: string }
      renameRequests.push(input)
      fileName = input.newName
      return route.fulfill({ json: fileInventory(fileParent) })
    }
    if (method === 'POST' && pathname.endsWith('/files/move')) {
      const input = request.postDataJSON() as { sourcePath: string; destinationDirectory: string }
      moveRequests.push(input)
      fileParent = input.destinationDirectory
      return route.fulfill({ json: fileInventory(input.sourcePath.split('/').slice(0, -1).join('/')) })
    }
    if (method === 'POST' && pathname.endsWith('/files/upload-batch')) {
      const body = request.postDataBuffer()?.toString('utf8') ?? ''
      uploadRequests.push({ path: url.searchParams.get('path') ?? '', body })
      const marker = body.indexOf('name="manifest"')
      const valueStart = body.indexOf('\r\n\r\n', marker) + 4
      const valueEnd = body.indexOf('\r\n', valueStart)
      const manifest = JSON.parse(body.slice(valueStart, valueEnd)) as { files: string[]; directories: string[] }
      const base = url.searchParams.get('path') ?? ''
      for (const directory of manifest.directories) uploadedPaths.add([base, directory].filter(Boolean).join('/'))
      for (const relativeFile of manifest.files) {
        const parts = relativeFile.split('/')
        for (let index = 1; index < parts.length; index += 1) uploadedPaths.add([base, ...parts.slice(0, index)].filter(Boolean).join('/'))
        uploadedPaths.add([base, relativeFile].filter(Boolean).join('/'))
      }
      return route.fulfill({ status: 201, json: fileInventory(base) })
    }
    if (method === 'POST' && pathname.endsWith('/files/upload')) return route.fulfill({ status: 201, json: fileInventory(url.searchParams.get('path') ?? '') })
    if (method === 'DELETE') {
      const input = request.postDataJSON() as { path: string }
      filePresent = false
      fileTrash = [{ id: 'f03c1cf8-e2a1-4a4e-9de4-4536c7796091', name: 'server-note.txt', originalPath: input.path, kind: 'file', sizeBytes: fileText.length, deletedAt: now }]
      return route.fulfill({ json: { item: fileTrash[0], inventory: fileInventory('config') } })
    }
    return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Unmapped file fixture.' } } })
  })
  let submittedCommand: string | undefined
  let submittedPlayerAction: { action?: string; username?: string } | undefined
  await page.route(`**/api/v1/admin/servers/${serverId}/player-actions`, async (route) => {
    submittedPlayerAction = route.request().postDataJSON() as { action?: string; username?: string }
    return route.fulfill({ json: { state: 'unverified', action: submittedPlayerAction.action, username: submittedPlayerAction.username ?? null, submittedAt: now, confirmedAt: null } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/console`, async (route) => {
    submittedCommand = (route.request().postDataJSON() as { command?: string }).command
    return route.fulfill({ status: 202, json: { ok: true } })
  })
  return {
    serverId,
    setRuntimeStatus(status: string) { runtimeStatus = status; runtimeSettings = { ...runtimeSettings, runtimeStatus: status as typeof runtimeSettings.runtimeStatus } },
    setMaintenance(value: boolean) { maintenance = value },
    get submittedCommand() { return submittedCommand }, get submittedPlayerAction() { return submittedPlayerAction }, get uploadRequests() { return uploadRequests }, get renameRequests() { return renameRequests }, get moveRequests() { return moveRequests },
  }
}

test('first-run administrator setup creates the protected local workspace', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await expect(page).toHaveURL(/\/setup$/)
  await expect(page.getByRole('heading', { name: 'Create your administrator' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-03-setup-desktop.png'), fullPage: true })

  const token = readFileSync(resolve(process.env['MMSMANAGER_DATA_DIR']!, 'bootstrap-token'), 'utf8').trim()
  await page.getByLabel('One-time setup key').fill(token)
  await page.getByLabel('Username').fill('invalid name')
  expect(await page.getByLabel('Username').evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(true)
  await page.getByLabel('Username').fill('stage-admin')
  expect(await page.getByLabel('Username').evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(false)
  await page.getByLabel('Display name').fill('Stage Administrator')
  await page.locator('input[name="password"]').fill(adminPassword)
  await page.getByLabel('Confirm password').fill(adminPassword)
  await page.getByRole('button', { name: 'Create administrator' }).click()
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
  await expect(page.getByText('Local server registry connected')).toHaveCount(0)
  await expect(page.getByText('No servers registered on this computer.')).toBeVisible()
  await page.context().storageState({ path: browserSessionPath })
  await page.screenshot({ path: screenshotPath('stage-03-dashboard-desktop.png'), fullPage: true })
  await page.screenshot({ path: screenshotPath('stage-05a-dashboard-empty-desktop.png'), fullPage: true })
  expect(page.url()).not.toContain('/setup')
})

// Match both hashed production assets and the development server's original modules.
const templatesModule = /\/(?:assets\/templates-[\w-]+\.js|src\/pages\/templates\.tsx)(?:\?|$)/
const editorModule = /\/(?:assets\/file-code-editor-[\w-]+\.js|src\/components\/file-code-editor\.tsx)(?:\?|$)/

test('a stale route chunk leaves the shell usable and an explicit reload restores the direct URL', async ({ page }) => {
  await signIn(page)
  let missing = 0
  await page.route(templatesModule, async (route) => {
    missing++
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Old asset removed' })
  })
  await page.locator('.nav-link[href="/templates"]').click()
  const reload = page.getByRole('button', { name: 'Reload page' })
  await expect(reload).toBeVisible()
  expect(missing).toBe(1)
  await page.locator('.nav-link[href="/"]').click()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible()
  await page.locator('.nav-link[href="/templates"]').click()
  await expect(reload).toBeVisible()
  // Simulate deployment finishing. The old module promise is still rejected.
  await page.unroute(templatesModule)
  await page.evaluate(() => history.replaceState(history.state, '', '/templates?source=deep#saved'))
  const oldDocument = await page.evaluate(() => performance.timeOrigin)
  await reload.click()
  await expect(page.locator('.templates-page, .page-stack').getByRole('heading', { name: 'Templates', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/templates\?source=deep#saved$/)
  expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(oldDocument)
})

test('About presents release identity to administrators and members', async ({ page }) => {
  let mockRole: 'administrator' | 'member' = 'administrator'
  await page.route('**/api/v1/machine/current', (route) => route.fulfill({ json: {
    status: 'collecting', timeZone: 'Etc/UTC', host: null, sample: null,
    lastSuccessfulAt: null, intervalMs: 1000, provenance: 'LOCAL_HOST',
  } }))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const meUrl = new URL('/api/v1/auth/me', page.url()).toString()
  const meResponse = await page.request.get(meUrl)
  expect(meResponse.ok()).toBeTruthy()
  const demoSnapshot = await meResponse.json() as {
    user: { displayName: string; username: string; role: 'administrator' | 'member'; preferences: { language: 'en' | 'ru' } }
    workspace: { displayName: string }
  }
  demoSnapshot.user.displayName = 'Demo Administrator'
  demoSnapshot.user.username = 'demo-admin'
  demoSnapshot.workspace.displayName = 'MMSManager Demo'
  await page.route('**/api/v1/auth/me', (route) => {
    const body = structuredClone(demoSnapshot)
    body.user.role = mockRole
    if (mockRole === 'member') body.user.preferences.language = 'ru'
    return route.fulfill({ json: body })
  })
  await page.reload()
  await page.goto('/settings')
  await page.getByRole('button', { name: 'About', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'MMSManager', level: 3 })).toBeVisible()
  await expect(page.getByText('0.1.0-alpha.4', { exact: true })).toBeVisible()
  await expect(page.getByText('GNU General Public License v3.0 only', { exact: true })).toBeVisible()
  await expect(page.getByText('GPL-3.0-only', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'GitHub author' })).toHaveAttribute('href', 'https://github.com/sqwiziiy')
  await expect(page.getByRole('link', { name: 'Project repository' })).toHaveAttribute('href', 'https://github.com/sqwiziiy/MMSManager')
  expect(await page.title()).toBe('MMSManager')
  const favicon = await page.evaluate(async () => {
    const response = await fetch('/favicon.svg')
    return { status: response.status, type: response.headers.get('content-type'), source: await response.text() }
  })
  expect(favicon.status).toBe(200)
  expect(favicon.type).toContain('image/svg+xml')
  expect(favicon.source).toContain('<svg')

  if (captureReadme || captureReadmeAbout) {
    const directory = resolve(process.cwd(), '../../assets/readme')
    mkdirSync(directory, { recursive: true })
    await page.screenshot({ path: resolve(directory, 'about-desktop.png'), fullPage: true })
  }
  if (captureReadme) {
    const directory = resolve(process.cwd(), '../../assets/readme')
    await page.goto('/servers')
    await expect(page.getByRole('heading', { name: 'Servers', exact: true })).toBeVisible()
    await expect(page.getByText('No local servers registered', { exact: true })).toBeVisible()
    await page.screenshot({ path: resolve(directory, 'servers-desktop.png'), fullPage: true })
    await page.goto('/settings')
    await page.getByRole('button', { name: 'About', exact: true }).click()
  }

  await page.getByRole('button', { name: 'Language & appearance', exact: true }).click()
  await page.getByLabel('Language').selectOption('en')
  await page.getByRole('button', { name: 'About', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'MMSManager', level: 3 })).toBeVisible()
  await expect(page.getByText('Version', { exact: true })).toBeVisible()
  await expect(page.getByText('Developer', { exact: true })).toBeVisible()
  await expect(page.getByText('GNU General Public License v3.0 only', { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Open navigation' }).click()
  const closeNavigation = page.locator('.close-mobile')
  await expect(closeNavigation).toBeVisible()
  await closeNavigation.click()
  await expect(page.locator('.sidebar')).not.toHaveClass(/mobile-open/)
  await expect(page.locator('.mobile-scrim')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.waitForTimeout(250)
  if (captureReadme || captureReadmeMobile) {
    const directory = resolve(process.cwd(), '../../assets/readme')
    await page.screenshot({ path: resolve(directory, 'about-mobile.png'), fullPage: true })
  }

  mockRole = 'member'
  await page.reload()
  await expect(page.getByRole('button', { name: 'О проекте', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'О проекте', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'MMSManager', level: 3 })).toBeVisible()
  await expect(page.getByText('Версия', { exact: true })).toBeVisible()
  await expect(page.getByText('0.1.0-alpha.4', { exact: true })).toBeVisible()
  await expect(page.getByText('Разработчик', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Workspace', exact: true })).toHaveCount(0)
  mockRole = 'administrator'
})

test('backup settings show installed capacity and save configurable limits', async ({ page }) => {
  await signIn(page)
  const defaults = {
    maxArchiveBytes: 20 * 1024 ** 3,
    storageQuotaBytes: 100 * 1024 ** 3,
    maxEntries: 100_000,
    maxDurationMinutes: 30,
    storageUsedBytes: 2 * 1024 ** 3,
    storageAvailableBytes: 500 * 1024 ** 3,
  }
  let settings = { ...defaults }
  let saved: typeof defaults | null = null
  await page.route('**/api/v1/admin/backup-settings', async (route) => {
    if (route.request().method() === 'PATCH') {
      const input = route.request().postDataJSON() as Omit<typeof defaults, 'storageUsedBytes' | 'storageAvailableBytes'>
      saved = { ...settings, ...input }
      settings = saved
    }
    await route.fulfill({ json: settings })
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/settings?section=backup')
  await expect(page.getByRole('button', { name: 'Backup', exact: true })).toBeVisible()
  await expect(page.getByLabel('Maximum archive size')).toHaveValue('20')
  await expect(page.getByLabel('Maximum files and folders')).toHaveValue('100000')
  await expect(page.getByText('2 GiB', { exact: true })).toBeVisible()
  await expect(page.getByText('500 GiB', { exact: true })).toBeVisible()
  await page.getByLabel('Maximum archive size').fill('24')
  await page.getByLabel('Maximum files and folders').fill('200000')
  await page.getByLabel('Maximum operation duration').fill('90')
  await page.locator('.backup-quota-control .account-switch').click()
  await expect(page.getByRole('checkbox', { name: 'Disable shared quota' })).toBeChecked()
  await page.getByRole('button', { name: 'Save backup limits' }).click()
  await expect.poll(() => saved).toMatchObject({
    maxArchiveBytes: 24 * 1024 ** 3,
    storageQuotaBytes: null,
    maxEntries: 200_000,
    maxDurationMinutes: 90,
  })
  await expect(page.getByText('Backup limits were saved.')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'backup settings mobile')
})

test('administrators can restore a retained unregistered server from the Servers page', async ({ page }) => {
  await signIn(page)
  const serverId = 'd4d927f2-bb4a-4f46-a2f5-665ac5ed4771'
  let restored = false
  await page.route('**/api/v1/admin/servers/unregistered', (route) => route.fulfill({ json: {
    servers: restored ? [] : [{ id: serverId, name: 'Retained Fixture', version: '1.21.4', removedAt: '2026-11-25T16:00:00.000Z', folderAvailable: true, restoreBlockedReason: null }],
  } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/restore-registration`, async (route) => {
    expect(route.request().method()).toBe('POST')
    restored = true
    await route.fulfill({ json: { ok: true, serverId } })
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/servers')
  await expect(page.getByRole('heading', { name: 'Unregistered servers' })).toBeVisible()
  const retainedRow = page.locator('.unregistered-server-row')
  await expect(retainedRow.getByText('Retained Fixture')).toBeVisible()
  await expect(retainedRow.getByText('1.21.4')).toBeVisible()
  await expect(retainedRow.getByRole('button', { name: 'Restore' })).toBeEnabled()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'unregistered servers mobile')
  await retainedRow.getByRole('button', { name: 'Restore' }).click()
  await expect(page.locator('.unregistered-server-row')).toHaveCount(0)
  expect(restored).toBe(true)
})

test('administrators can delete a retained registration in English and Russian', async ({ page }) => {
  await signIn(page)
  const retainedId = 'd4d927f2-bb4a-4f46-a2f5-665ac5ed4772'
  const conflictId = 'd4d927f2-bb4a-4f46-a2f5-665ac5ed4773'
  const registrations = [
    { id: retainedId, name: 'Discard Fixture', version: '1.21.4', removedAt: '2026-11-25T16:00:00.000Z', folderAvailable: true, restoreBlockedReason: null },
    { id: conflictId, name: 'Conflict Fixture', version: '1.20.1', removedAt: '2026-11-24T16:00:00.000Z', folderAvailable: true, restoreBlockedReason: 'folder-conflict' },
  ]
  const discarded = new Set<string>()
  let submittedConfirmation: string | undefined
  await page.route('**/api/v1/admin/servers/unregistered', (route) => route.fulfill({ json: { servers: registrations.filter((item) => !discarded.has(item.id)) } }))
  await page.route(`**/api/v1/admin/servers/${retainedId}/registration`, async (route) => {
    expect(route.request().method()).toBe('DELETE')
    submittedConfirmation = (route.request().postDataJSON() as { confirmation: string }).confirmation
    discarded.add(retainedId)
    return route.fulfill({ json: { ok: true, serverId: retainedId, registrationDiscardedAt: new Date().toISOString() } })
  })

  await page.goto('/servers')
  const retainedRow = page.locator('.unregistered-server-row').filter({ hasText: 'Discard Fixture' })
  await expect(retainedRow.getByRole('button', { name: 'Delete registration' })).toBeEnabled()
  await retainedRow.getByRole('button', { name: 'Delete registration' }).click()
  const englishDialog = page.getByRole('dialog', { name: 'Delete registration' })
  await expect(englishDialog.getByText('Server files, backups, history and audit records are kept.')).toBeVisible()
  await englishDialog.locator('input').fill('Discard Fixture')
  await englishDialog.getByRole('button', { name: 'Delete registration' }).click()
  await expect.poll(() => submittedConfirmation).toBe('Discard Fixture')
  await expect(page.locator('.unregistered-server-row').filter({ hasText: 'Discard Fixture' })).toHaveCount(0)
  await expect(page.locator('.unregistered-server-row').filter({ hasText: 'Conflict Fixture' }).getByRole('button', { name: 'Restore' })).toBeDisabled()

  const languageStatus = await page.evaluate(async () => {
    const csrf = document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('mmsmanager_csrf='))
    const token = csrf ? decodeURIComponent(csrf.slice('mmsmanager_csrf='.length)) : ''
    const response = await fetch('/api/v1/profile/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-mms-csrf': token }, body: JSON.stringify({ language: 'ru' }) })
    return response.status
  })
  expect(languageStatus).toBe(200)
  await page.reload()
  const russianConflict = page.locator('.unregistered-server-row').filter({ hasText: 'Conflict Fixture' })
  await expect(page.getByRole('heading', { name: 'Отключённые серверы' })).toBeVisible()
  await expect(russianConflict.getByRole('button', { name: 'Удалить запись' })).toBeEnabled()
  await expect(russianConflict.getByText('Эта папка уже зарегистрирована')).toBeVisible()
  await russianConflict.getByRole('button', { name: 'Удалить запись' }).click()
  const russianDialog = page.getByRole('dialog', { name: 'Удалить запись' })
  await expect(russianDialog.getByText('Файлы сервера, резервные копии, история и аудит сохранятся.')).toBeVisible()
  await russianDialog.getByRole('button', { name: 'Отмена' }).click()
})

test('Stage 5G removes demo records from operational pages', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.request().method()} ${response.url()}`)
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog', { name: 'Search pages' })).toBeVisible()
  await page.getByPlaceholder('Search pages and servers').fill('Machine')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Machine' })).toBeVisible()
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click()
  await expect(page.getByText('Players online').locator('..')).toContainText('0')
  await expect(page.getByText('query unavailable')).toHaveCount(0)

  await page.getByRole('link', { name: 'Servers' }).click()
  await expect(page.getByRole('heading', { name: 'Servers', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /Alder SMP/ })).toHaveCount(0)
  await expect(page.getByText('No local servers registered', { exact: true })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05g-servers-empty-desktop.png'), fullPage: true })
  await page.goto('/servers/alder-smp/overview')
  await expect(page.getByRole('heading', { name: 'Server not found' })).toBeVisible()
  await expect(page.getByText('Alder SMP', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('stage-05g-legacy-server-route-desktop.png'), fullPage: true })
  await page.goto('/activity')
  await expect(page.getByText('Administrator setup completed', { exact: true })).toBeVisible()
  await expect(page.getByText('MiraWoods', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('stage-05g-activity-empty-desktop.png'), fullPage: true })
  await page.goto('/backups')
  await expect(page.getByText('No managed servers available', { exact: true })).toBeVisible()
  await expect(page.getByText('Alder SMP', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('stage-05g-backups-empty-desktop.png'), fullPage: true })
  await page.goto('/templates')
  await expect(page.getByText('No templates saved', { exact: true })).toBeVisible()
  await expect(page.getByText('Survival community', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('stage-05g-templates-empty-desktop.png'), fullPage: true })
  expect(errors).toEqual([])
})

test('admin creates a server through mocked provider responses', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  // This scenario mocks its local inventory and installer; preflight must agree
  // with that isolated empty registry, not a port used by another suite fixture.
  await page.route('**/api/v1/admin/server-installs/port-preflight',r=>{
    expect(r.request().method()).toBe('POST')
    expect(r.request().postDataJSON()).toEqual({port:25565})
    return r.fulfill({json:{port:25565,available:true,reason:'available'}})
  })
  const operationId = '3fc0b937-3e7f-4938-b432-5cc98a529e7c'
  const serverId = 'f03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  let pollCount = 0
  let submitted: Record<string, unknown> | null = null
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [{ path: '/tmp/mmsmanager-e2e-java', version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' }] } }))
  await page.route('**/api/v1/admin/servers', (route) => route.fulfill({ json: { servers: [], managedRoot: '/tmp/mmsmanager-stage3-e2e-servers', importRoots: ['/tmp/mmsmanager-stage3-e2e-servers'] } }))
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const url = new URL(route.request().url())
    return route.fulfill({ json: { software: 'vanilla', versions: ['1.21.4'], loaders: [], experimentalLoaders: [], builds: [], installerVersion: null, requiredJavaMajor: url.searchParams.has('version') ? 21 : null } })
  })
  await page.route('**/api/v1/admin/server-installs', async (route) => {
    if (route.request().method() === 'POST') {
      submitted = route.request().postDataJSON() as Record<string, unknown>
      return route.fulfill({ status: 202, json: { operation: { id: operationId, name: 'Local community server', directoryName: 'community-server', software: 'vanilla', version: '1.21.4', loaderVersion: null, status: 'pending', progress: 1, phase: 'queued', installerLog: '', serverId: null, artifactUrl: null, artifactSize: null, artifactSha256: null, checksumType: null, error: null, partialDirectory: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } })
    }
    return route.fulfill({ json: { operations: [] } })
  })
  await page.route(`**/api/v1/admin/server-installs/${operationId}`, (route) => {
    pollCount += 1
    const completed = pollCount > 1
    return route.fulfill({ json: { operation: { id: operationId, name: 'Local community server', directoryName: 'community-server', software: 'vanilla', version: '1.21.4', loaderVersion: null, status: completed ? 'completed' : 'downloading', progress: completed ? 100 : 48, phase: completed ? 'complete' : 'downloading', installerLog: '', serverId: completed ? serverId : null, artifactUrl: completed ? 'https://piston-data.mojang.com/server.jar' : null, artifactSize: completed ? 9 : null, artifactSha256: completed ? 'a'.repeat(64) : null, checksumType: completed ? 'sha256' : null, error: null, partialDirectory: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } })
  })
  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Create server' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByLabel('Minecraft version')).toBeEnabled()
  await expect(page.getByText('Required Java version 21+')).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByText('New server · stopped after install')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-04b-install-review-desktop.png') })
  await page.getByRole('button', { name: 'Install server' }).click()
  await expect(page.getByText('Installation in progress')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-04b-install-progress-desktop.png') })
  await expect(page.getByText('Installation complete')).toBeVisible({ timeout: 5000 })
  expect(submitted).toMatchObject({ software: 'vanilla', version: '1.21.4', eulaAccepted: false, directoryName: 'community-server' })
  expect(page.url()).not.toContain('/servers/')
  await page.getByRole('button', { name: 'Open server' }).click()
  await expect(page.getByRole('dialog', { name: 'Create server' })).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  const mobileWizard = page.getByRole('dialog', { name: 'Create server' })
  await expect(mobileWizard).toBeVisible()
  await expectNoHorizontalOverflow(page, 'mobile install wizard details')
  await page.screenshot({ path: screenshotPath('stage-04b-install-mobile.png'), animations: 'disabled' })
  await mobileWizard.getByRole('button', { name: 'Continue' }).click()
  await expect(mobileWizard.getByLabel('Minecraft version')).toBeVisible()
  await expectNoHorizontalOverflow(page, 'mobile install wizard software')
})

test('Forge and NeoForge choices show official builds and fit the mobile setup wizard', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [{ path: '/tmp/mmsmanager-e2e-java', version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' }] } }))
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    const software = query.get('software') ?? 'vanilla'
    const version = query.get('version')
    const versions = software === 'neoforge' ? ['1.21.1'] : software === 'forge' ? ['1.20.1'] : ['1.21.4']
    const loaders = software === 'forge' && version ? ['47.4.28'] : software === 'neoforge' && version ? ['21.1.268'] : []
    return route.fulfill({ json: { software, versions, loaders, experimentalLoaders: [], builds: [], installerVersion: null, verifiedLoader: query.get('loaderVersion') ?? undefined, requiredJavaMajor: version ? (version === '1.20.1' ? 17 : 21) : null } })
  })
  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Create server' })
  await dialog.getByLabel('New directory name').fill('forge-preview')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('heading', { name: 'Mod loaders' })).toBeVisible()
  await expect(dialog.locator('.software-option.unsupported[aria-disabled="true"]')).toHaveCount(3)
  await expect(dialog.getByRole('button', { name: /Forge Official Forge mod loader/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /NeoForge Community-led Forge successor/ })).toBeVisible()
  if (captureReadmeLoaders) {
    const directory = resolve(process.cwd(), '../../assets/readme')
    mkdirSync(directory, { recursive: true })
    await dialog.screenshot({ path: resolve(directory, 'server-software.png'), animations: 'disabled' })
  }
  await dialog.getByRole('button', { name: /Forge Official Forge mod loader/ }).click()
  await expect(dialog.getByLabel('Minecraft version')).toHaveValue('1.20.1')
  await expect(dialog.getByLabel('Forge version')).toHaveValue('47.4.28')
  await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled()
  await expect(dialog.locator('.software-option.selected img')).toBeVisible()
  await expect(dialog.getByText('The installer runs from its official provider in a private, resource-limited folder.', { exact: false })).toBeVisible()
  await page.screenshot({ path: screenshotPath('forge-loader-wizard-desktop.png'), fullPage: true, animations: 'disabled' })

  await dialog.getByRole('button', { name: /NeoForge Community-led Forge successor/ }).click()
  await expect(dialog.getByLabel('Minecraft version')).toHaveValue('1.21.1')
  await expect(dialog.getByLabel('NeoForge version')).toHaveValue('21.1.268')
  await page.setViewportSize({ width: 390, height: 844 })
  await dialog.getByLabel('NeoForge version').scrollIntoViewIfNeeded()
  await expect(dialog.getByLabel('NeoForge version')).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(1)
  await page.screenshot({ path: screenshotPath('forge-loader-wizard-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('failed installs preserve partial files and retry into a new directory', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  // This scenario mocks its local inventory and installer; preflight must agree
  // with that isolated empty registry, not a port used by another suite fixture.
  await page.route('**/api/v1/admin/server-installs/port-preflight',r=>{
    expect(r.request().method()).toBe('POST')
    expect(r.request().postDataJSON()).toEqual({port:25565})
    return r.fulfill({json:{port:25565,available:true,reason:'available'}})
  })
  const failedId = '4fc0b937-3e7f-4938-b432-5cc98a529e7c'
  const completedId = '5fc0b937-3e7f-4938-b432-5cc98a529e7c'
  const serverId = '6fc0b937-3e7f-4938-b432-5cc98a529e7c'
  const sent: Record<string, unknown>[] = []
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [{ path: '/tmp/mmsmanager-e2e-java', version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' }] } }))
  await page.route('**/api/v1/admin/servers', (route) => route.fulfill({ json: { servers: [], managedRoot: '/tmp/mmsmanager-stage3-e2e-servers', importRoots: ['/tmp/mmsmanager-stage3-e2e-servers'] } }))
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const url = new URL(route.request().url())
    return route.fulfill({ json: { software: 'vanilla', versions: ['1.21.4'], loaders: [], experimentalLoaders: [], builds: [], installerVersion: null, requiredJavaMajor: url.searchParams.has('version') ? 21 : null } })
  })
  await page.route('**/api/v1/admin/server-installs', async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { operations: [] } })
    const input = route.request().postDataJSON() as Record<string, unknown>
    sent.push(input)
    const id = sent.length === 1 ? failedId : completedId
    return route.fulfill({ status: 202, json: { operation: { id, name: 'Retry Fixture', directoryName: input['directoryName'], software: 'vanilla', version: '1.21.4', loaderVersion: null, status: 'pending', progress: 1, phase: 'queued', installerLog: '', serverId: null, artifactUrl: null, artifactSize: null, artifactSha256: null, checksumType: null, error: null, partialDirectory: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } })
  })
  await page.route(`**/api/v1/admin/server-installs/${failedId}`, (route) => route.fulfill({ json: { operation: { id: failedId, name: 'Retry Fixture', directoryName: 'retry-fixture', software: 'vanilla', version: '1.21.4', loaderVersion: null, status: 'failed', progress: 50, phase: 'failed', installerLog: '', serverId: null, artifactUrl: null, artifactSize: null, artifactSha256: null, checksumType: null, error: { code: 'CHECKSUM_MISMATCH', message: 'The provider checksum did not match.' }, partialDirectory: '/tmp/mmsmanager-stage3-e2e-servers/retry-fixture', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } }))
  await page.route(`**/api/v1/admin/server-installs/${completedId}`, (route) => route.fulfill({ json: { operation: { id: completedId, name: 'Retry Fixture', directoryName: String(sent[1]?.['directoryName'] ?? 'retry-fixture-2'), software: 'vanilla', version: '1.21.4', loaderVersion: null, status: 'completed', progress: 100, phase: 'complete', installerLog: '', serverId, artifactUrl: 'https://piston-data.mojang.com/server.jar', artifactSize: 9, artifactSha256: 'b'.repeat(64), checksumType: 'sha256', error: null, partialDirectory: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } }))

  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Create server' })
  await dialog.getByLabel('New directory name').fill('retry-fixture')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByLabel('Minecraft version')).toBeEnabled()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Install server' }).click()
  await expect(dialog.getByText('Installation stopped')).toBeVisible({ timeout: 5000 })
  await expect(dialog.getByText('Partial files were preserved for review under the managed root.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Review and retry' }).click()
  const retryDirectory = await dialog.getByLabel('New directory name').inputValue()
  expect(retryDirectory).toMatch(/^retry-fixture-retry-/)
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByLabel('Minecraft version')).toBeEnabled()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Install server' }).click()
  await expect(dialog.getByText('Installation complete')).toBeVisible({ timeout: 5000 })
  expect(sent).toHaveLength(2)
  expect(sent[0]?.['directoryName']).toBe('retry-fixture')
  expect(sent[1]?.['directoryName']).toBe(retryDirectory)
})

test('admin imports a disposable local folder through a read-only preview', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const serverDirectory = join(process.env['MMSMANAGER_DATA_DIR']!, 'servers', 'e2e-import')
  mkdirSync(serverDirectory, { recursive: true })
  writeFileSync(join(serverDirectory, 'server.properties'), '# fixture only\nserver-port=25571\n')
  writeFileSync(join(serverDirectory, 'server.jar'), 'not a real Minecraft archive')

  await page.goto('/servers')
  await page.getByRole('button', { name: 'Import from ZIP' }).click()
  const importDialog = page.getByRole('dialog', { name: 'Import a server archive' })
  await importDialog.getByText('Advanced: register a folder already on this machine').click()
  await importDialog.getByRole('button', { name: 'Register host folder' }).click()
  const dialog = page.getByRole('dialog', { name: 'Register a server folder' })
  await dialog.getByLabel('Server folder path').fill(serverDirectory)
  await dialog.getByRole('button', { name: 'Inspect folder' }).click()
  await expect(dialog.getByText('Vanilla')).toBeVisible()
  await expect(dialog.getByText('25571')).toBeVisible()
  await expect(dialog.locator('.server-import-facts').getByText('Not found').first()).toBeVisible()
  await dialog.getByLabel('Display name').fill('Temporary Smoke Server')
  await page.screenshot({ path: screenshotPath('stage-04a-import-dialog-desktop.png') })
  await dialog.getByRole('button', { name: 'Add to inventory' }).click()
  await expect(page.getByText('Temporary Smoke Server')).toBeVisible()
  await expect(page.getByText(serverDirectory, { exact: true })).toHaveCount(0)
  expect(existsSync(join(serverDirectory, 'server.properties'))).toBe(true)
  expect(existsSync(join(serverDirectory, 'server.jar'))).toBe(true)
  expect(existsSync(join(serverDirectory, 'eula.txt'))).toBe(false)
  await page.screenshot({ path: screenshotPath('stage-04a-servers-desktop.png'), fullPage: true })

  await setBackupVisualPreferences(page, 'en', 'dark')
  const importedServer = page.getByRole('link', { name: /Temporary Smoke Server/ })
  const overview = await importedServer.getAttribute('href')
  expect(overview).toMatch(/^\/servers\/[0-9a-f-]{36}\/overview$/)
  await page.goto(overview!)
  const providerResponse = await page.request.get(`/api/v1${overview!.replace(/\/overview$/, '/provider')}`)
  expect(providerResponse.ok()).toBe(true)
  expect(await providerResponse.json()).toMatchObject({
    provider: { id: 'local', capabilities: expect.arrayContaining(['lifecycle', 'worldTrash', 'backups']) },
  })
  const facts = page.locator('.local-detail-facts').filter({ hasText: 'Server provider' })
  await expect(facts.getByText('Local host', { exact: true })).toBeVisible()
  await expect(facts.getByText('Read only', { exact: true })).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDir, 'server-provider-en-dark-desktop.png'), fullPage: true, animations: 'disabled' })

  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(overview!)
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await expect(page.getByText('Провайдер сервера', { exact: true }).locator('..')).toContainText('Локальный хост')
    await expectNoHorizontalOverflow(page, 'imported server provider at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'server-provider-ru-light-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally {
    await setBackupVisualPreferences(page, 'en', 'dark')
  }
})

test('local server overview, console and visual properties use mocked API data', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const fixture = await mockLocalServer(page, 'running', {}, 2)
  await page.goto('/servers')
  await page.getByRole('link', { name: /Local Fixture/ }).click()
  await expect(page.getByRole('heading', { name: 'Local Fixture' })).toBeVisible()
  await expect(page.getByText('Running', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Players online').locator('..')).toContainText('3')
  await page.screenshot({ path: screenshotPath('stage-04c-local-server-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 780, height: 900 })
  const instanceFacts = page.locator('.local-detail-grid .card').filter({ has: page.getByRole('heading', { name: 'Instance configuration' }) })
  await expect(instanceFacts.getByText('Configured port')).toBeVisible()
  const clipped = await page.locator('.local-detail-grid .local-detail-facts strong, .local-runtime-metrics strong').evaluateAll((values) =>
    values.filter((value) => value.scrollWidth > value.clientWidth + 1).map((value) => value.textContent),
  )
  expect(clipped).toEqual([])
  await expectNoHorizontalOverflow(page, 'server overview at intermediate width')
  await page.screenshot({ path: screenshotPath('server-overview-intermediate.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByRole('link', { name: 'Players' }).click()
  await expect(page.getByRole('heading', { name: 'Online identities' })).toBeVisible()
  await expect(page.getByText('FixturePlayer', { exact: true })).toBeVisible()
  await expect(page.getByText('The status ping never proves player identities', { exact: false })).toBeVisible()
  await page.getByLabel('Player action').selectOption('ban')
  await page.getByLabel('Minecraft username').fill('FixturePlayer')
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: 'Send player command' }).click()
  await expect.poll(() => fixture.submittedPlayerAction).toEqual({ action: 'ban', username: 'FixturePlayer' })
  await expect(page.getByText(/command was sent, but the server response was not recognized/)).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05a-local-players-desktop.png'), fullPage: true })
  await page.getByRole('link', { name: 'Overview' }).click()

  await page.getByRole('link', { name: 'Console' }).click()
  await expect(page.getByText('Connected to owned process')).toBeVisible()
  await expect(page.getByText('Done (1.2s)! For help, type "help"')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-04c-local-console-desktop.png'), fullPage: true })
  await page.getByRole('textbox', { name: 'Minecraft server command' }).fill('say browser fixture')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect.poll(() => fixture.submittedCommand).toBe('say browser fixture')

  await page.getByRole('link', { name: 'Logs' }).click()
  await expect(page.getByRole('heading', { name: 'Process output' })).toBeVisible()
  await expect(page.getByText('Done (1.2s)! For help, type "help"').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-04c-local-logs-desktop.png'), fullPage: true })

  await page.getByRole('link', { name: 'Properties' }).click()
  await expect(page.getByRole('heading', { name: 'Server properties', level: 3 })).toBeVisible()
  await expect(page.getByText('Unrecognized keys', { exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Basic properties' })).toBeVisible()
  await page.getByLabel('Message of the day').fill('Changed in browser fixture')
  await page.getByRole('tab', { name: 'Advanced properties' }).click()
  await expect(page.getByText('Operator command level', { exact: true })).toBeVisible()
  const hardcoreToggle = page.getByRole('checkbox', { name: /Hardcore/ })
  await page.locator('label.property-toggle').filter({ has: hardcoreToggle }).click()
  await page.getByRole('button', { name: 'Save properties' }).click()
  await expect(page.getByText('Saved with a recovery copy.')).toBeVisible()
  await expect(page.getByText('Restart required').first()).toBeVisible()
  await expect(hardcoreToggle).toBeChecked()
  await expect(page.getByText('Saved in file').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-06hr-properties-advanced-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('tab', { name: 'Basic properties' }).click()
  await expect(page.getByLabel('Message of the day')).toHaveValue('Changed in browser fixture')
  await expect(page.locator('#property-viewDistance')).toHaveValue('2')
  await page.getByRole('button', { name: 'Preview restore' }).click()
  const propertyRestore = page.getByRole('dialog', { name: 'Restore properties' })
  await expect(propertyRestore.getByText('A previous fixture message')).toBeVisible()
  await expect(propertyRestore.getByText('The server is running. Restored values apply after its next restart.')).toBeVisible()
  await propertyRestore.getByRole('button', { name: 'Restore this version' }).click()
  await expect(page.getByLabel('Message of the day')).toHaveValue('A previous fixture message')
  await page.screenshot({ path: screenshotPath('stage-04d-properties-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('tab', { name: 'Advanced properties' }).click()
  await expect(hardcoreToggle).toBeChecked()
  await expectNoHorizontalOverflow(page, 'advanced properties mobile')
  await page.screenshot({ path: screenshotPath('stage-06hr-properties-advanced-mobile.png'), fullPage: true, animations: 'disabled' })
})

const launchControlFixtures: Array<{ software: LocalServerFixtureOverrides['software']; version: string; jarName: string | null }> = [
  { software: 'vanilla', version: '1.21.4', jarName: 'server.jar' },
  { software: 'fabric', version: '1.21.4', jarName: 'fabric-server-launch.jar' },
  { software: 'forge', version: '1.20.1', jarName: null },
  { software: 'neoforge', version: '1.21.1', jarName: null },
  { software: 'paper', version: '1.21.4', jarName: 'server.jar' },
]

for (const launchFixture of launchControlFixtures) {
  test(`${launchFixture.software} server can start from its detail page`, async ({ page }) => {
    await signIn(page)
    const fixture = await mockLocalServer(page, 'stopped', launchFixture)
    let startRequests = 0
    await page.route(`**/api/v1/admin/servers/${fixture.serverId}/start`, async (route) => {
      expect(route.request().method()).toBe('POST')
      startRequests += 1
      fixture.setRuntimeStatus('running')
      const now = new Date().toISOString()
      return route.fulfill({ json: { runtime: {
        serverId: fixture.serverId, status: 'running', startedAt: now, uptimeSeconds: 0, memoryRssBytes: null,
        cpuPercent: null, ready: true, playersOnline: null, eula: 'accepted', configuredPort: 25565, processPort: 25565,
        portStatus: 'valid', portErrorCode: null, restartRequired: false, lastExitCode: null, errorMessage: null,
      } } })
    })

    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Start server' })).toHaveCount(0)
    await page.goto('/servers')
    await expect(page.getByRole('heading', { name: 'Servers', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Start server' })).toHaveCount(0)
    await page.getByRole('link', { name: /Local Fixture/ }).click()
    const start = page.getByRole('button', { name: 'Start server' })
    await expect(start).toBeEnabled()
    await start.click()
    await expect.poll(() => startRequests).toBe(1)
    await expect(page.getByRole('heading', { name: 'Local Fixture' })).toBeVisible()
  })
}

const startBlockerFixtures = [
  { name: 'EULA', overrides: { eula: 'not-accepted' as const }, message: 'EULA acceptance is required' },
  { name: 'Java', overrides: { javaMajor: null }, message: 'A verified Java runtime is required to start this server.' },
  { name: 'JAR', overrides: { software: 'vanilla' as const, jarName: null }, message: 'The registered server JAR is missing.' },
]

for (const blocker of startBlockerFixtures) {
  test(`server start controls explain the ${blocker.name} blocker`, async ({ page }) => {
    await signIn(page)
    const fixture = await mockLocalServer(page, 'stopped', blocker.overrides)
    await page.goto(`/servers/${fixture.serverId}/overview`)
    await expect(page.getByRole('button', { name: 'Start server' })).toBeDisabled()
    await expect(page.getByText(blocker.message)).toBeVisible()
  })
}

test('Start stays disabled during maintenance and returns after the fence clears', async ({ page }) => {
  await signIn(page)
  const fixture = await mockLocalServer(page, 'stopped')
  fixture.setMaintenance(true)
  await page.goto('/servers/'+fixture.serverId+'/overview')
  const start = page.getByRole('button', { name: 'Start server', exact: true })
  await expect(start).toBeDisabled()
  await expect(page.getByText('Start is blocked by server maintenance or required recovery.', { exact: true })).toBeVisible()
  fixture.setMaintenance(false)
  await expect(start).toBeEnabled({ timeout: 8500 })
})

test('an Agent maintenance generation disables Start without inventing a running game', async ({ page }) => {
  await signIn(page)
  const [nodeId, serverId] = [randomUUID(), randomUUID()]
  let maintenance = true
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Maintenance fixture node', online: true, filesOnline: true, worldsOnline: true,
    servers: [{ id: serverId, name: 'Stopped Maintenance Fixture', software: 'vanilla', version: '1.21.4',
      port: 25566, state: 'stopped', lastExitCode: null, managed: true,
      generation: maintenance ? 'maintenance:stopped:-:-' : 'stopped:-:-' }],
  }] } }))
  await page.goto('/servers/nodes/'+nodeId+'/'+serverId+'/overview')
  const workspace = page.getByTestId('server-workspace')
  const start = workspace.getByRole('button', { name: 'Start', exact: true })
  await expect(start).toBeDisabled()
  await expect(workspace.getByText('Start is blocked by server maintenance or required recovery.', { exact: true })).toBeVisible()
  maintenance = false
  await expect(start).toBeEnabled({ timeout: 8500 })
})

test('server software settings list supported loaders and require compatibility acknowledgement', async ({ page }) => {
  await signIn(page)
  const fixture = await mockLocalServer(page, 'stopped')
  await page.route(`**/api/v1/admin/servers/${fixture.serverId}/software`, (route) => route.fulfill({ json: { detection: {
    serverId: fixture.serverId, registeredSoftware: 'paper', registeredVersion: '1.21.4', detectedSoftware: 'paper',
    detectedVersion: '1.21.4', loaderVersion: null, launchStrategy: 'jar', jarName: 'server.jar', registrationMatches: true, rollbackAvailable: false,
  } } }))
  await page.route('**/api/v1/admin/server-installs/catalog**', (route) => {
    const software = new URL(route.request().url()).searchParams.get('software') ?? 'vanilla'
    return route.fulfill({ json: { software, versions: ['1.21.4'], loaders: [], experimentalLoaders: [], builds: software === 'paper' ? [123] : [], installerVersion: null, requiredJavaMajor: 21 } })
  })
  await page.goto(`/servers/${fixture.serverId}/software`)
  await expect(page.getByRole('heading', { name: 'Installed server software' })).toBeVisible()
  await expect(page.getByLabel('Server software').locator('option')).toHaveText(['Vanilla', 'Fabric', 'Forge', 'NeoForge', 'Paper'])
  await expect(page.getByText(/Mods, plugins and worlds may not be compatible/)).toBeVisible()
  const replace = page.getByRole('button', { name: 'Create backup and replace software' })
  await expect(replace).toBeDisabled()
  await page.getByRole('checkbox', { name: /I understand compatibility may change/ }).check()
  await page.getByRole('textbox', { name: /Type the exact server name to confirm/ }).fill('Local Fixture')
  await expect(replace).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Check installed software' })).toBeVisible()
})

test('R7 console follows active output and keeps stopped history read only', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  await page.goto(`/servers/${serverId}/console`)
  const consoleView = page.locator('.local-console-output')
  await expect(page.getByText('Connected to owned process')).toBeVisible()
  await expect.poll(() => consoleView.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  await expect.poll(() => consoleView.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(10)
  await consoleView.evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll')) })
  await expect(page.getByRole('button', { name: 'Auto-follow off' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Jump to latest/ })).toBeVisible({ timeout: 5000 })
  await page.getByRole('button', { name: /Jump to latest/ }).click()
  await expect(page.getByRole('button', { name: 'Auto-follow on' })).toBeVisible()
  await expect.poll(() => consoleView.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(10)
  await page.getByRole('link', { name: 'Logs' }).click()
  await expect(page.getByLabel('Choose process session')).toBeVisible()
  await expect(page.getByText('Done (1.2s)! For help, type "help"')).toBeVisible()
  await expectNoHorizontalOverflow(page, 'R7 process logs desktop')
  await page.screenshot({ path: screenshotPath('stage-06hr-live-logs-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/servers/${serverId}/console`)
  await expect(page.getByRole('textbox', { name: 'Minecraft server command' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'R7 console mobile')
  await page.screenshot({ path: screenshotPath('stage-06hr-live-console-mobile.png'), fullPage: true, animations: 'disabled' })

  const stoppedPage = await page.context().newPage()
  try {
    const stoppedFixture = await mockLocalServer(stoppedPage, 'stopped')
    await stoppedPage.goto(`/servers/${stoppedFixture.serverId}/console`)
    await expect(stoppedPage.getByText('Console unavailable', { exact: true })).toBeVisible()
    await expect(stoppedPage.getByRole('link', { name: 'Console' })).toHaveCount(0)
    await expect(stoppedPage.getByRole('link', { name: 'Logs' })).toBeVisible()
    await stoppedPage.goto(`/servers/${stoppedFixture.serverId}/logs`)
    await expect(stoppedPage.getByText('Done (1.2s)! For help, type "help"')).toBeVisible()
    await stoppedPage.goto(`/servers/${stoppedFixture.serverId}/players`)
    await expect(stoppedPage.getByText('Players unavailable', { exact: true })).toBeVisible()
    await expect(stoppedPage.getByRole('button', { name: 'Refresh list' })).toHaveCount(0)
    await expectNoHorizontalOverflow(stoppedPage, 'R7 stopped server players')
  } finally { await stoppedPage.close() }
})

test('R8 administrators can grant server permissions with dependent access enabled', async ({ page }) => {
  test.setTimeout(60_000)
  await signIn(page)
  await page.goto('/users')
  await page.getByRole('button', { name: 'Add user' }).click()
  const addMember = page.getByRole('dialog', { name: 'Add a user' })
  await addMember.getByLabel('Username').fill('r8-member')
  await addMember.getByLabel('Display name').fill('R8 Member')
  await addMember.getByLabel('Initial password').fill(memberPassword)
  await addMember.getByLabel('Role').selectOption('member')
  await addMember.getByRole('button', { name: 'Create user' }).click()
  await expect(page.locator('.account-users-table .data-table-row').filter({ hasText: '@r8-member' })).toBeVisible()
  const { serverId } = await mockLocalServer(page, 'stopped')
  const allCapabilities = {
    viewServer: true, viewLogs: true, sendConsoleCommands: false, controlLifecycle: false, startServer: true, stopServer: true, restartServer: true, viewPlayers: true,
    moderatePlayers: true, viewMods: true, manageMods: true, viewFiles: true, manageFiles: true,
    viewSettings: true, manageSettings: true, viewWorlds: true, viewBackups: true, createBackups: true,
  }
  let memberPermissions = Object.fromEntries(Object.keys(allCapabilities).map((key) => [key, false])) as typeof allCapabilities
  let savedPayload: { userId: string; permissions: typeof allCapabilities } | null = null
  let administrator = true
  const members = () => [{ userId: 'b13c1cf8-e2a1-4a4e-9de4-4536c7796091', username: 'r8-member', displayName: 'R8 Member', role: 'member', enabled: true, permissions: memberPermissions }]
  await page.route(`**/api/v1/servers/${serverId}/access`, (route) => route.fulfill({ json: { administrator, permissions: administrator ? allCapabilities : memberPermissions } }))
  await page.route(`**/api/v1/admin/servers/${serverId}/access`, async (route) => {
    if (route.request().method() === 'PUT') {
      savedPayload = route.request().postDataJSON() as { userId: string; permissions: typeof allCapabilities }
      memberPermissions = savedPayload.permissions
    }
    return route.fulfill({ json: { users: members() } })
  })
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto(`/servers/${serverId}/access`)
  await expect(page.getByRole('heading', { name: 'Access policy' })).toBeVisible()
  const backupsGroup = page.getByRole('checkbox', { name: 'Backups' })
  await expect(backupsGroup).not.toBeChecked()
  await page.getByRole('button', { name: 'Advanced' }).click()
  const viewBackups = page.getByRole('checkbox', { name: /View backup inventory/ })
  const createBackups = page.getByRole('checkbox', { name: /Create backups/ })
  await createBackups.check()
  await expect(viewBackups).toBeChecked()
  await page.getByRole('button', { name: 'Basic' }).click()
  await expect(backupsGroup).toBeChecked()
  await page.getByRole('button', { name: 'Advanced' }).click()
  await expect(viewBackups).toBeChecked()
  await expect(createBackups).toBeChecked()
  await createBackups.uncheck()
  await page.getByRole('button', { name: 'Basic' }).click()
  await expect(backupsGroup).toHaveAttribute('aria-checked', 'mixed')
  await backupsGroup.check()
  await expect(backupsGroup).toBeChecked()
  await page.getByRole('button', { name: 'Advanced' }).click()
  await expect(viewBackups).toBeChecked()
  await expect(createBackups).toBeChecked()
  await expect(page.getByText('Unrestricted Minecraft console commands', { exact: true })).toHaveCount(1)
  await expect(page.getByText('Administrator only', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save permissions' })).toBeEnabled()
  await page.getByRole('button', { name: 'Save permissions' }).click()
  await expect(page.getByText('Permissions saved and active immediately.')).toBeVisible()
  expect(savedPayload).toMatchObject({ userId: 'b13c1cf8-e2a1-4a4e-9de4-4536c7796091', permissions: { viewServer: true, viewBackups: true, createBackups: true } })
  await page.screenshot({ path: screenshotPath('r8-access-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  let appearance = page.locator('form.appearance-form')
  await appearance.locator('select').nth(0).selectOption('ru')
  await appearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await page.goto(`/servers/${serverId}/access`)
  await expect(page.getByRole('heading', { name: 'Правила доступа' }).first()).toBeVisible()
  await expect(page.getByText('Доступ к серверу', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Сохранить права' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Базовый' })).toBeVisible()
  await page.getByRole('button', { name: 'Расширенный' }).click()
  await expect(page.getByText('Неограниченные команды консоли Minecraft', { exact: true })).toBeVisible()
  await expect(page.getByText('Только администраторам', { exact: true }).first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('r8-access-admin-ru-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'R8 Access policy at 390px')
  await page.screenshot({ path: screenshotPath('r8-access-admin-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Язык и оформление' }).click()
  appearance = page.locator('form.appearance-form')
  await appearance.locator('select').nth(0).selectOption('en')
  await appearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await signOut(page)
  administrator = false
  await signIn(page, 'r8-member', memberPassword)
  await page.goto(`/servers/${serverId}/access`)
  await expect(page.getByRole('heading', { name: 'Your server permissions' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Choose member account' })).toHaveCount(0)
  await expect(page.getByText('Create backups', { exact: true })).toBeVisible()
  await expect(page.getByText('Granted', { exact: true })).toHaveCount(3)
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  appearance = page.locator('form.appearance-form')
  await appearance.locator('select').nth(0).selectOption('ru')
  await appearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await page.goto(`/servers/${serverId}/access`)
  await expect(page.getByRole('heading', { name: 'Правила доступа' }).first()).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Ваши права на сервер' })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'R8 Access at 390px')
  await page.screenshot({ path: screenshotPath('r8-access-member-ru-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('R3 sidebar preference survives rapid toggles, keyboard, navigation and reload', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  const frame = page.locator('.app-frame')
  const toggle = page.locator('.collapse-sidebar')
  const initiallyCollapsed = await frame.evaluate((element) => element.classList.contains('sidebar-collapsed'))
  expect(await frame.evaluate((element) => getComputedStyle(element).transitionDuration)).toContain('0.28s')
  await toggle.click()
  await toggle.click()
  await expect(frame).toHaveClass(initiallyCollapsed ? /sidebar-collapsed/ : /(?!.*sidebar-collapsed)/)
  await expect(toggle).toHaveAttribute('aria-busy', 'false')
  await page.reload()
  await expect(frame).toHaveClass(initiallyCollapsed ? /sidebar-collapsed/ : /(?!.*sidebar-collapsed)/)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reducedDurationMs = await frame.evaluate((element) => {
    const duration = getComputedStyle(element).transitionDuration.split(',')[0]!.trim()
    const value = Number.parseFloat(duration)
    return duration.endsWith('ms') ? value : value * 1000
  })
  expect(reducedDurationMs).toBeLessThanOrEqual(0.02)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  if (await frame.evaluate(element => element.classList.contains('sidebar-collapsed'))) {
    await page.getByRole('button', { name: 'Expand sidebar' }).click()
    await expect(toggle).toHaveAttribute('aria-busy', 'false')
  }
  await frame.evaluate(element => {
    // Capture the real CSS transition, not an arbitrary wall-clock frame under CI load.
    element.addEventListener('transitionrun', function capture(event: Event) {
      if (!(event instanceof TransitionEvent) || event.target !== element || event.propertyName !== 'grid-template-columns') return
      const animation = element.getAnimations().find(value => value instanceof CSSTransition && value.transitionProperty === event.propertyName)
      const duration = animation?.effect?.getComputedTiming().activeDuration
      if (!animation || typeof duration !== 'number' || duration <= 0) return
      element.removeEventListener('transitionrun', capture)
      animation.pause()
      animation.currentTime = duration / 2
      element.setAttribute('data-test-sidebar-intermediate', getComputedStyle(element).gridTemplateColumns.split(' ')[0] ?? '')
      animation.play()
    })
  })
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect(frame).toHaveClass(/sidebar-collapsed/)
  await expect(frame).toHaveAttribute('data-test-sidebar-intermediate', /px$/)
  const sidebarTrackDuringCollapse = Number.parseFloat((await frame.getAttribute('data-test-sidebar-intermediate'))!)
  expect(sidebarTrackDuringCollapse).toBeGreaterThan(76)
  expect(sidebarTrackDuringCollapse).toBeLessThan(256)
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false')
  await page.goto('/settings')
  await expect(page.locator('.app-frame')).toHaveClass(/sidebar-collapsed/)
  await page.reload()
  await expect(page.locator('.app-frame')).toHaveClass(/sidebar-collapsed/)
  await page.getByRole('button', { name: 'Expand sidebar' }).click()
  await expect(page.locator('.app-frame')).not.toHaveClass(/sidebar-collapsed/)
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await page.reload()
  await expect(page.locator('.app-frame')).toHaveClass(/sidebar-collapsed/)
  await page.getByRole('button', { name: 'Expand sidebar' }).click()
  await page.reload()
  await expect(page.locator('.app-frame')).not.toHaveClass(/sidebar-collapsed/)
  await page.locator('.collapse-sidebar').focus()
  await page.keyboard.press('Enter')
  await expect(frame).toHaveClass(/sidebar-collapsed/)
  await expect(toggle).toHaveAttribute('aria-busy', 'false')
  await page.keyboard.press('Enter')
  await expect(frame).not.toHaveClass(/sidebar-collapsed/)
  await expect(toggle).toHaveAttribute('aria-busy', 'false')
})

test('R3 workspace and server screens fit the 390/768/1280/1920px layout matrix', async ({ page }) => {
  test.setTimeout(300_000)
  await signIn(page)
  const workspaceRoutes = ['/', '/servers', '/machine', '/machine/history', '/activity', '/backups', '/templates', '/users', '/profile', '/settings']
  const workspaceScreenshotRoutes = new Set(['/', '/servers', '/machine', '/settings'])
  const serverScreenshotSections = new Set(['overview', 'console', 'properties', 'backups', 'access'])
  for (const width of [390, 768, 1280, 1920]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 })
    for (const route of workspaceRoutes) {
      await page.goto(route, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('.page-content')).toBeVisible()
      if (workspaceScreenshotRoutes.has(route)) {
        const routeName = route === '/' ? 'dashboard' : route.slice(1).replaceAll('/', '-')
        await page.screenshot({ path: screenshotPath(`r3-${routeName}-${width}.png`), fullPage: true, animations: 'disabled' })
      }
      await expectNoHorizontalOverflow(page, `${route} at ${width}px`)
    }
  }

  const { serverId } = await mockLocalServer(page)
  const serverSections = ['overview', 'console', 'logs', 'players', 'mods', 'files', 'properties', 'worlds', 'runtime', 'backups', 'automation', 'access', 'danger-zone']
  for (const width of [390, 768, 1280, 1920]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 })
    for (const section of serverSections) {
      const route = `/servers/${serverId}/${section}`
      await page.goto(route, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('.page-content')).toBeVisible()
      if (section === 'worlds') {
        await expect(page.locator('.local-world-row').first()).toBeVisible()
        await page.locator('.local-worlds-card:not(.world-trash-card)').screenshot({ path: screenshotPath(`world-layout-${width}.png`), animations: 'disabled' })
      }
      if (section === 'access') await expectAccessBadgeFits(page, `${section} at ${width}px`)
      if (serverScreenshotSections.has(section)) await page.screenshot({ path: screenshotPath(`r3-server-${section}-${width}.png`), fullPage: true, animations: 'disabled' })
      await expectNoHorizontalOverflow(page, `${section} at ${width}px`)
    }
  }

  const zoomWidths = [{ zoom: 125, width: 1024 }, { zoom: 150, width: 853 }]
  for (const { zoom, width } of zoomWidths) {
    await page.setViewportSize({ width, height: 980 })
    for (const route of workspaceRoutes) {
      await page.goto(route, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('.page-content')).toBeVisible()
      await expectNoHorizontalOverflow(page, `${route} at ${zoom}% zoom (effective ${width}px)`)
      if (['/', '/servers', '/settings'].includes(route)) {
        const routeName = route === '/' ? 'dashboard' : route.slice(1).replaceAll('/', '-')
        await page.screenshot({ path: screenshotPath(`r3-zoom-${zoom}-${routeName}.png`), fullPage: true, animations: 'disabled' })
      }
    }
    for (const section of serverSections) {
      const route = `/servers/${serverId}/${section}`
      await page.goto(route, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('.page-content')).toBeVisible()
      if (section === 'worlds') {
        await expect(page.locator('.local-world-row').first()).toBeVisible()
        await page.locator('.local-worlds-card:not(.world-trash-card)').screenshot({ path: screenshotPath(`world-layout-zoom-${zoom}.png`), animations: 'disabled' })
      }
      if (section === 'access') await expectAccessBadgeFits(page, `${section} at ${zoom}% zoom`)
      await expectNoHorizontalOverflow(page, `${section} at ${zoom}% zoom (effective ${width}px)`)
      if (['access', 'players', 'files', 'properties'].includes(section)) {
        await page.screenshot({ path: screenshotPath(`r3-zoom-${zoom}-server-${section}.png`), fullPage: true, animations: 'disabled' })
      }
    }
  }
})

test('administrator monitoring settings persist and apply without a restart', async ({ page }) => {
  await signIn(page)
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Monitoring' }).click()
  const values = page.locator('.settings-content input[type="number"]')
  await expect(values.nth(0)).toHaveValue('1')
  await expect(values.nth(1)).toHaveValue('10')
  await expect(values.nth(2)).toHaveValue('30')
  await expect(values.nth(3)).toHaveValue('15')
  await values.nth(0).fill('2')
  await values.nth(1).fill('15')
  await values.nth(2).fill('45')
  await values.nth(3).fill('25')
  await page.getByRole('button', { name: 'Apply monitoring' }).click()
  await expect(page.getByText('Monitoring settings were applied.')).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'Monitoring' }).click()
  await expect(values.nth(0)).toHaveValue('2')
  await expect(values.nth(1)).toHaveValue('15')
  await expect(values.nth(2)).toHaveValue('45')
  await expect(values.nth(3)).toHaveValue('25')
  await values.nth(0).fill('1')
  await values.nth(1).fill('10')
  await values.nth(2).fill('30')
  await values.nth(3).fill('15')
  await page.getByRole('button', { name: 'Apply monitoring' }).click()
  await expect(page.getByText('Monitoring settings were applied.')).toBeVisible()
})

test('dashboard player totals distinguish stopped and unavailable servers', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  const stopped = await mockLocalServer(page, 'stopped')
  let playerSummaryResponse = { playersOnline: 0 as number | null, complete: true, registeredServerCount: 1, pollIntervalMs: 5_000, checkedAt: new Date().toISOString() }
  await page.route('**/api/v1/dashboard/players', (route) => route.fulfill({ json: { summary: playerSummaryResponse } }))
  await page.goto('/')
  await expect(page.getByText('Players online').locator('..')).toContainText('0')
  await expect(page.getByText('Players online').locator('..')).toContainText('none online')

  await page.route(`**/api/v1/servers/${stopped.serverId}/status`, (route) => route.fulfill({ status: 503, json: { error: { code: 'STATUS_UNAVAILABLE', message: 'Status is unavailable.' } } }))
  playerSummaryResponse = { ...playerSummaryResponse, playersOnline: 2, complete: false, checkedAt: new Date().toISOString() }
  await page.route('**/api/v1/servers', (route) => route.fulfill({ json: { servers: [{
    id: stopped.serverId, name: 'Local Fixture', source: 'created', software: 'paper', version: '1.21.4', jarName: 'server.jar',
    javaMajor: 21, minMemoryMb: 1024, maxMemoryMb: 4096, port: 25565, portStatus: 'valid', portErrorCode: null, eula: 'accepted', managed: true,
    worldFolders: ['world'], createdAt: new Date().toISOString(), runtimeStatus: 'running',
  }] } }))
  await page.reload()
  const playerSummary = page.getByText('Players online').locator('..')
  await expect(playerSummary).toContainText('2+')
  await expect(playerSummary).toContainText('partial count')
  playerSummaryResponse = { ...playerSummaryResponse, playersOnline: null, checkedAt: new Date().toISOString() }
  // Wait for the next update in the mounted dashboard, not its first-render placeholder.
  await expect(playerSummary).toContainText('unavailable', { timeout: 10_000 })
  await expect(playerSummary).toContainText('—')
  await expect(playerSummary).not.toContainText('0')
})

test('local server detail and property controls fit a mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  await page.goto(`/servers/${serverId}/overview`)
  await expect(page.getByRole('heading', { name: 'Local Fixture' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'local server mobile overview')
  await page.screenshot({ path: screenshotPath('stage-04c-local-server-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('link', { name: 'Properties' }).click()
  await expect(page.getByLabel('Message of the day')).toBeVisible()
  await expectNoHorizontalOverflow(page, 'local server mobile properties')
  await page.screenshot({ path: screenshotPath('stage-04d-properties-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('link', { name: 'Console' }).click()
  await expect(page.getByRole('textbox', { name: 'Minecraft server command' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'local server mobile console')
  await page.screenshot({ path: screenshotPath('stage-04c-local-console-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('link', { name: 'Players' }).click()
  await expect(page.getByRole('heading', { name: 'Online identities' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'local server mobile players')
  await page.screenshot({ path: screenshotPath('stage-05a-local-players-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('runtime settings, safe restart, backup schedule and restart schedule work on desktop and mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  await page.goto(`/servers/${serverId}/runtime`)
  await expect(page.getByRole('heading', { name: 'Runtime profile' })).toBeVisible()
  await expect(page.getByLabel('Java selection')).toHaveValue('auto')
  await expect(page.getByText('Auto selected the exact declared minimum.')).toBeVisible()
  await expect(page.getByText('Java 21', { exact: true })).toBeVisible()
  await page.screenshot({ path: screenshotPath('i6-runtime-auto-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.getByLabel('Java selection').selectOption('manual')
  await expect(page.getByLabel('Selected Java executable')).toHaveValue('/tmp/mmsmanager-e2e-java-21')
  await page.getByLabel('Selected Java executable').selectOption('/tmp/mmsmanager-e2e-java-8')
  await expect(page.getByText('This runtime is below the declared Java minimum.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save runtime settings' })).toBeDisabled()
  await page.getByLabel('Confirm manual compatibility exception').check()
  await page.getByLabel('Selected Java executable').selectOption('/tmp/mmsmanager-e2e-java-21')
  await page.getByLabel('Minimum memory').fill('1536')
  await page.getByLabel('Maximum memory').fill('6144')
  await page.getByLabel('Garbage collector').selectOption('g1')
  await page.getByLabel('Maximum GC pause').fill('200')
  await page.getByRole('button', { name: 'Save runtime settings' }).click()
  await expect(page.getByText('Settings saved. Restart required before the running process uses them.')).toBeVisible()
  await expect(page.getByText('Restart required', { exact: true })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05f-runtime-desktop.png'), fullPage: true })

  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: 'Restart', exact: true }).click()
  await expect(page.getByText('Restart required', { exact: true })).toHaveCount(0)

  await page.getByRole('link', { name: 'Automation' }).click()
  await expect(page.getByRole('heading', { name: 'Scheduled tasks' })).toBeVisible()
  await expect(page.getByText('1 missed backup needs review.')).toBeVisible()
  await page.getByRole('button', { name: 'Acknowledge' }).click()
  await expect(page.getByText('Missed backup acknowledged. No backup was created for that time.')).toBeVisible()
  await page.locator('.local-automation-toggle input').first().check()
  await page.getByLabel('Backup frequency').selectOption('weekly')
  await page.getByLabel('Backup weekday').selectOption('3')
  await page.getByLabel('Backup local time').fill('04:15')
  await page.getByRole('button', { name: 'Save backup schedule' }).click()
  await expect(page.getByText('Schedule saved in Europe/Paris. The next backup will run only if the managed server is stopped.')).toBeVisible()
  await expect(page.getByLabel('Backup frequency')).toHaveValue('weekly')
  await expect(page.getByRole('heading', { name: 'Scheduled restarts' })).toBeVisible()
  const restartCard = page.locator('.local-automation-settings-card').filter({ has: page.getByRole('heading', { name: 'Scheduled restarts' }) })
  await expect(restartCard.locator('.local-automation-toggle input').nth(1)).toBeChecked()
  await restartCard.locator('.local-automation-toggle input').nth(0).check()
  await restartCard.getByLabel('Restart local time').fill('03:30')
  await restartCard.getByLabel('Restart wait policy').selectOption('retry')
  await restartCard.getByLabel('Retry interval, minutes').fill('5')
  await restartCard.getByLabel('Wait deadline, minutes').fill('30')
  await restartCard.getByRole('button', { name: 'Save restart schedule' }).click()
  await expect(page.getByText('Restart schedule saved. It remains limited to a running server managed by MMSManager.')).toBeVisible()
  await expect(restartCard.locator('.local-automation-toggle input').nth(1)).toBeChecked()
  await page.screenshot({ path: screenshotPath('i5-restart-schedule-en-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Language & appearance' }).click()
  const appearanceForm = page.locator('form.appearance-form')
  const appearanceFields = appearanceForm.locator('select')
  await appearanceFields.nth(0).selectOption('ru')
  await appearanceForm.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await page.goto(`/servers/${serverId}/automation`)
  await expect(page.getByRole('heading', { name: 'Перезапуски по расписанию' })).toBeVisible()
  await expect(page.getByLabel('Местное время перезапуска')).toHaveValue('03:30')
  await expect(page.getByLabel('Ожидание перед перезапуском')).toHaveValue('retry')
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'Russian scheduled restart on mobile')
  await page.screenshot({ path: screenshotPath('i5-restart-schedule-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.goto(`/servers/${serverId}/runtime`)
  await expect(page.getByRole('heading', { name: 'Профиль запуска' })).toBeVisible()
  await expect(page.getByLabel('Выбор Java')).toHaveValue('manual')
  await expect(page.getByText('Память Minecraft')).toBeVisible()
  await expectNoHorizontalOverflow(page, 'Russian Java runtime on mobile')
  await page.screenshot({ path: screenshotPath('i6-runtime-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Язык и оформление' }).click()
  await page.locator('form.appearance-form select').first().selectOption('en')
  await page.locator('form.appearance-form .settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/servers/${serverId}/runtime`)
  await expect(page.getByRole('heading', { name: 'Runtime profile' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'local server runtime mobile')
  await page.screenshot({ path: screenshotPath('stage-05f-runtime-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.goto(`/servers/${serverId}/automation`)
  await expect(page.getByRole('heading', { name: 'Scheduled tasks' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'local server automation mobile')
  await page.screenshot({ path: screenshotPath('stage-05f-automation-mobile.png'), fullPage: true, animations: 'disabled' })
})

// Hold only the data response, not the route/chunk itself. A fast machine must
// observe the interim label as well as the final registry/process result.
for (const view of ['registry', 'overview'] as const) {
  test(`server ${view} pending state is localized until the response arrives`, async ({ page }) => {
    await signIn(page)
    const { serverId } = await mockLocalServer(page, 'stopped')
    for (const language of ['en', 'ru'] as const) {
      const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'mmsmanager_csrf')
      expect(csrf).toBeDefined()
      const origin = new URL(page.url()).origin
      const preferences = await page.request.patch('/api/v1/profile/preferences', {
        headers: { origin, 'x-mms-csrf': decodeURIComponent(csrf!.value) }, data: { language },
      })
      expect(preferences.status()).toBe(200)
      const endpoint = view === 'registry' ? '**/api/v1/servers' : `**/api/v1/servers/${serverId}/runtime`
      const path = view === 'registry' ? '/servers' : `/servers/${serverId}/overview`
      const status = page.locator(view === 'registry' ? '.local-server-section .section-heading .badge' : '.local-process-state strong')
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const delayed = async (route: import('@playwright/test').Route) => { await gate; await route.fallback() }
      await page.route(endpoint, delayed)
      try {
        await Promise.all([page.waitForRequest(endpoint), page.goto(path)])
        await expect(page.locator('html')).toHaveAttribute('lang', language)
        await expect(status).toHaveText(language === 'ru' ? 'Загрузка' : 'Loading')
        if (view === 'overview') {
          const cpu = page.locator('.local-detail-facts.compact > div').filter({
            has: page.getByText(language === 'ru' ? 'Загрузка CPU процессом' : 'Process CPU', { exact: true }),
          })
          await expect(cpu.locator('strong')).toHaveText(language === 'ru' ? 'Загрузка' : 'Loading')
        }
        if (language === 'ru') await expect(page.getByText('Loading', { exact: true })).toHaveCount(0)
      } finally {
        release()
        await page.unroute(endpoint, delayed)
      }
      await expect(status).toHaveText(view === 'registry'
        ? language === 'ru' ? '1 зарегистрирован' : '1 registered'
        : language === 'ru' ? 'Остановлен' : 'Stopped')
    }
  })
}

type RegistryRequestFixture = {
  aborted: boolean
  reject: () => void
  respond: (status: number) => void
}
type RegistryTestWindow = Window & { registryRequests: RegistryRequestFixture[] }

for (const scenario of [
  { language: 'en', outcome: 'empty' },
  { language: 'ru', outcome: 'one' },
  { language: 'en', outcome: 'error' },
] as const) {
  test('server registry supersedes a pending refresh: ' + scenario.outcome, async ({ page }) => {
    await signIn(page)
    const { serverId } = await mockLocalServer(page, 'stopped')
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'mmsmanager_csrf')
    const preferences = await page.request.patch('/api/v1/profile/preferences', {
      headers: { origin: new URL(page.url()).origin, 'x-mms-csrf': decodeURIComponent(csrf!.value) },
      data: { language: scenario.language },
    })
    expect(preferences.status()).toBe(200)
    let restored = false
    const retainedId = 'd4d927f2-bb4a-4f46-a2f5-665ac5ed4771'
    await page.route('**/api/v1/admin/servers/unregistered', (route) => route.fulfill({ json: {
      servers: restored ? [] : [{ id: retainedId, name: 'Retained Refresh Fixture', version: '1.21.4', removedAt: '2026-11-25T16:00:00.000Z', folderAvailable: true, restoreBlockedReason: null }],
    } }))
    await page.route('**/api/v1/admin/servers/' + retainedId + '/restore-registration', async (route) => {
      expect(route.request().method()).toBe('POST')
      restored = true
      await route.fulfill({ json: { ok: true, serverId: retainedId } })
    })
    // The ordinary list still comes from the registry endpoint/mock. Gate only the
    // admin inventory inside loadLocal, not AppShell's unrelated /api/v1/servers read.
    await page.route('**/api/v1/servers', (route) => restored && scenario.outcome === 'empty'
      ? route.fulfill({ json: { servers: [] } }) : route.fallback())
    await page.addInitScript(() => {
      const fixture = window as RegistryTestWindow
      fixture.registryRequests = []
      const fetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        if (typeof input !== 'string' || input !== '/api/v1/admin/servers') return fetch(input, init)
        return new Promise<Response>((resolve, reject) => {
          const pending: RegistryRequestFixture = {
            aborted: init?.signal?.aborted === true,
            reject: () => reject(new DOMException('Aborted', 'AbortError')),
            respond: (status) => resolve(new Response(JSON.stringify(status === 200
              ? { servers: [], managedRoot: '/test/registry', importRoots: ['/test/registry'] }
              : { error: { code: 'INTERNAL_ERROR', message: 'Registry test failure' } }), {
              status, headers: { 'content-type': 'application/json' },
            })),
          }
          // Record cancellation separately from settlement: the test decides when A
          // rejects (or resolves notwithstanding abort) after B has already started.
          init?.signal?.addEventListener('abort', () => { pending.aborted = true }, { once: true })
          fixture.registryRequests.push(pending)
        })
      }
    })
    await page.goto('/servers')
    await expect(page.locator('html')).toHaveAttribute('lang', scenario.language)
    const badge = page.locator('.local-server-section .section-heading .badge')
    const loading = scenario.language === 'ru' ? 'Загрузка' : 'Loading'
    const list = () => page.evaluate(() => (window as RegistryTestWindow).registryRequests.map(request => request.aborted))
    // Flush asynchronous request parsing and the browser paint, not a wall-clock delay.
    const settle = (index: number, status: number | 'abort') => page.evaluate(async ({ index, status }) => {
      const request = (window as RegistryTestWindow).registryRequests[index]!
      if (status === 'abort') request.reject()
      else request.respond(status)
      await new Promise<void>(resolve => requestAnimationFrame(() => { requestAnimationFrame(() => resolve()) }))
    }, { index, status })
    await expect(badge).toHaveText(loading)
    await expect.poll(async () => (await list()).at(-1)).toBe(false)
    const a = (await list()).length - 1
    await page.locator('.unregistered-server-row').filter({ hasText: 'Retained Refresh Fixture' })
      .getByRole('button', { name: /^(Restore|Восстановить)$/ }).click()
    await expect.poll(async () => (await list()).length).toBe(a + 2)
    const b = a + 1
    expect((await list())[a]).toBe(true)
    expect((await list())[b]).toBe(false)

    if (scenario.outcome !== 'error') {
      await settle(a, 'abort')
      await expect(badge).toHaveText(loading)
      await settle(b, 200)
      await expect(badge).toHaveText(scenario.outcome === 'empty' ? '0 registered' : '1 зарегистрирован')
      await expect(page.locator('.local-server-card-link')).toHaveCount(scenario.outcome === 'empty' ? 0 : 1)
      if (scenario.outcome === 'one') {
        await expect(page.locator('.local-server-card-link')).toHaveAttribute('href', '/servers/' + serverId + '/overview')
        // Exercise an in-place role change through the shell's real snapshot update.
        // This fixes the UI transition; the fixture supplies the role, not server-side ACLs.
        const me = await page.request.get('/api/v1/auth/me')
        expect(me.ok()).toBeTruthy()
        const member = await me.json() as { user: { role: string; preferences: { compactNavigation: boolean } } }
        member.user.role = 'member'
        const memberPreference = (route: import('@playwright/test').Route) => {
          const body = route.request().postDataJSON() as { compactNavigation?: boolean }
          if (typeof body.compactNavigation !== 'boolean') return route.fallback()
          member.user.preferences.compactNavigation = body.compactNavigation
          return route.fulfill({ json: member })
        }
        await page.route('**/api/v1/profile/preferences', memberPreference)
        let releaseMember!: () => void
        const memberPending = new Promise<void>(resolve => { releaseMember = resolve })
        const memberList = async (route: import('@playwright/test').Route) => {
          await memberPending
          await route.fulfill({ json: { servers: [] } })
        }
        await page.route('**/api/v1/servers', memberList)
        try {
          await Promise.all([page.waitForRequest('**/api/v1/servers'), page.locator('.collapse-sidebar').click()])
          await expect(badge).toHaveText(loading)
          await expect(page.locator('.local-server-card-link')).toHaveCount(0)
          await expect(page.locator('.servers-page-actions')).toHaveCount(0)
          expect((await list()).length).toBe(b + 1)
        } finally {
          releaseMember()
          await page.unroute('**/api/v1/servers', memberList)
          await page.unroute('**/api/v1/profile/preferences', memberPreference)
        }
        await expect(page.locator('.local-server-empty-card').first()).toBeVisible()
        await expect(badge).toHaveText(/^0 /)
      }
    } else {
      await settle(b, 503)
      await expect(badge).toHaveText('Unavailable')
      await expect(page.getByText('Local server inventory unavailable', { exact: true })).toBeVisible()
      await expect(page.getByText('Registry test failure', { exact: true })).toBeVisible()
      await settle(a, 200)
      await expect(badge).toHaveText('Unavailable')
      await expect(page.locator('.local-server-card-link')).toHaveCount(0)
    }
  })
}

test('backup storage loading is localized while inventory is delayed', async ({ page }) => {
  await signIn(page)
  const { serverId } = await mockLocalServer(page, 'stopped')
  const inventory = `**/api/v1/admin/servers/${serverId}/backups`
  for (const language of ['en', 'ru'] as const) {
    const status = await page.evaluate(async (language) => {
      const csrf = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('mmsmanager_csrf='))?.split('=')[1] ?? ''
      return (await fetch('/api/v1/profile/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-mms-csrf': decodeURIComponent(csrf) }, body: JSON.stringify({ language }) })).status
    }, language)
    expect(status).toBe(200)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let requested = false
    await page.route(inventory, async (route) => {
      requested = true
      await gate
      await route.fulfill({ json: { serverId, items: [], truncated: false, storageUsedBytes: 1024, storageLimitBytes: null, storageAvailableBytes: 4096, quotaWarning: false, runtimeStatus: 'stopped' } })
    })
    try {
      await page.setViewportSize(language === 'en' ? { width: 1440, height: 900 } : { width: 390, height: 844 })
      await page.goto(`/servers/${serverId}/backups`)
      await expect.poll(() => requested).toBe(true)
      await expect(page.getByText(language === 'en' ? 'Loading storage usage…' : 'Загрузка данных об использовании хранилища…', { exact: true })).toBeVisible()
      if (language === 'ru') await expect(page.getByText('Loading storage usage…', { exact: true })).toHaveCount(0)
      await expectNoHorizontalOverflow(page, `backup loading ${language}`)
      await page.screenshot({ path: screenshotPath(`backup-storage-loading-${language}.png`), fullPage: true, animations: 'disabled' })
    } finally { release() }
    await expect(page.getByText(language === 'en' ? 'No shared quota' : 'Общая квота отключена', { exact: false }).first()).toBeVisible()
    await page.unroute(inventory)
  }
})

test('managed server backups preview, download and restore at desktop and mobile widths', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page, 'stopped')
  await page.goto('/backups')
  await expect(page.getByRole('heading', { name: 'Recent snapshots' })).toBeVisible()
  await expect(page.getByText('Local Fixture ·', { exact: false }).first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05g-backups-registered-desktop.png'), fullPage: true })
  await page.goto(`/servers/${serverId}/backups`)
  await expect(page.getByRole('heading', { name: 'Private server snapshots' })).toBeVisible()
  await expect(page.getByText('No auto-delete')).toBeVisible()
  await expect(page.getByText('SHA-256 aaaaaaaaaaaaaaaa…')).toBeVisible()
  const downloadEvent = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download' }).click()
  expect((await downloadEvent).suggestedFilename()).toContain('.mmsbackup')

  await page.getByRole('button', { name: 'Preview restore' }).click()
  const restoreDialog = page.getByRole('dialog', { name: 'Preview server restore' })
  await expect(restoreDialog.getByText('Archive, manifest and per-file checksums verified.')).toBeVisible()
  await expect(restoreDialog.getByText('world/level.dat')).toBeVisible()
  const restoreButton = restoreDialog.getByRole('button', { name: 'Restore Local Fixture' })
  await expect(restoreButton).toBeDisabled()
  await page.screenshot({ path: screenshotPath('stage-05e-backup-restore-preview-desktop.png'), fullPage: true })
  await restoreDialog.locator('.local-backup-confirmation input').fill('RESTORE Local Fixture')
  await expect(restoreButton).toBeEnabled()
  await restoreButton.click()
  await expect(page.getByText(/Restore complete · safety snapshot/)).toBeVisible()
  await expect(page.getByText('Pre-restore safety')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05e-backups-desktop.png'), fullPage: true })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/servers/${serverId}/automation`)
  await expect(page.getByRole('heading', { name: 'Scheduled tasks' })).toBeVisible()
  await page.goto(`/servers/${serverId}/backups`)
  await expect(page.getByRole('heading', { name: 'Private server snapshots' })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'managed server backups mobile')
  await page.screenshot({ path: screenshotPath('stage-05e-backups-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('workspace backups retains healthy inventories when one managed server fails', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  const now = new Date().toISOString()
  const unavailableId = 'f03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const unavailable = {
    id: unavailableId, name: 'Unavailable Fixture', source: 'created', software: 'paper', version: '1.21.4',
    jarName: 'server.jar', javaMajor: 21, minMemoryMb: 1024, maxMemoryMb: 4096, port: 25566,
    portStatus: 'valid', portErrorCode: null, eula: 'accepted', managed: true, worldFolders: ['world'], createdAt: now, runtimeStatus: 'stopped',
  }
  await page.route('**/api/v1/servers', (route) => route.fulfill({ json: { servers: [
    { id: serverId, name: 'Local Fixture', source: 'created', software: 'paper', version: '1.21.4', jarName: 'server.jar', javaMajor: 21, minMemoryMb: 1024, maxMemoryMb: 4096, port: 25565, portStatus: 'valid', portErrorCode: null, eula: 'accepted', managed: true, worldFolders: ['world'], createdAt: now, runtimeStatus: 'stopped' },
    unavailable,
  ] } }))
  await page.route(`**/api/v1/admin/servers/${unavailableId}/backups`, (route) => route.fulfill({
    status: 500,
    headers: { 'x-mms-request-id': 'fixture-request-6h1' },
    json: { error: { code: 'INTERNAL_ERROR', message: 'The local data request failed.' } },
  }))

  await page.goto('/backups')
  await expect(page.getByRole('alert')).toContainText('1 server inventory is unavailable')
  await expect(page.getByRole('alert')).toContainText('INTERNAL_ERROR')
  await expect(page.getByRole('alert')).toContainText('fixture-request-6h1')
  await expect(page.getByRole('link', { name: 'Open server backups' })).toBeVisible()
  await expect(page.getByText('Local Fixture ·', { exact: false })).toBeVisible()
  await expect(page.getByText('Unavailable Fixture ·', { exact: false })).toHaveCount(0)
})

test('local Paper plugin inventory uploads and disables only acknowledged files', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  await page.goto(`/servers/${serverId}/mods`)
  await expect(page.getByRole('heading', { name: 'Paper plugins' })).toBeVisible()
  await expect(page.getByText('Fixture Plugin')).toBeVisible()
  await expect(page.getByText('LuckPerms')).toBeVisible()
  await page.locator('input[name="mod-file"]').setInputFiles({ name: 'new-addon.jar', mimeType: 'application/java-archive', buffer: Buffer.from('mock archive fixture') })
  await page.getByRole('button', { name: 'Review JARs', exact: true }).click()
  await page.getByRole('button', { name: 'Upload JAR', exact: true }).click()
  await expect(page.locator('.local-mod-row').filter({ hasText: 'new-addon.jar' })).toBeVisible()
  await expect(page.getByText('JAR files installed. Restart required before the changes take effect.')).toBeVisible()
  const fixtureRow = page.locator('.local-mod-row').filter({ hasText: 'Fixture Plugin' })
  await fixtureRow.getByRole('button', { name: 'Disable' }).click()
  await expect(fixtureRow.getByText('disabled', { exact: true })).toBeVisible()
  await expect(page.getByText('Restart required').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05b-paper-plugins-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'local Paper plugins mobile')
  await page.screenshot({ path: screenshotPath('stage-05b-paper-plugins-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('managed files edit with recovery, trash and restore at desktop and mobile widths', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const fixture = await mockLocalServer(page, 'stopped')
  const { serverId } = fixture
  await page.goto(`/servers/${serverId}/files`)
  await expect(page.locator('.local-files-card h3', { hasText: 'Files' })).toBeVisible()
  await expect(page.getByText('server.properties')).toBeVisible()
  await expect(page.getByText('Protected', { exact: true }).first()).toBeVisible()
  for (const name of ['versions', 'libraries', '.fabric', 'user_jvm_args.txt']) {
    const protectedRow = page.locator('.local-file-row').filter({ hasText: name })
    await expect(protectedRow.getByRole('button', { name: new RegExp(`Rename ${name}`) })).toHaveCount(0)
    await expect(protectedRow.getByRole('button', { name: new RegExp(`Move ${name}`) })).toHaveCount(0)
    await expect(protectedRow.getByRole('button', { name: new RegExp(`Move to trash ${name}`) })).toHaveCount(0)
  }
  await page.getByRole('button', { name: 'config', exact: true }).click()
  await page.getByRole('button', { name: 'server-note.txt', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Edit config/server-note.txt' })
  await editor.getByRole('textbox', { name: 'Text file contents' }).fill('Edited through the local file manager.\n')
  await editor.getByRole('button', { name: 'Save text' }).click()
  await expect(editor.getByText('Private recovery copies')).toBeVisible()
  await page.once('dialog', (confirm) => void confirm.accept())
  await editor.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(editor.getByRole('textbox', { name: 'Text file contents' })).toHaveText('Fixture notes from the managed server.')
  await editor.getByRole('button', { name: 'Close' }).click()

  await page.once('dialog', (confirm) => void confirm.accept())
  await page.getByRole('button', { name: 'Move to trash server-note.txt' }).click()
  const trashToggle = page.locator('.local-files-header-actions').getByRole('button', { name: /Trash/ })
  await trashToggle.click()
  await expect(page.getByText('config/server-note.txt')).toBeVisible()
  await page.once('dialog', (confirm) => void confirm.accept())
  await page.locator('.local-file-trash-row').getByRole('button', { name: /^Restore config\/server-note\.txt$/ }).click()
  await expect(page.getByRole('button', { name: 'server-note.txt', exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'New folder' }).click()
  const createFolder = page.getByRole('dialog', { name: 'Create folder' })
  await createFolder.getByLabel('Name').fill('notes')
  await createFolder.getByRole('button', { name: 'Create folder' }).click()
  await expect(page.getByRole('button', { name: 'notes', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Rename server-note.txt' }).click()
  const renameDialog = page.getByRole('dialog', { name: 'Rename item' })
  await renameDialog.getByLabel('New name').fill('renamed-note.txt')
  await renameDialog.getByRole('button', { name: 'Rename item' }).click()
  expect(fixture.renameRequests.at(-1)).toEqual({ path: 'config/server-note.txt', newName: 'renamed-note.txt' })
  await expect(page.getByRole('button', { name: 'renamed-note.txt', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Move renamed-note.txt' }).click()
  const moveDialog = page.getByRole('dialog', { name: 'Move item' })
  await moveDialog.getByLabel('Destination folder').fill('')
  await moveDialog.getByRole('button', { name: 'Move item' }).click()
  expect(fixture.moveRequests.at(-1)).toEqual({ sourcePath: 'config/renamed-note.txt', destinationDirectory: '' })
  await page.getByRole('button', { name: 'Server root', exact: true }).click()
  await expect(page.getByRole('button', { name: 'renamed-note.txt', exact: true })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05c-file-manager-desktop.png'), fullPage: true })

  const languageStatus = await page.evaluate(async () => {
    const csrfCookie = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('mmsmanager_csrf='))
    const csrfToken = csrfCookie ? decodeURIComponent(csrfCookie.slice('mmsmanager_csrf='.length)) : ''
    const response = await fetch('/api/v1/profile/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-mms-csrf': csrfToken }, body: JSON.stringify({ language: 'ru' }) })
    return response.status
  })
  expect(languageStatus).toBe(200)

  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/servers/${serverId}/files`)
    await expect(page.getByRole('button', { name: 'config', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Переименовать renamed-note.txt' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Переместить renamed-note.txt' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'В корзину renamed-note.txt' })).toBeVisible()
    await expectNoHorizontalOverflow(page, 'managed file manager mobile')
    await page.screenshot({ path: screenshotPath('stage-05c-file-manager-mobile.png'), fullPage: true, animations: 'disabled' })
    await page.getByRole('button', { name: 'Переименовать renamed-note.txt' }).click()
    const russianRenameDialog = page.getByRole('dialog', { name: 'Переименовать элемент' })
    await expect(russianRenameDialog.getByLabel('Новое имя')).toBeVisible()
    await expectNoHorizontalOverflow(page, 'Russian rename dialog mobile')
    await page.screenshot({ path: screenshotPath('stage-06i-04-rename-russian-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally {
    await restoreEnglishPreferences(page)
  }
})

test('managed files upload multiple files and preserve selected folder hierarchy', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const fixture = await mockLocalServer(page, 'stopped')
  await page.goto(`/servers/${fixture.serverId}/files`)
  await page.getByRole('button', { name: 'config', exact: true }).click()

  const multipleInput = page.getByTestId('server-file-upload-input')
  await multipleInput.setInputFiles([
    { name: 'first.txt', mimeType: 'text/plain', buffer: Buffer.from('MULTI-UPLOAD-FIRST') },
    { name: 'second.dat', mimeType: 'application/octet-stream', buffer: Buffer.from('MULTI-UPLOAD-SECOND') },
  ])
  await expect(page.getByText('Upload complete.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'first.txt', exact: true })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-06hr-r05-files-desktop.png'), fullPage: true })
  expect(fixture.uploadRequests[0]?.path).toBe('config')
  expect(fixture.uploadRequests[0]?.body).toContain('MULTI-UPLOAD-FIRST')
  expect(fixture.uploadRequests[0]?.body).toContain('MULTI-UPLOAD-SECOND')

  const scratch = mkdtempSync(join(tmpdir(), 'mmsmanager-stage6hr-upload-'))
  const selectedFolder = join(scratch, 'upload-pack')
  mkdirSync(join(selectedFolder, 'nested'), { recursive: true })
  writeFileSync(join(selectedFolder, 'root.txt'), 'FOLDER-UPLOAD-ROOT')
  writeFileSync(join(selectedFolder, 'nested', 'nested.bin'), 'FOLDER-UPLOAD-NESTED')
  try {
    const folderInput = page.getByTestId('server-folder-upload-input')
    await expect(folderInput).toBeEnabled()
    await folderInput.setInputFiles(selectedFolder)
    await expect(page.getByText('Upload complete.', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'upload-pack', exact: true }).click()
    await expect(page.getByRole('button', { name: 'nested', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'nested', exact: true }).click()
    await expect(page.getByRole('button', { name: 'nested.bin', exact: true })).toBeVisible()
    const folderRequest = fixture.uploadRequests.at(-1)
    expect(folderRequest?.path).toBe('config')
    expect(folderRequest?.body).toContain('upload-pack/root.txt')
    expect(folderRequest?.body).toContain('upload-pack/nested/nested.bin')

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/servers/${fixture.serverId}/files`)
    await page.getByRole('button', { name: 'config', exact: true }).click()
    await page.getByRole('button', { name: 'upload-pack', exact: true }).click()
    await expectNoHorizontalOverflow(page, 'uploaded folder hierarchy mobile')
    await page.screenshot({ path: screenshotPath('stage-06hr-r05-files-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('managed worlds and server history use isolated real-data API fixtures', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  const timeZone = 'Europe/Paris'
  const first = '2026-03-29T00:05:00.000Z'
  const last = '2026-03-29T21:55:00.000Z'
  await page.route('**/api/v1/admin/server-history/calendar?*', (route) => {
    const url = new URL(route.request().url())
    const scope = url.searchParams.get('scope') ?? 'all'
    const year = Number(url.searchParams.get('year'))
    const month = Number(url.searchParams.get('month'))
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const days = Array.from({ length: daysInMonth }, (_, index) => {
      const day = (index + 1).toString().padStart(2, '0')
      const date = `${year}-${month.toString().padStart(2, '0')}-${day}`
      return { date, status: date === '2026-03-29' ? 'partial' : 'no-data', sampleCount: date === '2026-03-29' ? 2 : 0, eventCount: date === '2026-03-29' ? 1 : 0, firstSampleAt: date === '2026-03-29' ? first : null, lastSampleAt: date === '2026-03-29' ? last : null, coveragePercent: date === '2026-03-29' ? 0.15 : 0 }
    })
    return route.fulfill({ json: { calendar: { scope, year, month, timeZone, days } } })
  })
  await page.route('**/api/v1/admin/server-history/day?*', (route) => {
    const scope = new URL(route.request().url()).searchParams.get('scope') ?? 'all'
    return route.fulfill({ json: { day: {
    scope, date: '2026-03-29', timeZone, status: 'partial', window: { from: '2026-03-28T23:00:00.000Z', to: '2026-03-29T22:00:00.000Z', durationMs: 82_800_000 },
    summary: { sampleCount: 2, firstSampleAt: first, lastSampleAt: last, coveragePercent: 0.15, cpuAveragePercent: 14.2, cpuMaximumPercent: 38.7, memoryPeakBytes: 805306368, playersPeak: 4, uptimeSeconds: 82_800, sessionCount: 1 },
    points: [{ observedAt: first, sampleCount: 1, serverCount: 1, cpuAveragePercent: 14.2, memoryPeakBytes: 805306368, playersPeak: 2, uptimePeakSeconds: 82000 }, { observedAt: last, sampleCount: 1, serverCount: 1, cpuAveragePercent: 38.7, memoryPeakBytes: 780000000, playersPeak: 4, uptimePeakSeconds: 82800 }],
    events: [{ id: 5, serverId, serverName: 'Local Fixture', occurredAt: '2026-03-29T10:00:00.000Z', category: 'player', eventType: 'player_joined', description: 'MiraWoods joined the server.', rawMessage: '[Server thread/INFO]: MiraWoods joined the game', confidence: 'high', source: 'owned-log' }],
    eventsTruncated: false,
    sessions: [{ id: 'f03c1cf8-e2a1-4a4e-9de4-4536c7796091', serverId, serverName: 'Local Fixture', startedAt: '2026-03-28T22:00:00.000Z', endedAt: '2026-03-30T00:00:00.000Z', outcome: 'stopped', uptimeSeconds: 93600, durationInDaySeconds: 82_800 }],
    sessionsTruncated: false,
  } } })
  })

  await page.goto(`/servers/${serverId}/worlds`)
  await expect(page.getByRole('heading', { name: 'World folders' })).toBeVisible()
  await expect(page.getByText('maple-valley', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('7.0 MiB')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05d-worlds-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'managed worlds mobile')
  await page.screenshot({ path: screenshotPath('stage-05d-worlds-mobile.png'), fullPage: true, animations: 'disabled' })

  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto(`/machine/history?source=${serverId}&month=2026-03&date=2026-03-29`)
  await expect(page.getByRole('heading', { name: 'Server history' })).toBeVisible()
  await expect(page.getByText('Partial collection · <1% observed')).toBeVisible()
  await expect(page.getByText('MiraWoods joined the server.')).toBeVisible()
  await expect(page.getByText('Original log line')).toBeVisible()
  await expect(page.getByText('Uptime in selected day')).toBeVisible()
  await expect(page.getByText('<1% minute coverage')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-05d-server-history-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'server history mobile')
  await page.screenshot({ path: screenshotPath('stage-05d-server-history-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.getByLabel('History source').selectOption('all')
  await expect(page.getByRole('heading', { name: 'Server history' })).toBeVisible()
  await expect(page.getByLabel('History source')).toHaveValue('all')

  await page.getByLabel('History source').selectOption('local')
  await expect(page.getByRole('heading', { name: 'Machine history' })).toBeVisible()
  await expect(page.getByText('No machine samples saved')).toBeVisible()
})

test('operational notifications can be reviewed and marked read on desktop and mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  await mockLocalServer(page)
  const eventId = 'server-action:fixture-start-failure'
  const event = {
    id: eventId, occurredAt: new Date().toISOString(), category: 'server', title: 'Server start failed',
    description: 'The local process exited before the server became ready.', outcome: 'failure', source: 'server-action',
    serverId: 'e03c1cf8-e2a1-4a4e-9de4-4536c7796091', serverName: 'Local Fixture', actor: null, redacted: false,
  }
  const earlier = { ...event, id: 'server-action:fixture-earlier-failure', occurredAt: '2020-03-04T10:00:00Z' }
  const read = new Set<string>()
  await page.route('**/api/v1/notifications**', async (route) => {
    if (route.request().method() === 'PATCH') {
      if (route.request().url().endsWith('/read-all')) { read.add(eventId); read.add(earlier.id) }
      else read.add(eventId)
    }
    const items = [event, earlier].map(row => ({ eventId: row.id, event: row, readAt: read.has(row.id) ? event.occurredAt : null }))
    return route.fulfill({ json: { items, unreadCount: items.filter(item => !item.readAt).length } })
  })
  await page.goto('/settings')
  const section = page.getByRole('button', { name: 'Notifications', exact: true })
  await expect(section).toHaveAccessibleDescription('2 unread notifications')
  await section.click()
  await expect(page.getByText('Server start failed')).toHaveCount(2)
  await expect(page.locator('.notification-day')).toHaveCount(2)
  await page.screenshot({ path: screenshotPath('stage-06c-notifications-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: 'Mark read', exact: true }).first().click()
  await expect(page.getByText('1 unread notification')).toBeVisible()
  await page.getByRole('button', { name: 'Mark all as read' }).click()
  await expect(section).toHaveAccessibleDescription('0 unread notifications')
  await expect(page.getByRole('button', { name: 'Mark all as read' })).toBeDisabled()
  await page.goto('/settings?section=notifications')
  await expect(page.getByText('0 unread notifications')).toBeVisible()
  await expect(page.getByText('Read', { exact: true })).toHaveCount(2)
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'notifications mobile')
  await page.screenshot({ path: screenshotPath('stage-06c-notifications-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('process overview labels separate warmup, zero, no exit and unavailable data', async ({ page }) => {
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  const runtime = {
    serverId, status: 'running', startedAt: new Date().toISOString(), uptimeSeconds: 100,
    memoryRssBytes: null, cpuPercent: null as number | null, cpuSampleState: 'warming', ready: true, playersOnline: null, eula: 'accepted',
    configuredPort: 25565, processPort: 25565, portStatus: 'valid', portErrorCode: null,
    restartRequired: false, lastExitCode: null as number | null, lastExitStatus: 'none', errorMessage: null,
  }
  let failed = false
  await page.route(`**/api/v1/servers/${serverId}/runtime`, route => failed
    ? route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'Fixture runtime unavailable' } } })
    : route.fulfill({ json: { runtime } }))
  await page.goto(`/servers/${serverId}/overview`)
  const facts = page.locator('.local-detail-facts.compact')
  const hint = facts.getByText('Waiting for a second CPU sample.')
  await expect(hint).toBeVisible()
  await expect(facts.getByText('No recorded exit')).toBeVisible()
  Object.assign(runtime, { cpuSampleState: 'ready', cpuPercent: 0, lastExitStatus: 'code', lastExitCode: 0 })
  await expect(facts.getByText('0.0%', { exact: true })).toBeVisible()
  await expect(facts.getByText('0', { exact: true })).toBeVisible()
  await expect(hint).toHaveCount(0)
  Object.assign(runtime, { cpuSampleState: 'unavailable', cpuPercent: null, lastExitStatus: 'unavailable', lastExitCode: null })
  await expect(facts.getByText('Exit code unavailable')).toBeVisible()
  await expect(hint).toHaveCount(0)
  failed = true
  await expect(facts.locator('strong')).toHaveText(['Unavailable', 'Unavailable'])
  await expect(page.locator('.local-process-state strong')).toHaveText('Unavailable')
})

test('online-mode edits require stopped state and an explicit confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page, 'stopped')
  let propertyUpdate: Record<string, unknown> | null = null
  let onlineModeEnabled = true
  let propertyHash = 'a'.repeat(64)
  const baseSettings = { onlineMode: true, motd: 'A local fixture', gameMode: 'survival', difficulty: 'normal', maxPlayers: 20, viewDistance: 10, simulationDistance: 8, spawnProtection: 16, pvp: true, whiteList: false, allowNether: true }
  const onlineProperties = (restartRequired: boolean) => ({ properties: {
    settings: { ...baseSettings, onlineMode: onlineModeEnabled }, advancedProperties: {}, sha256: propertyHash, serverVersion: '1.21.4', serverSoftware: 'paper',
    configuredPort: 25565, portStatus: 'valid', portErrorCode: null,
    presentKeys: ['online-mode', 'motd', 'gamemode', 'difficulty', 'max-players', 'view-distance', 'simulation-distance', 'spawn-protection', 'pvp', 'white-list', 'allow-nether', 'server-ip'],
    unknownKeys: [], protectedProperties: [{ key: 'server-ip', reason: 'The local web binding is managed separately.', configured: true }], unsupportedKeys: [], backups: [], restartRequired,
  } })
  await page.route(`**/api/v1/admin/servers/${serverId}/properties`, async (route) => {
    if (route.request().method() === 'PATCH') {
      const input = route.request().postDataJSON() as Record<string, unknown>
      propertyUpdate = input
      onlineModeEnabled = input.onlineMode === false ? false : true
      propertyHash = 'b'.repeat(64)
      return route.fulfill({ json: onlineProperties(true) })
    }
    return route.fulfill({ json: onlineProperties(false) })
  })
  await page.goto(`/servers/${serverId}/properties`)
  await expect(page.getByLabel('Online mode')).toBeChecked()
  await page.locator('.local-properties-grid .field').filter({ hasText: 'Online mode' }).locator('label.property-toggle').click()
  await expect(page.getByRole('group', { name: 'Online-mode change' })).toContainText('different player UUIDs')
  await expect(page.getByRole('group', { name: 'Online-mode change' })).toContainText('does not change MMSManager sign-in')
  const save = page.getByRole('button', { name: 'Save properties' })
  await expect(save).toBeDisabled()
  await page.screenshot({ path: screenshotPath('stage-06c-online-mode-confirmation-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.getByLabel('I understand and confirm this change').check()
  await expect(save).toBeEnabled()
  await page.setViewportSize({ width: 390, height: 844 })
  const confirmation = page.getByRole('group', { name: 'Online-mode change' })
  await confirmation.scrollIntoViewIfNeeded()
  await expectNoHorizontalOverflow(page, 'online-mode settings mobile')
  await page.screenshot({ path: screenshotPath('stage-06c-online-mode-confirmation-mobile.png'), animations: 'disabled' })
  await save.click()
  await expect(page.getByText('Saved with a recovery copy.')).toBeVisible()
  expect(propertyUpdate).toMatchObject({ onlineMode: false, confirmOnlineModeChange: true })
})

test('installation cancellation preserves partial files and reports a cancelled result', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signIn(page)
  // This scenario mocks its local inventory and installer; preflight must agree
  // with that isolated empty registry, not a port used by another suite fixture.
  await page.route('**/api/v1/admin/server-installs/port-preflight',r=>{
    expect(r.request().method()).toBe('POST')
    expect(r.request().postDataJSON()).toEqual({port:25565})
    return r.fulfill({json:{port:25565,available:true,reason:'available'}})
  })
  const operationId = '7fc0b937-3e7f-4938-b432-5cc98a529e7c'
  const now = new Date().toISOString()
  let current = { id: operationId, name: 'Cancel Fixture', directoryName: 'cancel-fixture', software: 'vanilla', version: '1.21.4', loaderVersion: null, status: 'pending', progress: 12, phase: 'downloading', installerLog: '', serverId: null, artifactUrl: null, artifactSize: null, artifactSha256: null, checksumType: null, error: null, partialDirectory: null, createdAt: now, updatedAt: now }
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [{ path: '/tmp/mmsmanager-e2e-java', version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' }] } }))
  await page.route('**/api/v1/admin/servers', (route) => route.fulfill({ json: { servers: [], managedRoot: '/tmp/mmsmanager-stage6-e2e-servers', importRoots: ['/tmp/mmsmanager-stage6-e2e-servers'] } }))
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const url = new URL(route.request().url())
    return route.fulfill({ json: { software: 'vanilla', versions: ['1.21.4'], loaders: [], experimentalLoaders: [], builds: [], installerVersion: null, requiredJavaMajor: url.searchParams.has('version') ? 21 : null } })
  })
  await page.route('**/api/v1/admin/server-installs', (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 202, json: { operation: current } })
    : route.fulfill({ json: { operations: [] } }))
  await page.route(`**/api/v1/admin/server-installs/${operationId}**`, async (route) => {
    if (route.request().method() === 'POST' && new URL(route.request().url()).pathname.endsWith('/cancel')) {
      current = { ...current, status: 'failed', phase: 'failed', error: { code: 'INSTALL_CANCELLED', message: 'The installation was cancelled. Any files already created were preserved for review.' }, partialDirectory: '/tmp/mmsmanager-stage6-e2e-servers/cancel-fixture', updatedAt: new Date().toISOString() }
    }
    return route.fulfill({ json: { operation: current } })
  })
  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Create server' })
  await dialog.getByLabel('New directory name').fill('cancel-fixture')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByLabel('Minecraft version')).toBeEnabled()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Install server' }).click()
  await expect(dialog.getByText('Installation in progress')).toBeVisible()
  page.once('dialog', (confirm) => void confirm.accept())
  await dialog.getByRole('button', { name: 'Cancel installation' }).click()
  await expect(dialog.getByText('Installation cancelled')).toBeVisible()
  await expect(dialog.getByText('Partial files were preserved for review under the managed root.')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-06e-install-cancelled-desktop.png'), fullPage: true, animations: 'disabled' })
})

test('mobile dashboard, account screens and navigation fit a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  const { serverId } = await mockLocalServer(page)
  const routes = [
    ['/', 'Dashboard'], ['/servers', 'Servers'], [`/servers/${serverId}/overview`, 'Local Fixture'],
    [`/servers/${serverId}/logs`, 'Process output'], [`/servers/${serverId}/mods`, 'Installed mods'],
    [`/servers/${serverId}/properties`, 'Server properties'], ['/activity', 'Activity'], ['/backups', 'Backups'],
    ['/templates', 'Templates'], ['/machine', 'Machine'], ['/users', 'Users'], ['/profile', 'Profile'], ['/settings', 'Settings'],
  ]
  for (const [route, heading] of routes) {
    await page.goto(route)
    await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible()
    await expectNoHorizontalOverflow(page, route)
    if (route === '/machine') {
      const ranges = page.getByRole('group', { name: 'History range' })
      await expect(ranges.getByRole('button')).toHaveCount(4)
      await ranges.getByRole('button', { name: '1h' }).click()
      await expect(ranges.getByRole('button', { name: '1h' })).toHaveAttribute('aria-pressed', 'true')
      await expectNoHorizontalOverflow(page, route)
      await page.screenshot({ path: screenshotPath('stage-03-machine-mobile.png'), fullPage: true })
    }
    if (route === '/servers') await page.screenshot({ path: screenshotPath('stage-04a-servers-mobile.png'), fullPage: true })
    if (route === '/users') await page.screenshot({ path: screenshotPath('stage-03-users-mobile.png'), fullPage: true })
    if (route === '/profile') await page.screenshot({ path: screenshotPath('stage-03-profile-mobile.png'), fullPage: true })
    if (route === '/settings') await page.screenshot({ path: screenshotPath('stage-03-settings-mobile.png'), fullPage: true })
    if (route === '/activity') await page.screenshot({ path: screenshotPath('stage-05g-activity-mobile.png'), fullPage: true, animations: 'disabled' })
    if (route === '/backups') {
      const openServerBackups = page.getByRole('link', { name: 'Open server backups' }).first()
      await expect(openServerBackups).toBeVisible()
      const bounds = await openServerBackups.boundingBox()
      if (!bounds) throw new Error('The backup navigation link has no visible bounds.')
      expect(bounds.x).toBeGreaterThanOrEqual(0)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
      await page.screenshot({ path: screenshotPath('stage-05g-backups-mobile.png'), fullPage: true, animations: 'disabled' })
    }
    if (route === '/templates') await page.screenshot({ path: screenshotPath('stage-05g-templates-mobile.png'), fullPage: true, animations: 'disabled' })
  }
  await page.getByRole('button', { name: 'Open navigation' }).click()
  await page.locator('.sidebar.mobile-open .nav-link[href="/machine"]').click()
  await expect(page.getByRole('heading', { name: 'Machine' })).toBeVisible()
})

test('local host metrics and history remain protected and visibly local', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  await expect(page.locator('.top-demo.machine-live')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Running servers')).toBeVisible()
  await expect(page.getByText('Local CPU', { exact: true })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-03-dashboard-authenticated-desktop.png'), fullPage: true })

  await page.goto('/machine')
  await expect(page.getByRole('heading', { name: 'Machine' })).toBeVisible()
  await expect(page.getByText('Local API connected')).toHaveCount(0)
  await expect(page.getByText('Collected from this local machine only.')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Java runtimes' })).toBeVisible()
  await expect(page.getByText('Reading runtimes…')).toHaveCount(0, { timeout: 10_000 })
  await page.route('**/api/v1/admin/java/scan', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ runtimes: [{ path: '/test/java-21/bin/java', version: '21.0.4', major: 21, vendor: 'Temurin', source: 'discovered' }] }),
  }))
  await page.getByRole('button', { name: 'Scan standard paths' }).click()
  await expect(page.getByText('Temurin 21')).toBeVisible()
  await page.locator('.java-inventory-card').screenshot({ path: screenshotPath('stage-04a-java-inventory-desktop.png') })
  await page.screenshot({ path: screenshotPath('stage-03-machine-desktop.png'), fullPage: true })

  await page.goto('/machine/history?month=2001-01&date=2001-01-01')
  await expect(page.getByText('No machine samples saved')).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-03-history-no-data-desktop.png'), fullPage: true })
})

test('local accounts enforce administrator-only management and member access', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  await page.goto('/users')
  await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible()
  await expect(page.locator('.account-users-table .data-table-row').filter({ hasText: '@stage-admin' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('stage-03-users-desktop.png'), fullPage: true })
  await page.getByRole('button', { name: 'Add user' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a user' })
  await dialog.getByLabel('Username').fill('invalid name')
  expect(await dialog.getByLabel('Username').evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(true)
  await dialog.getByLabel('Username').fill('stage-member')
  expect(await dialog.getByLabel('Username').evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(false)
  await dialog.getByLabel('Display name').fill('Stage Member')
  await dialog.getByLabel('Initial password').fill(memberPassword)
  await dialog.getByLabel('Role').selectOption('member')
  await dialog.getByRole('button', { name: 'Create user' }).click()
  await expect(page.locator('.account-users-table .data-table-row').filter({ hasText: '@stage-member' })).toBeVisible()

  await page.goto('/servers')
  const registeredServer = page.locator('.local-server-card-link').filter({ hasText: 'Temporary Smoke Server' })
  const registeredServerHref = await registeredServer.getAttribute('href')
  expect(registeredServerHref).toMatch(/^\/servers\/[^/]+\/overview$/)
  const registeredServerId = registeredServerHref!.split('/')[2]!
  await page.goto(`/servers/${registeredServerId}/access`)
  await expect(page.getByRole('heading', { name: 'Access policy' })).toBeVisible()
  const access = page.getByTestId('granular-access')
  await access.getByRole('combobox', { name: 'Member account' }).selectOption({ label: 'Stage Member · @stage-member' })
  await access.getByRole('checkbox', { name: 'View server', exact: true }).check()
  await page.once('dialog', dialog => void dialog.accept())
  await access.getByRole('button', { name: 'Save permissions' }).click()
  await expect(page.getByText('Permissions saved and active immediately.')).toBeVisible()

  await signOut(page)
  await signIn(page, 'stage-member', memberPassword)
  await page.goto('/servers')
  await expect(page.getByText('Temporary Smoke Server')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Register host folder' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Import from ZIP/ })).toHaveCount(0)
  await expect(page.getByText(join(process.env['MMSMANAGER_DATA_DIR']!, 'servers', 'e2e-import'), { exact: true })).toHaveCount(0)
  await page.goto('/users')
  await expect(page.getByRole('heading', { name: 'Administrator access required' })).toBeVisible()
  const forbiddenStatus = await page.evaluate(async () => (await fetch('/api/v1/admin/users')).status)
  expect(forbiddenStatus).toBe(403)
  await page.goto('/profile')
  await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible()
  await signOut(page)
  await signIn(page, 'stage-admin', adminPassword)
  await page.context().storageState({ path: browserSessionPath })
})

test('temporary passwords require an unskippable change on desktop and mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  const suffix = Date.now().toString(36)
  const username = `required-${suffix}`
  const temporaryPassword = `Temporary ${username} credential 87!`
  await page.goto('/users')
  await page.getByRole('button', { name: 'Add user' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a user' })
  await dialog.getByLabel('Username').fill(username)
  await dialog.getByLabel('Display name').fill('Required Change Fixture')
  await dialog.getByLabel('Initial password').fill(temporaryPassword)
  await dialog.getByLabel('Role').selectOption('member')
  await dialog.getByRole('button', { name: 'Create user' }).click()
  await expect(page.locator('.account-users-table .data-table-row').filter({ hasText: `@${username}` })).toBeVisible()

  await signOut(page)
  await page.getByLabel('Username').fill(username)
  await page.locator('input[name="password"]').fill(temporaryPassword)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/password-change$/)
  await expect(page.getByRole('heading', { name: 'Change your temporary password' })).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDir, 'stage-06i-i2-required-password-desktop.png'), fullPage: true })

  await page.locator('.language-picker select').selectOption('ru')
  await expect(page.getByRole('heading', { name: 'Измените временный пароль' })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'required password page at 390px')
  await page.screenshot({ path: resolve(screenshotDir, 'stage-06i-i2-required-password-ru-mobile.png'), fullPage: true })
  await page.locator('.language-picker select').selectOption('en')
  await expect(page.getByRole('heading', { name: 'Change your temporary password' })).toBeVisible()

  await page.goto('/machine')
  await expect(page).toHaveURL(/\/password-change$/)
  const form = page.locator('form.auth-form')
  const submit = form.getByRole('button', { name: 'Change password' })
  const fillForm = async (current: string, next: string, confirm = next) => {
    await form.locator('input[name="currentPassword"]').fill(current)
    await form.locator('input[name="newPassword"]').fill(next)
    await form.locator('input[name="confirmPassword"]').fill(confirm)
    await submit.click()
  }
  const proposedPassword = 'A different route credential 88!'
  await fillForm('incorrect temporary password', proposedPassword)
  await expect(page.getByRole('alert')).toContainText('current password could not be verified')
  await fillForm(temporaryPassword, temporaryPassword)
  await expect(page.getByRole('alert')).toContainText('different from the current one')
  await fillForm(temporaryPassword, proposedPassword, 'A mismatching route credential 89!')
  await expect(page.getByRole('alert')).toContainText('passwords do not match')

  const permanentPassword = `Permanent ${username} private credential 90!`
  await fillForm(temporaryPassword, permanentPassword)
  await expect(page).toHaveURL(/\/machine$/)
  await expect(page.getByRole('heading', { name: 'Machine' })).toBeVisible()
  const authState = await page.evaluate(async () => (await fetch('/api/v1/auth/me')).json()) as { user: { mustChangePassword: boolean } }
  expect(authState.user.mustChangePassword).toBe(false)
})

test('profile, avatar and personal preferences persist; password change revokes the session', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await signIn(page)
  await page.goto('/profile')
  await page.screenshot({ path: screenshotPath('stage-03-profile-desktop.png'), fullPage: true })
  await page.getByLabel('Display name').fill('Stage Owner Updated')
  await page.getByRole('button', { name: 'Save profile' }).click()
  await expect(page.getByRole('heading', { name: 'Stage Owner Updated' })).toBeVisible()

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWPI7Q35D8IMMAYAT+wJNX0Qn/AAAAAASUVORK5CYII=', 'base64')
  await page.getByLabel('Choose profile image').setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: png })
  await expect(page.locator('.account-avatar img').first()).toBeVisible()

  await page.goto('/settings')
  await page.getByRole('button', { name: 'Personal' }).click()
  const compact = page.getByRole('checkbox', { name: 'Compact navigation' })
  const wasCompact = await compact.isChecked()
  await page.locator('.account-switch').click()
  await page.getByRole('button', { name: 'Save preferences' }).click()
  await expect(compact).toBeChecked({ checked: !wasCompact })
  await page.reload()
  await page.getByRole('button', { name: 'Personal' }).click()
  await expect(compact).toBeChecked({ checked: !wasCompact })

  const newPassword = `${adminPassword}Changed!`
  await page.goto('/profile')
  await page.getByLabel('Current password').fill(adminPassword)
  const newPasswordFields = page.locator('.account-password-form input[autocomplete="new-password"]')
  await newPasswordFields.nth(0).fill(newPassword)
  await newPasswordFields.nth(1).fill(newPassword)
  await page.getByRole('button', { name: 'Change password' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { name: 'Sign in to MMSManager' })).toBeVisible()
  await page.getByLabel('Username').fill('stage-admin')
  await page.locator('input[name="password"]').fill(newPassword)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.profile-trigger')).toBeVisible()
  adminPassword = newPassword
  await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible()
  await page.context().storageState({ path: browserSessionPath })
  writeFileSync(adminPasswordPath, newPassword, { mode: 0o600 })
})

test('Stage 6H dashboard and machine layouts fit the 390/768/1280/1920px matrix', async ({ page }) => {
  await signIn(page)
  for (const width of [390, 768, 1280, 1920]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 })
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
    await page.screenshot({ path: screenshotPath(`dashboard-${width}.png`), fullPage: true, animations: 'disabled' })
    await expectNoHorizontalOverflow(page, `dashboard at ${width}px`)
    const storageResponsePromise = page.waitForResponse((response) => response.url().includes('/api/v1/machine/storage') && response.status() === 200)
    await page.goto('/machine')
    await expect(page.getByRole('heading', { name: 'Machine' })).toBeVisible()
    const storageResponse = await storageResponsePromise
    const storage = await storageResponse.json() as { volumes: Array<{ roles: string[] }>; historyRetentionDays: number }
    expect(storage.historyRetentionDays).toBe(30)
    expect(storage.volumes.some((volume) => volume.roles.includes('server-data'))).toBe(true)
    await expect(page.getByText('Storage volumes', { exact: true })).toBeVisible()
    await page.screenshot({ path: screenshotPath(`machine-${width}.png`), fullPage: true, animations: 'disabled' })
    await expectNoHorizontalOverflow(page, `machine at ${width}px`)
  }
})

test('R4 language and appearance preferences switch, persist and fit mobile', async ({ page }) => {
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Language & appearance' }).click()
  const form = page.locator('form.appearance-form')
  const selectors = form.locator('select')
  await selectors.nth(0).selectOption('ru')
  await selectors.nth(1).selectOption('light')
  await selectors.nth(2).selectOption('blue')
  await selectors.nth(3).selectOption('compact')
  await form.locator('.account-switch').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(page.getByRole('link', { name: /Серверы/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Настройки', exact: true })).toBeVisible()
  await form.locator('.settings-footer button').last().click()
  await expect(page.locator('.app-frame')).toHaveClass(/theme-light.*accent-blue.*density-compact.*motion-reduced/)
  await page.screenshot({ path: screenshotPath('r4-settings-ru-desktop.png'), fullPage: true, animations: 'disabled' })

  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await expect(page.getByRole('link', { name: /Серверы/ })).toBeVisible()
  await expect(page.locator('.app-frame')).toHaveClass(/theme-light.*accent-blue.*density-compact.*motion-reduced/)
  await page.getByRole('button', { name: 'Язык и оформление' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'Russian appearance settings at 390px')
  const settingsNavFits = await page.locator('.settings-nav').evaluate((nav) => {
    const right = nav.getBoundingClientRect().right
    return [...nav.querySelectorAll('button')].every((button) => button.getBoundingClientRect().right <= right + 1 && button.getBoundingClientRect().width > 80)
  })
  expect(settingsNavFits).toBe(true)
  await page.screenshot({ path: screenshotPath('r4-settings-ru-mobile.png'), fullPage: true, animations: 'disabled' })

  await selectors.nth(0).selectOption('en')
  await selectors.nth(1).selectOption('dark')
  await selectors.nth(2).selectOption('moss')
  await selectors.nth(3).selectOption('comfortable')
  await form.locator('.account-switch').click()
  await form.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('link', { name: /Servers/ })).toBeVisible()
  await expect(page.locator('.app-frame')).toHaveClass(/theme-dark.*accent-moss.*density-comfortable/)
})

test('R4 Russian UI route matrix fits desktop and mobile layouts', async ({ page }) => {
  test.setTimeout(300_000)
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Language & appearance' }).click()
  const form = page.locator('form.appearance-form')
  await form.locator('select').nth(0).selectOption('ru')
  await form.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  const { serverId } = await mockLocalServer(page)
  const workspaceRoutes = ['/', '/servers', '/machine', '/machine/history', '/activity', '/backups', '/templates', '/users', '/profile', '/settings']
  const serverSections = ['overview', 'console', 'logs', 'players', 'mods', 'files', 'properties', 'worlds', 'runtime', 'backups', 'automation', 'access']
  const translatedChecks: Record<string, string> = {
    '/': 'История ресурсов компьютера', '/servers': 'Зарегистрированные серверы', '/machine': 'Ресурсы компьютера',
    '/activity': 'События', '/users': 'Пользователи', '/profile': 'Профиль', '/settings': 'Настройки',
    '/servers/properties': 'Свойства сервера', '/servers/console': 'Текущая консоль', '/servers/access': 'Правила доступа',
    '/servers/logs': 'Журналы процесса', '/servers/players': 'Список игроков', '/servers/mods': 'Установленные моды',
    '/servers/files': 'Файлы сервера', '/servers/worlds': 'Управление мирами', '/servers/runtime': 'Профиль запуска',
  }
  const visualWorkspaceRoutes = new Set(['/', '/servers', '/machine', '/profile', '/settings'])
  const visualServerSections = new Set(['console', 'files', 'properties', 'access'])
  for (const width of [390, 768, 1280, 1920]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
    for (const route of workspaceRoutes) {
      await page.goto(route)
      await expect(page.locator('.page-content')).toBeVisible()
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
      if (translatedChecks[route]) await expect(page.locator('.page-content')).toContainText(translatedChecks[route]!)
      await expectNoHorizontalOverflow(page, `Russian ${route} at ${width}px`)
      if ((width === 390 || width === 1280) && visualWorkspaceRoutes.has(route)) {
        await page.screenshot({ path: screenshotPath(`r4-ru-${route === '/' ? 'dashboard' : route.slice(1).replaceAll('/', '-')}-${width}.png`), fullPage: true, animations: 'disabled' })
      }
    }
    for (const section of serverSections) {
      const route = `/servers/${serverId}/${section}`
      await page.goto(route)
      await expect(page.locator('.page-content')).toBeVisible()
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
      const sectionCheck = translatedChecks[`/servers/${section}`]
      if (sectionCheck) await expect(page.locator('.page-content')).toContainText(sectionCheck)
      if (section === 'console' || section === 'logs') {
        await expect(page.getByLabel('Выберите сеанс процесса')).toBeVisible()
        await expect(page.getByRole('button', { name: 'Автопрокрутка включена' })).toBeVisible()
      }
      if (section === 'properties') {
        await page.getByRole('tab', { name: 'Дополнительные свойства' }).click()
        await expect(page.locator('.page-content')).toContainText('Игровой процесс')
        await expect(page.locator('.page-content')).toContainText('Разрешить полёт')
        await expect(page.getByText('Настройки сетевой привязки Minecraft отделены от локального веб-интерфейса.')).toBeVisible()
        if (width === 390 || width === 1280) await page.screenshot({ path: screenshotPath(`r6-ru-properties-advanced-${width}.png`), fullPage: true, animations: 'disabled' })
      }
      await expectNoHorizontalOverflow(page, `Russian ${section} at ${width}px`)
      if (section === 'automation' && width === 768) {
        await page.screenshot({ path: screenshotPath('i7-automation-ru-tablet-768.png'), fullPage: true, animations: 'disabled' })
      }
      if (section === 'access') await expectAccessBadgeFits(page, `Russian ${section} at ${width}px`)
      if ((width === 390 || width === 1280) && visualServerSections.has(section)) {
        await page.screenshot({ path: screenshotPath(`r4-ru-server-${section}-${width}.png`), fullPage: true, animations: 'disabled' })
      }
    }
  }
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Язык и оформление' }).click()
  const restoreForm = page.locator('form.appearance-form')
  await restoreForm.locator('select').nth(0).selectOption('en')
  await restoreForm.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
})

test('I3 accent palettes reach dashboard, servers, access, properties, settings, charts and dialogs', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  const initialAppearance = page.locator('form.appearance-form')
  await initialAppearance.locator('select').nth(0).selectOption('en')
  await initialAppearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  const { serverId } = await mockLocalServer(page)
  const nowMs = Date.now()
  const now = new Date(nowMs).toISOString()
  const point = (offsetMs: number, cpu: number) => ({
    observedAt: new Date(nowMs - offsetMs).toISOString(), sampleCount: 1, cpuSampleCount: 1, networkSampleCount: 1,
    bucketSeconds: 10, coveragePercent: 100, cpuPercent: cpu, memoryUsedBytes: 2_000_000_000,
    memoryTotalBytes: 8_000_000_000, memoryPercent: 25, storageUsedBytes: 4_000_000_000,
    storageTotalBytes: 16_000_000_000, storagePercent: 25, rxBytesPerSecond: 10, txBytesPerSecond: 5,
  })
  const historyPoints = [point(10_000, 20), point(5_000, 30)]
  await page.route('**/api/v1/machine/current', (route) => route.fulfill({ json: {
    status: 'live', timeZone: 'UTC', intervalMs: 1000, provenance: 'LOCAL_HOST', lastSuccessfulAt: now,
    host: { id: 'local', hostname: 'fixture-host', platform: 'linux', distro: 'Fixture Linux', release: '1', architecture: 'x64', cpuModel: 'Fixture CPU', coreCount: 4, uptimeSeconds: 3600, source: 'systeminformation' },
    sample: { id: 1, collectedAt: now, cpuPercent: 35, coreCount: 4, loadAverage: { one: 0.2, five: 0.3, fifteen: 0.4 },
      memory: { usedBytes: 2_000_000_000, availableBytes: 6_000_000_000, totalBytes: 8_000_000_000, swapUsedBytes: null, swapTotalBytes: null, usedPercent: 25 },
      storage: { device: null, mount: null, usedBytes: 4_000_000_000, availableBytes: 12_000_000_000, totalBytes: 16_000_000_000, usedPercent: 25 },
      network: { interface: 'fixture0', rxBytesPerSecond: 10, txBytesPerSecond: 5, rxTransferredBytes: 100, txTransferredBytes: 50 }, sampleStatus: 'ok', unavailableFields: [], source: 'systeminformation' },
  } }))
  await page.route('**/api/v1/machine/history?**', (route) => route.fulfill({ json: { from: new Date(nowMs - 86_400_000).toISOString(), to: now, timeZone: 'UTC', resolution: 'raw', bucketSeconds: 10, coveragePercent: 100, points: historyPoints } }))
  await page.route('**/api/v1/machine/storage', (route) => route.fulfill({ json: { volumes: [], history: [], historyRetentionDays: 30 } }))
  const accessPermissions = { viewServer: true, viewLogs: true, sendConsoleCommands: false, controlLifecycle: false, startServer: true, stopServer: true, restartServer: true, viewPlayers: true, moderatePlayers: false, viewMods: true, manageMods: false, viewFiles: true, manageFiles: false, viewSettings: true, manageSettings: false, viewWorlds: true, viewBackups: true, createBackups: false }
  await page.route(`**/api/v1/admin/servers/${serverId}/access`, (route) => route.fulfill({ json: { users: [{ userId: 'b13c1cf8-e2a1-4a4e-9de4-4536c7796091', username: 'i3-member', displayName: 'I3 Member', role: 'member', enabled: true, permissions: accessPermissions }] } }))

  const tokenColor = async (token: string) => page.locator('.app-frame').evaluate((frame, name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    frame.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, token)
  const tokenBackground = async (token: string) => page.locator('.app-frame').evaluate((frame, name) => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = `var(${name})`
    frame.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  }, token)
  const palettes = [
    { name: 'moss', rgb: 'rgb(186, 211, 154)' },
    { name: 'blue', rgb: 'rgb(150, 188, 232)' },
    { name: 'clay', rgb: 'rgb(209, 160, 139)' },
  ] as const

  for (const palette of palettes) {
    await page.goto('/settings')
    await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
    const form = page.locator('form.appearance-form')
    await form.locator('select').nth(1).selectOption('dark')
    await form.locator('select').nth(2).selectOption(palette.name)
    await form.getByRole('button', { name: 'Save preferences' }).click()
    await expect(page.locator('.app-frame')).toHaveClass(new RegExp(`accent-${palette.name}`))
    expect(await tokenColor('--accent')).toBe(palette.rgb)
    const accentColor = await tokenColor('--accent')
    const accentStrong = await tokenColor('--accent-strong')
    const accentSoft = await tokenColor('--accent-soft')
    const accentBorder = await tokenColor('--accent-border')
    const sidebarSurface = await tokenBackground('--sidebar')
    const cardSurface = await tokenBackground('--surface')
    const raisedSurface = await tokenBackground('--surface-raised')
    const inputSurface = await tokenBackground('--surface-input')

    await page.goto('/')
    await expect(page.locator('.live-chart-line')).toHaveCount(1)
    await expect(page.locator('.overview-icon').first()).toBeVisible()
    expect(await page.locator('.live-chart-line').evaluate((line) => getComputedStyle(line).stroke)).toBe(accentColor)
    expect(await page.locator('.overview-icon').first().evaluate((icon) => getComputedStyle(icon).color)).toBe(accentStrong)
    expect(await page.locator('.sidebar').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(sidebarSurface)
    expect(await page.locator('.page-content .card').first().evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(cardSurface)
    expect(await page.locator('.nav-link.active').first().evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(accentSoft)
    expect(await page.locator('.nav-link.active').first().evaluate((element) => getComputedStyle(element).borderColor)).toBe(accentBorder)
    await page.screenshot({ path: screenshotPath(`i3-dashboard-${palette.name}-desktop.png`), fullPage: true, animations: 'disabled' })

    await page.goto('/servers')
    const serverIcon = page.locator('.local-server-icon').first()
    await expect(serverIcon).toBeVisible()
    expect(await serverIcon.evaluate((icon) => getComputedStyle(icon).color)).toBe(accentStrong)
    expect(await serverIcon.evaluate((icon) => getComputedStyle(icon).backgroundColor)).toBe(accentSoft)
    expect(await serverIcon.evaluate((icon) => getComputedStyle(icon).borderColor)).toBe(accentBorder)
    if (palette.name === 'clay') {
      await page.goto(`/servers/${serverId}/overview`)
      await expect(page.locator('.server-detail-tabs a.active')).toBeVisible()
      await page.screenshot({ path: screenshotPath('focused-clay-server-desktop.png'), fullPage: true, animations: 'disabled' })
    }

    await page.goto(`/servers/${serverId}/access`)
    const activeServerTab = page.locator('.server-detail-tabs a.active')
    expect(await activeServerTab.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(accentSoft)
    expect(await activeServerTab.evaluate((element) => getComputedStyle(element).borderColor)).toBe(accentBorder)
    await page.getByRole('button', { name: 'Advanced' }).click()
    const permissionToggle = page.locator('.access-permission-row input[type="checkbox"]').first()
    await expect(permissionToggle).toBeVisible()
    expect(await permissionToggle.evaluate((element) => getComputedStyle(element).accentColor)).toBe(accentColor)

    await page.goto(`/servers/${serverId}/properties`)
    expect(await page.locator('.properties-search').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(inputSurface)
    const enabledProperty = page.locator('.property-toggle input:checked + span').first()
    await expect(enabledProperty).toBeVisible()
    expect(await enabledProperty.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(accentColor)
    await page.screenshot({ path: screenshotPath(`i3-properties-${palette.name}-desktop.png`), fullPage: true, animations: 'disabled' })

    await page.goto('/settings')
    await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
    expect(await page.locator('.settings-nav button.selected').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(accentSoft)
    expect(await page.locator('.appearance-form select').first().evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(inputSurface)
    expect(await page.locator('.appearance-form button.button-secondary').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(raisedSurface)
    if (palette.name === 'blue') await page.screenshot({ path: screenshotPath('focused-blue-settings-desktop.png'), fullPage: true, animations: 'disabled' })
    const save = page.locator('form.appearance-form').getByRole('button', { name: 'Save preferences' })
    await save.hover()
    await expect.poll(() => save.evaluate((button) => getComputedStyle(button).backgroundColor)).toBe(await tokenColor('--accent-hover'))

    if (palette.name === 'moss' || palette.name === 'blue') {
      await page.goto('/machine')
      const rangeGroup = page.getByRole('group', { name: 'History range' })
      await rangeGroup.getByRole('button', { name: '15m' }).click()
      await expect(page.locator('.live-chart-line')).toHaveCount(1)
      expect(await page.locator('.live-chart-line').evaluate((line) => getComputedStyle(line).stroke)).toBe(accentColor)
      await page.screenshot({ path: screenshotPath(`focused-chart-${palette.name}-15m-desktop.png`), fullPage: true, animations: 'disabled' })
      await rangeGroup.getByRole('button', { name: '7d' }).click()
      await expect(page.locator('.live-chart-line')).toHaveCount(1)
      await page.screenshot({ path: screenshotPath(`focused-chart-${palette.name}-7d-desktop.png`), fullPage: true, animations: 'disabled' })
    }

    await page.goto('/')
    await page.locator('.top-create').click()
    const dialog = page.getByRole('dialog', { name: 'Create server' })
    await expect(dialog).toBeVisible()
    expect(await dialog.locator('.wizard-kicker-icon').evaluate((icon) => getComputedStyle(icon).color)).toBe(accentStrong)
    expect(await dialog.locator('.wizard-kicker-icon').evaluate((icon) => getComputedStyle(icon).backgroundColor)).toBe(accentSoft)
    await page.screenshot({ path: screenshotPath(`i3-create-dialog-${palette.name}-desktop.png`), animations: 'disabled' })
    await dialog.getByRole('button').first().click()
  }

  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  const lightForm = page.locator('form.appearance-form')
  await lightForm.locator('select').nth(1).selectOption('light')
  await lightForm.locator('select').nth(2).selectOption('clay')
  await lightForm.getByRole('button', { name: 'Save preferences' }).click()
  await expect(page.locator('.app-frame')).toHaveClass(/theme-light.*accent-clay/)
  expect(await tokenColor('--accent')).toBe('rgb(153, 94, 67)')
  await page.goto('/')
  await expect(page.locator('.live-chart-line')).toHaveCount(1)
  expect(await page.locator('.live-chart-line').evaluate((line) => getComputedStyle(line).stroke)).toBe('rgb(153, 94, 67)')
  await page.screenshot({ path: screenshotPath('i3-dashboard-clay-light-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.goto(`/servers/${serverId}/danger-zone`)
  expect(await page.locator('.server-detail-title h1').evaluate((heading) => getComputedStyle(heading).color)).toBe(await tokenColor('--text'))
})

test('accent status and surface tokens cover all palettes in dark and light themes', async ({ page }) => {
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  const palettes = [
    { name: 'moss', dark: 'rgb(186, 211, 154)', light: 'rgb(82, 107, 63)' },
    { name: 'blue', dark: 'rgb(150, 188, 232)', light: 'rgb(65, 107, 157)' },
    { name: 'clay', dark: 'rgb(209, 160, 139)', light: 'rgb(153, 94, 67)' },
  ] as const
  const tokenColor = (token: string) => page.locator('.app-frame').evaluate((frame, name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    frame.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, token)
  const tokenBackground = (token: string) => page.locator('.app-frame').evaluate((frame, name) => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = `var(${name})`
    frame.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  }, token)

  for (const palette of palettes) {
    for (const theme of ['dark', 'light'] as const) {
      await page.goto('/settings')
      await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
      const form = page.locator('form.appearance-form')
      await form.locator('select').nth(0).selectOption('en')
      await form.locator('select').nth(1).selectOption(theme)
      await form.locator('select').nth(2).selectOption(palette.name)
      const save = form.getByRole('button', { name: 'Save preferences' })
      await save.hover()
      await expect.poll(() => save.evaluate((button) => getComputedStyle(button).backgroundColor)).toBe(await tokenColor('--accent-hover'))
      await save.click()
      await expect(page.locator('.app-frame')).toHaveClass(new RegExp(`accent-${palette.name}`))
      if (theme === 'light') await expect(page.locator('.app-frame')).toHaveClass(/theme-light/)
      else await expect(page.locator('.app-frame')).not.toHaveClass(/theme-light/)
      expect(await tokenColor('--accent')).toBe(palette[theme])

      const positiveBadge = await page.locator('.app-frame').evaluate((frame) => {
        const probe = document.createElement('span')
        probe.className = 'badge badge-good'
        frame.append(probe)
        const style = getComputedStyle(probe)
        const result = { color: style.color, background: style.backgroundColor, border: style.borderColor }
        probe.remove()
        return result
      })
      expect(positiveBadge).toEqual({ color: await tokenColor('--accent-strong'), background: await tokenBackground('--accent-soft'), border: await tokenColor('--accent-border') })
      const onlineDot = await page.locator('.app-frame').evaluate((frame) => {
        const probe = document.createElement('span')
        probe.className = 'status-dot status-online'
        frame.append(probe)
        const color = getComputedStyle(probe).backgroundColor
        probe.remove()
        return color
      })
      expect(onlineDot).toBe(palette[theme])

      await page.goto('/')
      await expect(page.locator('.page-content')).toBeVisible()
      expect(await page.locator('.sidebar').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(await tokenBackground('--sidebar'))
      expect(await page.locator('.page-content .card').first().evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(await tokenBackground('--surface'))
      await page.screenshot({ path: screenshotPath(`palette-${theme}-${palette.name}-dashboard.png`), fullPage: true, animations: 'disabled' })
      await page.keyboard.press('Control+k')
      await expect(page.getByRole('dialog', { name: 'Search pages' })).toBeVisible()
      if (palette.name !== 'moss') {
        const greenStyles = await findUnaccentedGreenUi(page)
        expect(greenStyles, `${theme}/${palette.name} quick search retained green styling: ${greenStyles.join('; ')}`).toEqual([])
      }
      await page.keyboard.press('Escape')
    }
  }

  await page.route('**/api/v1/notifications**', (route) => route.fulfill({ json: { items: [], unreadCount: 0 } }))
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Language & appearance' }).click()
  const russianForm = page.locator('form.appearance-form')
  await russianForm.locator('select').nth(0).selectOption('ru')
  await russianForm.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Уведомления' }).click()
  await expect(page.locator('.notification-toolbar .badge')).toHaveText('0 непрочитанных уведомлений')

  await page.goto('/settings')
  await page.getByRole('button', { name: 'Язык и оформление' }).click()
  const resetForm = page.locator('form.appearance-form')
  await resetForm.locator('select').nth(0).selectOption('en')
  await resetForm.locator('select').nth(1).selectOption('dark')
  await resetForm.locator('select').nth(2).selectOption('moss')
  await resetForm.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('.app-frame')).not.toHaveClass(/theme-light/)
  await expect(page.locator('.app-frame')).toHaveClass(/accent-moss/)
})

test('blue and clay dark themes have no stray green on workspace and server routes', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  const { serverId } = await mockLocalServer(page)
  const routes = [
    '/', '/servers', '/machine', '/machine/history', '/activity', '/backups', '/templates', '/users', '/profile', '/settings',
    ...['overview', 'console', 'logs', 'players', 'mods', 'files', 'properties', 'worlds', 'runtime', 'backups', 'automation', 'access', 'danger-zone'].map((section) => `/servers/${serverId}/${section}`),
  ]
  for (const palette of ['blue', 'clay'] as const) {
    await page.goto('/settings')
    await page.getByRole('button', { name: 'Language & appearance' }).click()
    const form = page.locator('form.appearance-form')
    await form.locator('select').nth(0).selectOption('en')
    await form.locator('select').nth(1).selectOption('dark')
    await form.locator('select').nth(2).selectOption(palette)
    await form.getByRole('button', { name: 'Save preferences' }).click()
    for (const route of routes) {
      await page.goto(route)
      await expect(page.locator('.page-content')).toBeVisible()
      const greenStyles = await findUnaccentedGreenUi(page)
      expect(greenStyles, `dark/${palette} ${route} retained green styling: ${greenStyles.join('; ')}`).toEqual([])
      if (route.endsWith('/properties')) {
        const enabledProperty = page.locator('.property-toggle input:checked + span').first()
        await expect(enabledProperty).toBeVisible()
        expect(await enabledProperty.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(palette === 'blue' ? 'rgb(150, 188, 232)' : 'rgb(209, 160, 139)')
      }
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    await expect(page.locator('.page-content')).toBeVisible()
    await page.screenshot({ path: screenshotPath(`palette-dark-${palette}-mobile.png`), fullPage: true, animations: 'disabled' })
    const greenStyles = await findUnaccentedGreenUi(page)
    expect(greenStyles, `mobile dark/${palette} dashboard retained green styling: ${greenStyles.join('; ')}`).toEqual([])
    await page.getByRole('button', { name: 'Open navigation' }).click()
    expect(await findUnaccentedGreenUi(page)).toEqual([])
  }
})

test('blue and clay light themes have no stray green on workspace and server routes', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  const { serverId } = await mockLocalServer(page)
  const routes = [
    '/', '/servers', '/machine', '/machine/history', '/activity', '/backups', '/templates', '/users', '/profile', '/settings',
    ...['overview', 'console', 'logs', 'players', 'mods', 'files', 'properties', 'worlds', 'runtime', 'backups', 'automation', 'access', 'danger-zone'].map((section) => `/servers/${serverId}/${section}`),
  ]
  for (const palette of ['blue', 'clay'] as const) {
    await page.goto('/settings')
    await page.getByRole('button', { name: 'Language & appearance' }).click()
    const form = page.locator('form.appearance-form')
    await form.locator('select').nth(0).selectOption('en')
    await form.locator('select').nth(1).selectOption('light')
    await form.locator('select').nth(2).selectOption(palette)
    await form.getByRole('button', { name: 'Save preferences' }).click()
    for (const route of routes) {
      await page.goto(route)
      await expect(page.locator('.page-content')).toBeVisible()
      const greenStyles = await findUnaccentedGreenUi(page)
      expect(greenStyles, `light/${palette} ${route} retained green styling: ${greenStyles.join('; ')}`).toEqual([])
      if (route.endsWith('/properties')) {
        const enabledProperty = page.locator('.property-toggle input:checked + span').first()
        await expect(enabledProperty).toBeVisible()
        expect(await enabledProperty.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(palette === 'blue' ? 'rgb(65, 107, 157)' : 'rgb(153, 94, 67)')
      }
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    await expect(page.locator('.page-content')).toBeVisible()
    await page.screenshot({ path: screenshotPath(`palette-light-${palette}-mobile.png`), fullPage: true, animations: 'disabled' })
    const greenStyles = await findUnaccentedGreenUi(page)
    expect(greenStyles, `mobile light/${palette} dashboard retained green styling: ${greenStyles.join('; ')}`).toEqual([])
    await page.getByRole('button', { name: 'Open navigation' }).click()
    expect(await findUnaccentedGreenUi(page)).toEqual([])
  }
})

test('I3 Russian workspace routes contain no untranslated interface copy', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Language & appearance' }).click()
  const settingsForm = page.locator('form.appearance-form')
  await settingsForm.locator('select').nth(0).selectOption('ru')
  await settingsForm.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  await page.keyboard.press('Control+k')
  const quickSearch = page.getByRole('dialog', { name: 'Поиск страниц' })
  await expect(quickSearch).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Поиск страниц и серверов' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(quickSearch).toHaveCount(0)
  const { serverId } = await mockLocalServer(page)
  const routes = ['/', '/servers', '/machine', '/machine/history', '/activity', '/backups', '/templates', '/users', '/profile', '/settings', ...['overview', 'console', 'logs', 'players', 'mods', 'files', 'properties', 'worlds', 'runtime', 'backups', 'automation', 'access', 'danger-zone'].map((section) => `/servers/${serverId}/${section}`)]
  const unmapped: Array<{ route: string; value: string; source: string }> = []
  for (const route of routes) {
    await page.goto(route)
    await expect(page.locator('.page-content')).toBeVisible()
    const candidates = await page.locator('.app-frame').evaluate((frame) => {
      const result: Array<{ value: string; source: string }> = []
      const excluded = '[data-no-translate],script,style,textarea,code,pre,.console-line,.console-output,.log-line,.log-output,.log-message,.player-name,.local-player-names,.file-name,.local-file-name,.local-world-name,.property-key,.property-value'
      const walker = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      while (node) {
        const value = node.nodeValue?.replace(/\s+/g, ' ').trim() ?? ''
        if (value && /[A-Za-z]{2}/.test(value) && !node.parentElement?.closest(excluded)) result.push({ value, source: `${node.parentElement?.tagName.toLowerCase()}.${String(node.parentElement?.className ?? '').replace(/\s+/g, '.')}` })
        node = walker.nextNode()
      }
      for (const element of frame.querySelectorAll<HTMLElement>('*')) {
        if (element.closest(excluded)) continue
        for (const attribute of ['aria-label', 'title', 'placeholder', 'alt']) {
          const value = element.getAttribute(attribute)?.replace(/\s+/g, ' ').trim()
          if (value && /[A-Za-z]{2}/.test(value)) result.push({ value, source: `${element.tagName.toLowerCase()}.${String(element.className ?? '').replace(/\s+/g, '.')}:${attribute}` })
        }
      }
      return result
    })
    for (const candidate of candidates) if (!isLocalizedText(candidate.value, 'ru')) unmapped.push({ route, ...candidate })
  }
  const uniqueUnmapped = [...new Map(unmapped.map((item) => [item.value, item])).values()]
  expect(uniqueUnmapped.slice(0, 120), `Unmapped Russian interface strings (${uniqueUnmapped.length} unique): ${JSON.stringify(uniqueUnmapped.slice(0, 120), null, 2)}`).toEqual([])
})

test('I3 Member Russian routes preserve permission boundaries and translated labels', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  const username = `i3-member-${Date.now().toString(36)}`
  const temporaryPassword = `Temporary ${username} fixture 68!`
  await page.goto('/users')
  await page.getByRole('button', { name: 'Add user' }).click()
  const createDialog = page.getByRole('dialog', { name: 'Add a user' })
  await createDialog.getByLabel('Username').fill(username)
  await createDialog.getByLabel('Display name').fill('I3 Member Fixture')
  await createDialog.getByLabel('Initial password').fill(temporaryPassword)
  await createDialog.getByLabel('Role').selectOption('member')
  await createDialog.getByRole('button', { name: 'Create user' }).click()
  await expect(page.locator('.account-users-table .data-table-row').filter({ hasText: `@${username}` })).toBeVisible()

  const { serverId } = await mockLocalServer(page)
  const permissions = {
    viewServer: true, viewLogs: true, sendConsoleCommands: false, controlLifecycle: false,
    startServer: true, stopServer: true, restartServer: true, viewPlayers: true, moderatePlayers: true,
    viewMods: true, manageMods: true, viewFiles: true, manageFiles: true, viewSettings: true,
    manageSettings: true, viewWorlds: true, viewBackups: true, createBackups: true,
  }
  await page.route(`**/api/v1/servers/${serverId}/access`, (route) => route.fulfill({ json: { administrator: false, permissions } }))
  await signOut(page)
  await signIn(page, username, temporaryPassword)
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Language & appearance' }).click()
  const form = page.locator('form.appearance-form')
  await form.locator('select').nth(0).selectOption('ru')
  await form.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')

  const routes = ['/', '/servers', '/machine', '/machine/history', '/activity', '/profile', '/settings', '/users', '/templates', '/backups', ...['overview', 'console', 'logs', 'players', 'mods', 'files', 'properties', 'worlds', 'backups', 'access'].map((section) => `/servers/${serverId}/${section}`)]
  const candidates: Array<{ route: string; value: string; source: string }> = []
  for (const route of routes) {
    await page.goto(route)
    await expect(page.locator('.page-content')).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    const routeCandidates = await page.locator('.app-frame').evaluate((frame) => {
      const result: Array<{ value: string; source: string }> = []
      const excluded = '[data-no-translate],script,style,textarea,code,pre,.console-line,.console-output,.log-line,.log-output,.log-message,.player-name,.local-player-names,.file-name,.local-file-name,.local-world-name,.property-key,.property-value'
      const walker = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      while (node) {
        const value = node.nodeValue?.replace(/\s+/g, ' ').trim() ?? ''
        if (value && /[A-Za-z]{2}/.test(value) && !node.parentElement?.closest(excluded)) result.push({ value, source: `${node.parentElement?.tagName.toLowerCase()}.${String(node.parentElement?.className ?? '').replace(/\s+/g, '.')}` })
        node = walker.nextNode()
      }
      for (const element of frame.querySelectorAll<HTMLElement>('*')) {
        if (element.closest(excluded)) continue
        for (const attribute of ['aria-label', 'title', 'placeholder', 'alt']) {
          const value = element.getAttribute(attribute)?.replace(/\s+/g, ' ').trim()
          if (value && /[A-Za-z]{2}/.test(value)) result.push({ value, source: `${element.tagName.toLowerCase()}.${String(element.className ?? '').replace(/\s+/g, '.')}:${attribute}` })
        }
      }
      return result
    })
    for (const candidate of routeCandidates) if (!isLocalizedText(candidate.value, 'ru')) candidates.push({ route, ...candidate })
  }
  const uniqueCandidates = [...new Map(candidates.map((item) => [item.value, item])).values()]
  expect(uniqueCandidates.slice(0, 120), `Unmapped Russian Member UI strings (${uniqueCandidates.length} unique): ${JSON.stringify(uniqueCandidates.slice(0, 120), null, 2)}`).toEqual([])
  await page.goto(`/servers/${serverId}/access`)
  await expect(page.getByRole('heading', { name: 'Ваши права на сервер' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Choose member account' })).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'I3 Russian Member access at 390px')
  await page.screenshot({ path: screenshotPath('i3-member-access-ru-mobile.png'), fullPage: true, animations: 'disabled' })
})

test('Stage 6H user deletion requires typed confirmation and preserves audit history', async ({ page }) => {
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/users')
  const username = `delete-${Date.now()}`
  await page.getByRole('button', { name: 'Add user' }).click()
  await page.getByLabel('Username').fill(username)
  await page.getByLabel('Display name').fill('Temporary Reviewer')
  await page.getByLabel('Initial password').fill('synthetic temporary member passphrase 35!')
  await page.getByRole('button', { name: 'Create user' }).click()
  const row = page.locator('.account-users-table .account-user-row').filter({ hasText: username })
  await expect(row).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete stage-admin' })).toBeDisabled()
  await row.getByRole('button', { name: `Delete ${username}` }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete Temporary Reviewer?' })
  await expect(dialog).toBeVisible()
  const confirmation = page.getByLabel(`Type ${username} to confirm`)
  const deleteButton = dialog.getByRole('button', { name: 'Delete account' })
  await expect(deleteButton).toBeDisabled()
  await page.screenshot({ path: screenshotPath('user-delete-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'user deletion dialog at 390px')
  await page.screenshot({ path: screenshotPath('user-delete-mobile.png'), animations: 'disabled' })
  await confirmation.fill(username)
  await expect(deleteButton).toBeEnabled()
  await deleteButton.click()
  await expect(page.locator('.account-notice')).toContainText('was deleted')
  await expect(page.locator('.account-users-table .account-user-row').filter({ hasText: username })).toHaveCount(0)
  await expect(page.locator('.audit-list')).toContainText('User deleted')
})

test('R9 ZIP import preview and publish are localized and responsive', async ({ page }) => {
  await signIn(page)
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  const appearance = page.locator('form.appearance-form')
  await appearance.locator('select').nth(0).selectOption('ru')
  await appearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')

  const { serverId } = await mockLocalServer(page, 'stopped')
  const token = 'a03c1cf8-e2a1-4a4e-9de4-4536c7796091'
  const preview = {
    token, uploadName: 'bundle.zip', compressedBytes: 1024, extractedBytes: 4096, entryCount: 5, fileCount: 4,
    rootFolder: 'bundle', software: 'vanilla', version: '1.21.4', requiredJavaMajor: 21, jarName: 'server.jar',
    port: 25565, eula: 'not-accepted', worldFolders: ['world'], supported: true, unsupportedReason: null,
    excludedPaths: ['__MACOSX/._server.jar'], excludedPathsTruncated: false,
    warnings: ['This archive can contain server JARs and mods. Import only files you trust; MMSManager will not execute them during import.'],
  }
  await page.route('**/api/v1/admin/server-imports/zip', async (route) => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().headers()['content-type']).toContain('multipart/form-data')
    await route.fulfill({ status: 201, json: { preview } })
  })
  const importedServer = {
    id: 'f03c1cf8-e2a1-4a4e-9de4-4536c7796091', name: 'Пробный сервер', source: 'created', software: 'vanilla',
    version: '1.21.4', jarName: 'server.jar', javaMajor: 21, minMemoryMb: 1024, maxMemoryMb: 4096,
    port: 25565, portStatus: 'valid', portErrorCode: null, eula: 'accepted', managed: true, worldFolders: ['world'], createdAt: new Date().toISOString(), runtimeStatus: 'stopped',
  }
  let publishBody: Record<string, unknown> | null = null
  await page.route(`**/api/v1/admin/server-imports/${token}/publish`, async (route) => {
    publishBody = route.request().postDataJSON() as Record<string, unknown>
    await route.fulfill({ status: 201, json: { server: importedServer, importState: 'published', started: true, startError: null } })
  })

  await page.goto('/servers')
  await page.getByRole('button', { name: 'Импорт из ZIP' }).click()
  const dialog = page.getByRole('dialog', { name: 'Импорт архива сервера' })
  await dialog.locator('input[type="file"]').setInputFiles({ name: 'bundle.zip', mimeType: 'application/zip', buffer: Buffer.from('fixture only') })
  await expect(dialog.getByText('Supported server')).toHaveCount(0)
  await expect(dialog.getByText('Поддерживаемый сервер')).toBeVisible()
  await expect(dialog.getByText('Исключённые служебные файлы')).toBeVisible()
  await expect(dialog.getByText('Я доверяю этому JAR-файлу сервера и его модам')).toBeVisible()
  await expect(dialog.locator('.server-zip-java-row select')).toContainText('Java 21 · Temurin (21.0.4)')
  await expect(dialog.locator('.server-zip-java-row select')).not.toContainText('/tmp/')
  await page.screenshot({ path: screenshotPath('stage-06hr-r9-zip-preview-ru-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'Russian ZIP import preview at 390px')
  await page.screenshot({ path: screenshotPath('stage-06hr-r9-zip-preview-ru-mobile.png'), fullPage: true, animations: 'disabled' })

  await dialog.getByLabel('Название сервера').fill('Пробный сервер')
  await dialog.locator('.server-zip-check').nth(0).click()
  await dialog.locator('.server-zip-check').nth(1).click()
  await dialog.locator('.server-zip-check').nth(2).click()
  await dialog.getByRole('button', { name: 'Импортировать сервер' }).click()
  await expect(dialog.getByText('Сервер импортирован')).toBeVisible()
  await expect.poll(() => publishBody).toMatchObject({ token, name: 'Пробный сервер', acceptEula: true, trustExecutable: true, startAfterImport: true })
  await expect(dialog.getByText('Запрос на запуск сервера отправлен.')).toBeVisible()
  expect(serverId).toBe('e03c1cf8-e2a1-4a4e-9de4-4536c7796091')
})

test('R9 permanent server removal requires typed confirmation in Russian on mobile', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.profile-trigger')).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  const appearance = page.locator('form.appearance-form')
  await appearance.locator('select').nth(0).selectOption('ru')
  await appearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  const { serverId } = await mockLocalServer(page, 'stopped')
  let removalBody: Record<string, unknown> | null = null
  await page.route(`**/api/v1/admin/servers/${serverId}/remove`, async (route) => {
    removalBody = route.request().postDataJSON() as Record<string, unknown>
    await route.fulfill({ json: { operation: {
      id: 'a13c1cf8-e2a1-4a4e-9de4-4536c7796091', serverId, serverName: 'Local Fixture', mode: 'permanent', state: 'purged',
      errorCode: null, errorMessage: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } } })
  })
  await page.goto('/servers')
  await page.getByRole('link', { name: /Local Fixture/ }).click()
  await page.getByRole('link', { name: 'Опасная зона' }).click()
  await page.screenshot({ path: screenshotPath('focused-danger-zone-ru-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'Russian danger zone at 390px')
  await page.screenshot({ path: screenshotPath('focused-danger-zone-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: 'Навсегда удалить сервер' }).click()
  const dialog = page.getByRole('dialog', { name: 'Навсегда удалить файлы сервера' })
  const confirmation = dialog.getByRole('textbox')
  const deleteButton = dialog.getByRole('button', { name: 'Удалить безвозвратно' })
  await expect(deleteButton).toBeDisabled()
  await page.screenshot({ path: screenshotPath('stage-06hr-r9-server-remove-ru-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'Russian server removal dialog at 390px')
  await page.screenshot({ path: screenshotPath('stage-06hr-r9-server-remove-ru-mobile.png'), animations: 'disabled' })
  await confirmation.fill('Local Fixture')
  await dialog.locator('.server-removal-confirm-check').click()
  await expect(deleteButton).toBeEnabled()
  await deleteButton.click()
  await expect(page).toHaveURL(/\/servers$/)
  await expect.poll(() => removalBody).toEqual({ mode: 'permanent', confirmation: 'Local Fixture' })
})

test('administrator reviews a Russian warning before streaming a stopped server ZIP export', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.profile-trigger')).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/settings')
  await page.getByRole('button', { name: /^(Language & appearance|Язык и оформление)$/ }).click()
  const appearance = page.locator('form.appearance-form')
  await appearance.locator('select').nth(0).selectOption('ru')
  await appearance.locator('.settings-footer button').last().click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
  const { serverId } = await mockLocalServer(page, 'stopped')
  let exportRequested = false
  await page.route(`**/api/v1/admin/servers/${serverId}/export.zip`, async (route) => {
    exportRequested = true
    await route.fulfill({
      status: 200,
      contentType: 'application/zip',
      headers: { 'content-disposition': `attachment; filename="server-${serverId.slice(0, 8)}.zip"; filename*=UTF-8''Local%20Fixture-${serverId.slice(0, 8)}.zip` },
      body: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    })
  })
  await page.goto(`/servers/${serverId}/files`)
  const exportButton = page.getByRole('button', { name: 'Скачать сервер' })
  await expect(exportButton).toBeVisible()
  await exportButton.click()
  const dialog = page.getByRole('dialog', { name: 'Подготовить архив сервера' })
  await expect(dialog.getByText(/данные миров, игроков и пользовательские настройки/)).toBeVisible()
  await expect(dialog.getByText(/Закрытые файлы, отдельные настройки/)).toBeVisible()
  await page.screenshot({ path: screenshotPath('focused-server-export-ru-desktop.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page, 'Russian server export warning at 390px')
  await page.screenshot({ path: screenshotPath('focused-server-export-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  const downloadPromise = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Скачать ZIP' }).click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe(`Local Fixture-${serverId.slice(0, 8)}.zip`)
  expect(exportRequested).toBe(true)
})

async function expectBackupPolicyLayout(page: Page, desktop: boolean): Promise<void> {
  const card = page.locator('.backup-policy-card')
  await expect(card.locator('textarea')).toBeVisible()
  const layout = await page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector)
      if (!element) throw new Error(`Missing layout element: ${selector}`)
      const { left, right, top, bottom, height } = element.getBoundingClientRect()
      return { left, right, top, bottom, height }
    }
    const textarea = document.querySelector('.backup-policy-card textarea')!
    return {
      card: rect('.backup-policy-card'), field: rect('.backup-policy-card textarea'),
      preview: rect('.backup-policy-actions .button:first-child'),
      save: rect('.backup-policy-actions .button:nth-child(2)'),
      heading: rect('.backup-section-heading .section-heading > div:first-child'),
      action: rect('.backup-section-heading .backup-heading-actions > .button'),
      resize: getComputedStyle(textarea).resize,
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
    }
  })
  expect(layout.field.left).toBeGreaterThanOrEqual(layout.card.left)
  expect(layout.field.right).toBeLessThanOrEqual(layout.card.right)
  expect(['vertical', 'none']).toContain(layout.resize)
  expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth)
  const horizontalGap = layout.save.left - layout.preview.right
  const verticalGap = layout.save.top - layout.preview.bottom
  expect(horizontalGap >= 6 || verticalGap >= 6).toBe(true)
  if (desktop) {
    expect(layout.action.left - layout.heading.right).toBeGreaterThanOrEqual(10)
    expect(Math.abs((layout.heading.top + layout.heading.bottom) / 2 - (layout.action.top + layout.action.bottom) / 2)).toBeLessThanOrEqual(2)
  }
}

async function setBackupVisualPreferences(page: Page, language: 'en' | 'ru', theme: 'dark' | 'light'): Promise<void> {
  const status = await page.evaluate(async (preferences) => {
    const csrf = document.cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('mmsmanager_csrf='))?.split('=')[1] ?? ''
    return (await fetch('/api/v1/profile/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-mms-csrf': decodeURIComponent(csrf) }, body: JSON.stringify({ ...preferences, accent: 'moss' }) })).status
  }, { language, theme })
  expect(status).toBe(200)
}

test('saved backup policy stays in a bounded accessible dialog with dirty edits and retries', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page)
  const { serverId } = await mockLocalServer(page, 'stopped')
  let mode: 'error' | 'large' | 'slow' | 'empty' = 'error'
  let saves = 0
  const release: Array<() => void> = []
  const sample = Array.from({ length: 100 }, (_, index) => ({
    path: index === 0 ? `config/${'long-path-'.repeat(35)}file.txt` : `world/region/r.${index}.0.mca`, kind: 'file', sizeBytes: 1024,
  }))
  const large = { entryCount: 194, totalBytes: 133483315, excludedCount: 3, rules: ['private'],
    excluded: [{ path: 'private', reason: 'user-rule' }, { path: '.env', reason: 'private-credential' }], truncated: true, sample }
  await page.route(`**/api/v1/admin/servers/${serverId}/backup-policy**`, async (route) => {
    if (route.request().method() === 'PUT') { saves++; return route.fulfill({ json: { skipUnchanged: true, exclusions: [] } }) }
    if (!route.request().url().endsWith('/preview')) return route.fulfill({ json: { skipUnchanged: true, exclusions: [] } })
    expect(route.request().method()).toBe('GET')
    if (mode === 'error') return route.fulfill({ status: 503, json: { error: { code: 'INTERNAL_ERROR', message: 'Preview unavailable' } } })
    if (mode === 'slow') {
      await new Promise<void>((resolve) => release.push(resolve))
      await route.fulfill({ json: large }).catch(() => undefined)
      return
    }
    return route.fulfill({ json: mode === 'empty'
      ? { entryCount: 0, totalBytes: 0, excludedCount: 0, rules: [], excluded: [], truncated: false, sample: [] } : large })
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/servers/${serverId}/backups`)
  const card = page.locator('.backup-policy-card')
  const field = card.locator('textarea')
  const trigger = card.getByRole('button', { name: 'Preview saved policy' })
  const dialog = page.getByRole('dialog', { name: 'Saved policy preview' })
  await field.fill('unsaved/draft')
  await trigger.click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()
  mode = 'large'
  await dialog.getByRole('button', { name: 'Retry' }).click()
  await expect(dialog).toContainText('194')
  await expect(dialog).toContainText('100 / 194')
  await expect(dialog).toContainText('User exclusion rule')
  await expect(dialog).toContainText('Additional excluded paths are not shown.')
  await expect(dialog).toContainText('Unsaved edits are not included')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(field).toHaveValue('unsaved/draft')
  mode = 'slow'
  await trigger.click()
  await expect(dialog.getByRole('status')).toContainText('Loading')
  await expect.poll(() => release.length).toBeGreaterThan(0)
  await dialog.getByRole('button', { name: 'Close' }).click()
  mode = 'empty'
  await trigger.click()
  await expect(dialog).toContainText('No paths were excluded.')
  for (const resolve of release.splice(0)) resolve()
  await expect(dialog).toContainText('No paths were excluded.')
  await dialog.getByRole('button', { name: 'Close' }).click()
  expect(saves).toBe(0)

  mode = 'large'
  for (const width of [1280, 1920, 390]) {
    for (const language of ['en', 'ru'] as const) {
      for (const theme of ['dark', 'light'] as const) {
        await setBackupVisualPreferences(page, language, theme)
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
        await page.goto(`/servers/${serverId}/backups`)
        await expect(page.locator('html')).toHaveAttribute('lang', language)
        await expect(card).toBeVisible()
        const open = card.getByRole('button', { name: language === 'en' ? 'Preview saved policy' : 'Предпросмотр сохранённых правил' })
        if ((language === 'en' && theme === 'dark') || (language === 'ru' && theme === 'light')) {
          await page.evaluate(() => window.scrollTo(0, 0))
          await page.screenshot({ path: screenshotPath(`policy-normal-${language}-${theme}-${width}.png`), fullPage: true, animations: 'disabled' })
        }
        await open.scrollIntoViewIfNeeded()
        const before = (await card.boundingBox())!
        await open.click()
        const modal = page.getByRole('dialog', { name: language === 'en' ? 'Saved policy preview' : 'Предпросмотр сохранённых правил' })
        const close = modal.getByRole('button', { name: language === 'en' ? 'Close' : 'Закрыть' })
        await expect(modal).toContainText('194')
        await expect(close).toBeFocused()
        const after = (await card.boundingBox())!
        expect(after.width).toBe(before.width)
        expect(after.height).toBe(before.height)
        const bounds = await modal.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          const content = element.querySelector('.backup-policy-dialog-content')!
          const sampleList = element.querySelector('.backup-policy-dialog-list')!
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight,
            contentHeight: content.clientHeight, scrollHeight: content.scrollHeight, listHeight: sampleList.clientHeight,
            listScrollHeight: sampleList.scrollHeight, documentWidth: document.documentElement.scrollWidth }
        })
        expect(bounds.left).toBeGreaterThanOrEqual(0)
        expect(bounds.right).toBeLessThanOrEqual(bounds.width)
        expect(bounds.top).toBeGreaterThanOrEqual(0)
        expect(bounds.bottom).toBeLessThanOrEqual(bounds.height)
        expect(bounds.documentWidth).toBeLessThanOrEqual(bounds.width)
        expect(bounds.listScrollHeight).toBeGreaterThan(bounds.listHeight)
        await page.keyboard.press('Shift+Tab')
        await expect(modal.locator('.backup-policy-dialog-list[tabindex="0"]')).toBeFocused()
        await page.keyboard.press('Tab')
        await expect(close).toBeFocused()
        if ((language === 'en' && theme === 'dark') || (language === 'ru' && theme === 'light')) {
          await modal.screenshot({ path: screenshotPath(`policy-modal-${language}-${theme}-${width}.png`), animations: 'disabled' })
          await page.screenshot({ path: screenshotPath(`policy-open-${language}-${theme}-${width}.png`), animations: 'disabled' })
        }
        const sampleList = modal.locator('.backup-policy-dialog-list[tabindex="0"]')
        await sampleList.evaluate((element) => { element.scrollTop = element.scrollHeight })
        expect(await sampleList.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
        await modal.locator('.backup-policy-dialog-content').evaluate((element) => { element.scrollTop = element.scrollHeight })
        await expect(close).toBeVisible()
        if (width === 390 && language === 'ru' && theme === 'light') {
          await modal.locator('.backup-policy-dialog-content').evaluate((element) => { element.scrollTop = element.scrollHeight })
          await modal.screenshot({ path: screenshotPath('policy-modal-ru-light-390-scrolled.png'), animations: 'disabled' })
        }
        await close.click()
        await expect(open).toBeFocused()
      }
    }
  }
  await setBackupVisualPreferences(page, 'en', 'dark')
  expect(saves).toBe(0)
})

test('backup management handles selection, policies, archived copies and Russian mobile warnings', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page)
  const { serverId } = await mockLocalServer(page, 'stopped')
  const ids = ['a03c1cf8-e2a1-4a4e-9de4-4536c7796091', 'b03c1cf8-e2a1-4a4e-9de4-4536c7796091']
  const now = new Date().toISOString()
  const records = ids.map((id) => ({ id, serverId, kind: 'manual', origin: 'manual', createdAt: now,
    archiveSizeBytes: 512, archiveSha256: 'a'.repeat(64), manifestSha256: 'b'.repeat(64),
    entryCount: 3, fileCount: 2, totalFileBytes: 200, excludedCount: 0 }))
  let remaining = [...records]
  let policy = { skipUnchanged: true, exclusions: [] as string[] }
  await page.route(`**/api/v1/admin/servers/${serverId}/backups**`, async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/delete')) {
      const id = path.split('/').at(-2)!
      if (id === ids[1]) return route.fulfill({ status: 409, json: { error: { code: 'BACKUP_DELETE_CONFLICT', message: 'In use' } } })
      remaining = remaining.filter((r) => r.id !== id)
      return route.fulfill({ json: { backupId: id, deleted: true } })
    }
    if (path.endsWith('/preview')) return route.fulfill({ json: { preview: {
      backup: records[0], integrityValid: true, serverStopped: true, canRestore: false,
      confirmationText: 'RESTORE Local Fixture', issue: 'Full restore is blocked because this snapshot excludes user data.',
      entries: [], entriesTruncated: false, excludedPaths: [{ path: 'backups', reason: 'user-rule' }], excludedPathsTruncated: false,
    } } })
    return route.fulfill({ json: { serverId, items: remaining, truncated: false, storageUsedBytes: remaining.length * 512,
      storageLimitBytes: null, storageAvailableBytes: 1000000000, quotaWarning: false, runtimeStatus: 'stopped', userExclusionsActive: policy.exclusions.length > 0 } })
  })
  await page.route(`**/api/v1/admin/servers/${serverId}/backup-policy**`, async (route) => {
    if (route.request().url().endsWith('/preview')) return route.fulfill({ json: { entryCount: 3, totalBytes: 200, excludedCount: policy.exclusions.length,
      excluded: policy.exclusions.map((path) => ({ path, reason: 'user-rule' })), truncated: false, rules: policy.exclusions,
      sample: [{ path: 'config', kind: 'directory', sizeBytes: 0 }, { path: 'server.properties', kind: 'file', sizeBytes: 200 }] } })
    if (route.request().method() === 'PUT') policy = route.request().postDataJSON() as typeof policy
    return route.fulfill({ json: policy })
  })
  await page.route('**/api/v1/admin/backup-inventory*', (route) => route.fulfill({ json: [{
    serverId, serverName: 'Archived fixture', archived: true, backup: records[0],
  }] }))
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/servers/${serverId}/backups`)
  await expect(page.getByText('Backup policy', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  const textarea = page.locator('.backup-policy-card textarea')
  await textarea.fill(`config/${'long-relative-path-'.repeat(12)}file.txt\nbackups`)
  await expect(page.getByText('Preview shows saved rules.')).toBeVisible()
  await textarea.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  expect(await textarea.evaluate((element) => element.matches(':focus-visible'))).toBe(true)
  await textarea.scrollIntoViewIfNeeded()
  const beforeResize = (await textarea.boundingBox())!
  await page.mouse.move(beforeResize.x + beforeResize.width - 4, beforeResize.y + beforeResize.height - 4)
  await page.mouse.down()
  await page.mouse.move(beforeResize.x + beforeResize.width - 4, beforeResize.y + beforeResize.height + 42, { steps: 8 })
  await page.mouse.up()
  const afterResize = (await textarea.boundingBox())!
  expect(afterResize.height).toBeGreaterThan(beforeResize.height + 20)
  expect(afterResize.width).toBe(beforeResize.width)
  await expectBackupPolicyLayout(page, true)
  const skipUnchanged = page.getByRole('checkbox', { name: 'Skip unchanged scheduled backups' })
  await skipUnchanged.focus()
  await page.keyboard.press('Space')
  await expect(skipUnchanged).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await page.keyboard.press('Space')
  await expect(skipUnchanged).toBeChecked()
  await page.getByRole('button', { name: 'Preview saved policy' }).click()
  const savedPreview = page.getByRole('dialog', { name: 'Saved policy preview' })
  await expect(savedPreview).toContainText('server.properties')
  await expect(savedPreview).toContainText('Unsaved edits are not included')
  await savedPreview.getByRole('button', { name: 'Close' }).click()
  expect(policy.exclusions).toEqual([])
  await page.getByLabel('Excluded relative paths, one per line').fill('backups')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Preview saved policy' }).click()
  await expect(savedPreview.getByText('Included entries')).toBeVisible()
  await savedPreview.screenshot({ path: screenshotPath('backup-saved-preview-en-desktop.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(savedPreview).toHaveCount(0)
  for (const width of [1280, 1920, 390]) {
    for (const language of ['en', 'ru'] as const) {
      for (const theme of ['dark', 'light'] as const) {
        await setBackupVisualPreferences(page, language, theme)
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
        await page.goto(`/servers/${serverId}/backups`)
        await expect(page.locator('html')).toHaveAttribute('lang', language)
        await expectBackupPolicyLayout(page, width !== 390)
        if ((language === 'en' && theme === 'dark') || (language === 'ru' && theme === 'light')) {
          const suffix = `${language}-${theme}-${width}`
          await page.screenshot({ path: screenshotPath(`backup-normal-${suffix}.png`), fullPage: true, animations: 'disabled' })
          await page.locator('.backup-policy-card').screenshot({ path: screenshotPath(`backup-policy-${suffix}.png`), animations: 'disabled' })
          await page.getByRole('checkbox', { name: language === 'en' ? /Select backup/ : /Выбрать копию/ }).first().check()
          await page.locator('.backup-section-heading').screenshot({ path: screenshotPath(`backup-selection-${suffix}.png`), animations: 'disabled' })
          await page.getByRole('checkbox', { name: language === 'en' ? /Select backup/ : /Выбрать копию/ }).first().uncheck()
        }
      }
    }
  }
  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/servers/${serverId}/backups`)
  await page.getByRole('checkbox', { name: /Select backup/ }).nth(0).check()
  await page.getByRole('checkbox', { name: /Select backup/ }).nth(1).check()
  await page.getByRole('button', { name: 'Delete selected' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete backups' })
  await expect(dialog).toContainText('Selected backups · 2')
  await dialog.screenshot({ path: screenshotPath('backup-deletion-en-desktop.png'), animations: 'disabled' })
  await dialog.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(dialog).toContainText('Deleted')
  await expect(dialog).toContainText('In use')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: /Preview restore/ }).first().click()
  await expect(page.getByRole('dialog')).toContainText('Full restore is blocked')
  await page.getByRole('button', { name: 'Close restore preview' }).click()
  await page.route(`**/api/v1/admin/servers/${serverId}/automation`, (route) => route.fulfill({ json: { automation: {
    serverId, enabled: true, frequency: 'daily', localTime: '03:00', weekday: null, timeZone: 'Europe/Paris',
    nextRunAt: now, lastRunAt: now, lastStatus: 'completed', lastError: null, unacknowledgedCount: 0,
    jobs: [{ id: ids[0], kind: 'backup', scheduledFor: now, status: 'completed', outcome: 'no-changes',
      startedAt: now, finishedAt: now, backupId: ids[0], errorMessage: null, acknowledgedAt: null, createdAt: now }],
    restartSchedule: { enabled: false, frequency: 'daily', localTime: '03:00', weekday: null, timeZone: 'Europe/Paris',
      onlyWhenEmpty: true, waitPolicy: 'skip', retryIntervalMinutes: 5, waitDeadlineMinutes: 30,
      nextRunAt: null, lastRunAt: null, lastStatus: null, lastOutcome: null }, restartJobs: [],
  } } }))
  await page.goto(`/servers/${serverId}/automation`)
  await expect(page.getByText('Skipped · no changes').first()).toBeVisible()
  const preference = await page.evaluate(async () => {
    const csrf = document.cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('mmsmanager_csrf='))?.split('=')[1] ?? ''
    return (await fetch('/api/v1/profile/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-mms-csrf': decodeURIComponent(csrf) }, body: JSON.stringify({ language: 'ru' }) })).status
  })
  expect(preference).toBe(200)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/servers/${serverId}/backups`)
  await expect(page.getByText('Полное восстановление копий с пользовательскими исключениями заблокировано.').first()).toBeVisible()
  await page.getByRole('checkbox', { name: /Выбрать копию/ }).first().check()
  await page.getByRole('button', { name: 'Удалить выбранные' }).click()
  await expect(page.getByRole('dialog')).toContainText('Удаление необратимо.')
  await expectNoHorizontalOverflow(page, 'backup management Russian mobile')
  await page.getByRole('dialog').screenshot({ path: screenshotPath('backup-deletion-ru-mobile.png'), animations: 'disabled' })
  await page.getByRole('button', { name: 'Отмена' }).click()
  await page.goto('/backups')
  await expect(page.getByText('Копии архивных серверов')).toBeVisible()
  await expect(page.getByText('Archived fixture')).toBeVisible()
  await page.locator('.backup-archived-card').getByRole('checkbox').first().check()
  await expect(page.locator('.backup-archived-card').getByRole('button', { name: 'Удалить выбранные' })).toBeEnabled()
  await expectNoHorizontalOverflow(page, 'archived backups Russian mobile')
  await page.locator('.backup-archived-card').screenshot({ path: screenshotPath('backup-archived-ru-mobile.png'), animations: 'disabled' })
  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/backups')
  await expect(page.getByText('Archived fixture')).toBeVisible()
  await page.locator('.workspace-backup-row').getByRole('checkbox').first().check()
  await expect(page.locator('.page-heading').getByRole('button', { name: 'Delete selected' })).toBeEnabled()
  await expectNoHorizontalOverflow(page, 'global backups desktop')
  await page.screenshot({ path: screenshotPath('backup-global-en-desktop.png'), fullPage: true, animations: 'disabled' })
  await restoreEnglishPreferences(page)
  const me = await page.request.get('/api/v1/auth/me')
  const snapshot = await me.json() as { user: { role: string } }
  snapshot.user.role = 'member'
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: snapshot }))
  await page.goto(`/servers/${serverId}/backups`)
  await expect(page.locator('.local-backups-card').filter({ hasText: 'Every listed archive has a private manifest and durable checksum ledger.' })
    .getByRole('heading', { name: 'Backup history', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0)
  await expect(page.getByText('Backup policy', { exact: true })).toHaveCount(0)
  await page.goto('/backups')
  await expect(page.getByText('Administrator access required')).toBeVisible()
  await expect(page.getByText('Archived fixture')).toHaveCount(0)
})

// A single stored ZIP entry is sufficient for the metadata reader. This is a
// generated fixture, not a distribution of Fabric API.
function fabricModFixture(id = 'fixture_fabric_api', version = '0.92.13+1.20.1'): Buffer {
  const name = Buffer.from('fabric.mod.json')
  const contents = Buffer.from(JSON.stringify({ id, name: 'Fabric API fixture', version }))
  let crc = 0xffffffff
  for (const byte of contents) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  crc = (crc ^ 0xffffffff) >>> 0
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(contents.length, 18)
  local.writeUInt32LE(contents.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(contents.length, 20)
  central.writeUInt32LE(contents.length, 24)
  central.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + contents.length, 16)
  return Buffer.concat([local, name, contents, central, name, end])
}

test('real Fabric mod inventory and uploads preserve plus in JAR filenames', async ({ page }) => {
  test.setTimeout(120_000)
  const data = process.env['MMSMANAGER_DATA_DIR']!
  const root = process.env['MMSMANAGER_SERVER_ROOT']!
  if (requireFixtureRoot() !== data || root !== join(data, 'servers')) throw new Error('Disposable browser fixture required.')
  const serverId = randomUUID()
  const directory = join(root, 'mod-fixture-' + serverId)
  const fileName = 'fabric-api-0.92.13+1.20.1.jar'
  const bytes = fabricModFixture()
  const db = new DatabaseSync(join(data, 'mmsmanager.sqlite'))
  db.exec('PRAGMA foreign_keys = ON')
  try {
    mkdirSync(join(directory, 'mods'), { recursive: true })
    writeFileSync(join(directory, 'mods', fileName), bytes)
    const at = new Date().toISOString()
    db.prepare(`INSERT INTO local_servers (id, name, directory, source, software, version, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_at, updated_at)
      VALUES (?, ?, ?, 'created', 'fabric', '1.20.1', 512, 1024, 'accepted', 1, '[]', ?, ?)`).run(serverId, 'Fabric fixture', directory, at, at)
    db.prepare('INSERT INTO local_server_runtime (server_id, status, updated_at, restart_required) VALUES (?, ?, ?, 0)').run(serverId, 'stopped', at)
    await signIn(page)
    await setBackupVisualPreferences(page, 'en', 'dark')
    await page.goto(`/servers/${serverId}/mods`)
    const row = page.locator('.local-mod-row').filter({ hasText: fileName })
    await expect(row).toContainText('0.92.13+1.20.1')
    const inventory = await page.request.get(`/api/v1/servers/${serverId}/mods`)
    expect(inventory.status()).toBe(200)
    expect((await inventory.json() as { mods: { items: unknown[] } }).mods.items).toMatchObject([{ fileName, modId: 'fixture_fabric_api', state: 'enabled' }])
    await row.getByRole('button', { name: `Disable ${fileName}` }).click()
    await row.getByRole('button', { name: `Enable ${fileName}` }).click()
    await page.once('dialog', (dialog) => void dialog.accept())
    await row.getByRole('button', { name: `Quarantine ${fileName}` }).click()
    await row.getByRole('button', { name: `Restore ${fileName}` }).click()
    await expect(row).toContainText('enabled')
    expect(readFileSync(join(directory, 'mods', fileName))).toEqual(bytes)

    // Remove only the restored disposable fixture to exercise a real upload.
    rmSync(join(directory, 'mods', fileName))
    await page.getByRole('button', { name: 'Reload', exact: true }).click()
    await expect(row).toHaveCount(0)
    const picker = page.locator('.local-mod-upload input[type="file"]')
    await picker.setInputFiles({ name: fileName, mimeType: 'application/java-archive', buffer: bytes })
    await page.getByRole('button', { name: 'Review JARs', exact: true }).click()
    const upload = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith(`/admin/servers/${serverId}/mods/install`) && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Upload JAR', exact: true }).click()
    expect((await upload).status()).toBe(201)
    await expect(row).toContainText('0.92.13+1.20.1')
    expect(readFileSync(join(directory, 'mods', fileName))).toEqual(bytes)

    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await picker.setInputFiles({ name: 'bad@name.jar', mimeType: 'application/java-archive', buffer: bytes })
    await expect(page.locator('.local-mod-upload')).toContainText('bad@name.jar')
    await expect(page.locator('.local-mod-upload').getByRole('alert')).toContainText('Имя не должно содержать путь.')
    await expect(row).toContainText(fileName)
  } finally {
    await setBackupVisualPreferences(page, 'en', 'dark').catch(() => undefined)
    db.prepare('DELETE FROM local_servers WHERE id = ?').run(serverId)
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('batch JAR review requires an explicit filename decision and preserves the skipped file', async ({ page }) => {
  const data = process.env['MMSMANAGER_DATA_DIR']!
  const root = process.env['MMSMANAGER_SERVER_ROOT']!
  if (requireFixtureRoot() !== data || root !== join(data, 'servers')) throw new Error('Disposable browser fixture required.')
  const serverId = randomUUID()
  const directory = join(root, 'batch-jar-fixture-' + serverId)
  const mods = join(directory, 'mods')
  const original = fabricModFixture('batch_existing', '1.0.0')
  const replace = fabricModFixture('batch_existing', '2.0.0')
  const fresh = fabricModFixture('batch_new', '1.0.0')
  const db = new DatabaseSync(join(data, 'mmsmanager.sqlite'))
  db.exec('PRAGMA foreign_keys = ON')
  const at = new Date().toISOString()
  try {
    mkdirSync(mods, { recursive: true })
    writeFileSync(join(mods, 'existing.jar'), original)
    db.prepare(`INSERT INTO local_servers (id, name, directory, source, software, version, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_at, updated_at)
      VALUES (?, ?, ?, 'created', 'fabric', '1.20.1', 512, 1024, 'accepted', 1, '[]', ?, ?)`).run(serverId, 'Batch JAR fixture', directory, at, at)
    db.prepare('INSERT INTO local_server_runtime (server_id, status, updated_at, restart_required) VALUES (?, ?, ?, 0)').run(serverId, 'stopped', at)
    await signIn(page)
    await setBackupVisualPreferences(page, 'en', 'dark')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/servers/${serverId}/mods`)
    const picker = page.locator('input[name="mod-file"]')
    const batch = page.locator('.local-mod-upload')
    const choose = page.getByRole('button', { name: 'Review JARs', exact: true })
    const uploadRequests: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith(`/admin/servers/${serverId}/mods/install`)) {
        uploadRequests.push(new URL(request.url()).searchParams.get('decision') ?? '')
      }
    })
    await picker.setInputFiles([
      { name: 'EXISTING.jar', mimeType: 'application/java-archive', buffer: replace },
      { name: 'new-addon.jar', mimeType: 'application/java-archive', buffer: fresh },
      { name: 'bad-archive.jar', mimeType: 'application/java-archive', buffer: Buffer.from('not a ZIP archive') },
    ])
    await expect(batch).toContainText('EXISTING.jar')
    await expect(batch).toContainText('new-addon.jar')
    await choose.click()
    const upload = page.getByRole('button', { name: 'Upload JARs', exact: true })
    await expect(batch.getByRole('button', { name: 'Replace', exact: true })).toBeVisible()
    await expect(batch.locator('.jar-batch-item').filter({ hasText: 'bad-archive.jar' }).locator('.jar-batch-status')).toHaveText('Upload error')
    await expect(upload).toBeDisabled()
    expect(uploadRequests).toEqual([])
    expect(readFileSync(join(mods, 'existing.jar'))).toEqual(original)
    const conflictingFile = batch.locator('.jar-batch-item').filter({ hasText: 'EXISTING.jar' })
    await conflictingFile.getByRole('button', { name: 'Skip', exact: true }).click()
    await expect(conflictingFile.locator('.jar-batch-status')).toHaveText('Skipped')
    await upload.click()
    await expect(page.locator('.local-mod-row').filter({ hasText: 'new-addon.jar' })).toBeVisible()
    expect(uploadRequests).toEqual(['add'])
    expect(readFileSync(join(mods, 'existing.jar'))).toEqual(original)
    expect(existsSync(join(mods, 'EXISTING.jar'))).toBe(false)
    expect(readFileSync(join(mods, 'new-addon.jar'))).toEqual(fresh)
    expect(existsSync(join(mods, 'bad-archive.jar'))).toBe(false)
    await expectNoHorizontalOverflow(page, 'batch JAR upload mobile')

    const replacementFile = { name: 'EXISTING.jar', mimeType: 'application/java-archive', buffer: replace }
    await picker.setInputFiles(replacementFile)
    await choose.click()
    await conflictingFile.getByRole('button', { name: 'Replace', exact: true }).click()
    await batch.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(conflictingFile.locator('.jar-batch-status')).toHaveText('Skipped')
    expect(uploadRequests).toEqual(['add'])
    expect(readFileSync(join(mods, 'existing.jar'))).toEqual(original)

    await picker.setInputFiles(replacementFile)
    await choose.click()
    await conflictingFile.getByRole('button', { name: 'Replace', exact: true }).click()
    await page.getByRole('button', { name: 'Upload JAR', exact: true }).click()
    await expect(conflictingFile.locator('.jar-batch-status')).toHaveText('Installed')
    expect(uploadRequests).toEqual(['add', 'replace'])
    expect(readFileSync(join(mods, 'existing.jar'))).toEqual(replace)
    expect(existsSync(join(mods, 'EXISTING.jar'))).toBe(false)

    await picker.setInputFiles({ ...replacementFile, name: 'same-id.jar' })
    await choose.click()
    await expect(batch).toContainText('The same mod or plugin ID is used by another JAR')
    await expect(page.getByRole('button', { name: 'Upload JAR', exact: true })).toBeDisabled()
    expect(uploadRequests).toEqual(['add', 'replace'])
    expect(existsSync(join(mods, 'same-id.jar'))).toBe(false)
  } finally {
    await setBackupVisualPreferences(page, 'en', 'dark').catch(() => undefined)
    db.prepare('DELETE FROM local_servers WHERE id = ?').run(serverId)
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('real file policy opens nested configuration and keeps Member views read only', async ({ page }) => {
  const data = process.env['MMSMANAGER_DATA_DIR']!
  const root = process.env['MMSMANAGER_SERVER_ROOT']!
  if (requireFixtureRoot() !== data || root !== join(data, 'servers')) throw new Error('Disposable browser fixture required.')
  const serverId = randomUUID()
  const editorRequests: string[] = []
  page.on('request', (request) => { if (editorModule.test(request.url())) editorRequests.push(request.url()) })
  const directory = join(root, `file-policy-fixture-${serverId}`)
  const db = new DatabaseSync(join(data, 'mmsmanager.sqlite'))
  db.exec('PRAGMA foreign_keys = ON')
  let memberId: string | null = null
  let signedOut = false
  try {
    mkdirSync(join(directory, 'Custom World', 'serverconfig'), { recursive: true })
    mkdirSync(join(directory, 'config'), { recursive: true })
    writeFileSync(join(directory, 'server.properties'), 'level-name=Custom World\nserver-port=25565\n')
    writeFileSync(join(directory, 'Custom World', 'serverconfig', 'fixture.toml'), 'enabled = true\n')
    writeFileSync(join(directory, 'config', 'public.toml'), 'visible = true\n')
    writeFileSync(join(directory, 'config', '.env'), 'FIXTURE_SECRET=hidden\n')
    const at = new Date().toISOString()
    db.prepare(`INSERT INTO local_servers (id, name, directory, source, software, version, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_at, updated_at)
      VALUES (?, ?, ?, 'created', 'fabric', '1.21.4', 512, 1024, 'accepted', 1, ?, ?, ?)`)
      .run(serverId, 'File policy fixture', directory, JSON.stringify(['Custom World']), at, at)
    db.prepare('INSERT INTO local_server_runtime (server_id, status, updated_at, restart_required) VALUES (?, ?, ?, 0)').run(serverId, 'stopped', at)
    await signIn(page)
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto(`/servers/${serverId}/files`)
    await page.getByRole('button', { name: 'Custom World', exact: true }).click()
    await page.getByRole('button', { name: 'serverconfig', exact: true }).click()
    expect(editorRequests).toHaveLength(0)
    await page.getByRole('button', { name: 'fixture.toml', exact: true }).click()
    const editor = page.getByRole('dialog', { name: /Edit .*fixture.toml/ })
    await expect(editor.getByRole('textbox', { name: 'Text file contents' })).toBeVisible()
    await expect(editor.locator('.cm-lineNumbers')).toBeVisible()
    expect(editorRequests).toHaveLength(1)
    await editor.getByRole('button', { name: 'Find in file' }).click()
    await expect(editor.locator('.cm-search')).toBeVisible()
    await page.keyboard.press('Escape')
    await editor.getByRole('textbox', { name: 'Text file contents' }).fill('enabled = false\n')
    await editor.getByRole('button', { name: 'Save text' }).click()
    await expect(editor.getByText('Private recovery copies')).toBeVisible()
    expect(readFileSync(join(directory, 'Custom World', 'serverconfig', 'fixture.toml'), 'utf8')).toBe('enabled = false\n')
    await page.screenshot({ path: screenshotPath('file-policy-editor-desktop.png'), fullPage: true })
    await editor.getByRole('textbox', { name: 'Text file contents' }).fill('unsaved = true\n')
    writeFileSync(join(directory, 'Custom World', 'serverconfig', 'fixture.toml'), 'external = true\n')
    await editor.getByRole('button', { name: 'Save text' }).click()
    await expect(editor.getByRole('button', { name: 'Copy unsaved text' })).toBeVisible()
    await page.once('dialog', (dialog) => void dialog.accept())
    await editor.getByRole('button', { name: 'Reload file' }).click()
    await expect(editor.getByRole('textbox', { name: 'Text file contents' })).toHaveText('external = true')
    await editor.getByRole('button', { name: 'Close' }).click()

    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'mmsmanager_csrf')?.value
    if (!csrf) throw new Error('Missing fixture CSRF token.')
    const password = 'Disposable file member password 84!'
    const username = `file-${serverId.slice(0, 8)}`
    const created = await page.request.post('/api/v1/admin/users', {
      headers: { origin: new URL(page.url()).origin, 'x-mms-csrf': decodeURIComponent(csrf) }, data: { username, displayName: 'File Member', password, role: 'member' },
    })
    expect(created.status()).toBe(201)
    memberId = (await created.json() as { user: { id: string } }).user.id
    await page.goto(`/servers/${serverId}/access`)
    const access = page.getByTestId('granular-access')
    await access.getByRole('combobox', { name: 'Member account' }).selectOption(memberId)
    await access.getByRole('checkbox', { name: 'View server', exact: true }).check()
    await access.getByRole('searchbox').fill('files')
    await expect(access.getByRole('checkbox', { name: 'Edit files', exact: true })).not.toBeChecked()
    await page.screenshot({ path: screenshotPath('file-policy-access-desktop.png'), fullPage: true })
    await access.getByRole('checkbox', { name: 'Browse and read files', exact: true }).check()
    await page.once('dialog', dialog => void dialog.accept())
    await access.getByRole('button', { name: 'Save permissions' }).click()
    await expect(page.getByText('Permissions saved and active immediately.')).toBeVisible()
    const fileAccess = page.locator('.file-access-editor')
    await fileAccess.getByRole('checkbox', { name: 'List folders' }).check()
    await fileAccess.getByRole('checkbox', { name: 'Read text' }).check()
    await fileAccess.getByRole('button', { name: 'Add path rule' }).click()
    await fileAccess.getByRole('button', { name: 'Add path rule' }).click()
    const readRule = fileAccess.locator('.file-access-rule').nth(1)
    await readRule.getByLabel('Operation').selectOption('read')
    await readRule.getByLabel('Path').fill('config/public.toml')
    await readRule.getByLabel('Scope').selectOption('file')
    await fileAccess.getByRole('button', { name: 'Save file access' }).click()
    await expect(fileAccess.getByText('File access saved and active immediately.')).toBeVisible()
    await fileAccess.getByLabel('Path', { exact: true }).last().fill('config/public.toml')
    await fileAccess.getByRole('button', { name: 'Check access' }).click()
    await expect(fileAccess.getByText('Explicit rule', { exact: false }).first()).toBeVisible()
    await signOut(page); signedOut = true
    await signIn(page, username, password)
    await page.goto(`/servers/${serverId}/files`)
    await expect(page.getByRole('button', { name: 'Custom World', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'config', exact: true }).click()
    await page.getByRole('button', { name: 'public.toml', exact: true }).click()
    const readOnly = page.getByRole('dialog', { name: /View .*public.toml/ })
    await expect(readOnly.getByRole('textbox', { name: 'Text file contents' })).toBeVisible()
    await expect(readOnly.getByRole('button', { name: 'Save text' })).toHaveCount(0)
    await readOnly.getByRole('button', { name: 'Close' }).click()
    await signOut(page); signedOut = false
    await signIn(page)

    const csrfAgain = (await page.context().cookies()).find((cookie) => cookie.name === 'mmsmanager_csrf')?.value
    const language = await page.request.patch('/api/v1/profile/preferences', { headers: { origin: new URL(page.url()).origin, 'x-mms-csrf': decodeURIComponent(csrfAgain ?? '') }, data: { language: 'ru' } })
    expect(language.status()).toBe(200)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/servers/${serverId}/files`)
    await page.getByRole('button', { name: 'Custom World', exact: true }).click()
    await page.getByRole('button', { name: 'serverconfig', exact: true }).click()
    await page.getByRole('button', { name: 'fixture.toml', exact: true }).click()
    await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Содержимое текстового файла' })).toBeVisible()
    await expectNoHorizontalOverflow(page, 'Russian file editor mobile')
    await page.screenshot({ path: screenshotPath('file-policy-editor-russian-mobile.png'), fullPage: true, animations: 'disabled' })
    await page.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).click()
    await page.goto(`/servers/${serverId}/access`)
    const mobileAccess = page.getByTestId('granular-access')
    await mobileAccess.getByRole('combobox', { name: 'Учётная запись участника' }).selectOption(memberId)
    await mobileAccess.getByRole('searchbox').fill('файл')
    await expectNoHorizontalOverflow(page, 'Russian file access mobile')
    await page.screenshot({ path: screenshotPath('file-policy-access-russian-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally {
    if (signedOut) { await signOut(page).catch(() => undefined); await signIn(page).catch(() => undefined) }
    db.prepare('DELETE FROM local_servers WHERE id = ?').run(serverId)
    if (memberId) db.prepare('DELETE FROM users WHERE id = ?').run(memberId)
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('real world rename requires a safety confirmation and file limits persist', async ({ page }) => {
  test.setTimeout(120_000)
  const data = process.env['MMSMANAGER_DATA_DIR']!
  const root = process.env['MMSMANAGER_SERVER_ROOT']!
  if (requireFixtureRoot() !== data || root !== join(data, 'servers')) throw new Error('Disposable browser fixture required.')
  const serverId = randomUUID()
  const directory = join(root, 'world-fixture-' + serverId)
  const db = new DatabaseSync(join(data, 'mmsmanager.sqlite'))
  db.exec('PRAGMA foreign_keys = ON')
  let originalLimits: unknown
  let headers: Record<string, string> = {}
  try {
    mkdirSync(join(directory, 'world', 'region'), { recursive: true })
    writeFileSync(join(directory, 'world', 'level.dat'), 'fixture-level')
    writeFileSync(join(directory, 'world', 'region', 'r.0.0.mca'), 'fixture-region')
    writeFileSync(join(directory, 'server.properties'), 'level-name=world\nserver-port=25565\n')
    const at = new Date().toISOString()
    db.prepare(`INSERT INTO local_servers (id, name, directory, source, software, version, min_memory_mb, max_memory_mb, eula, managed, world_folders, created_at, updated_at)
      VALUES (?, ?, ?, 'created', 'vanilla', '1.21.4', 512, 1024, 'accepted', 1, '[]', ?, ?)`).run(serverId, 'World fixture', directory, at, at)
    db.prepare('INSERT INTO local_server_runtime (server_id, status, updated_at, restart_required) VALUES (?, ?, ?, 0)').run(serverId, 'stopped', at)
    await signIn(page)
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'mmsmanager_csrf')?.value
    if (!csrf) throw new Error('Missing fixture CSRF token.')
    headers = { origin: new URL(page.url()).origin, 'x-mms-csrf': decodeURIComponent(csrf) }
    await page.request.patch('/api/v1/profile/preferences', { headers, data: { language: 'en' } })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto(`/servers/${serverId}/worlds`)
    const row = page.locator('.local-world-row').filter({ has: page.getByText('world', { exact: true }) }).first()
    await row.getByRole('button', { name: 'Rename world folder' }).click()
    const dialog = page.getByRole('dialog', { name: 'Rename world folder' })
    await dialog.getByLabel('New world folder name').fill('world-copy')
    await expect(dialog.getByRole('button', { name: 'Rename world folder' })).toBeDisabled()
    await dialog.getByLabel('Type the confirmation').fill('RENAME world TO world-copy')
    await page.screenshot({ path: screenshotPath('world-rename-desktop.png'), fullPage: true, animations: 'disabled' })
    await dialog.getByRole('button', { name: 'Rename world folder' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'World renamed. Safety snapshot' })).toBeVisible({ timeout: 30_000 })
    expect(readFileSync(join(directory, 'world-copy', 'level.dat'), 'utf8')).toBe('fixture-level')
    await page.goto('/settings')
    await page.getByRole('button', { name: 'File limits' }).click()
    const textLimit = page.getByLabel('Text editing limit')
    await expect(textLimit).toHaveValue('512')
    originalLimits = await (await page.request.get('/api/v1/admin/file-limits')).json()
    await textLimit.fill('1024')
    await page.getByRole('button', { name: 'Save file limits' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'File limits were saved.' })).toBeVisible()
    expect(await (await page.request.get('/api/v1/admin/file-limits')).json()).toMatchObject({ textBytes: 1024 * 1024 })
    await page.setViewportSize({ width: 390, height: 844 })
    await expectNoHorizontalOverflow(page, 'File limits mobile')
    await page.screenshot({ path: screenshotPath('file-limits-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally {
    if (originalLimits && Object.keys(headers).length) await page.request.patch('/api/v1/admin/file-limits', { headers, data: originalLimits })
    db.prepare('DELETE FROM local_server_world_operations WHERE server_id = ?').run(serverId)
    db.prepare('DELETE FROM local_server_backups WHERE server_id = ?').run(serverId)
    db.prepare('DELETE FROM local_servers WHERE id = ?').run(serverId)
    db.close()
    rmSync(directory, { recursive: true, force: true })
    rmSync(join(data, 'server-backups', serverId), { recursive: true, force: true })
  }
})

test('official catalog picker handles previews, experimental choices and responsive themes', async ({ page }) => {
  test.setTimeout(120_000)
  page.setDefaultTimeout(10_000)
  await signIn(page)
  const versions = ['1.21.4', '24w14a', '1.21.3', '1.21.2', '1.21.1', '1.21', '1.20.6', '1.20.5', '1.20.4', '1.20.3', '1.20.2', '1.20.1']
  const channels = Object.fromEntries(versions.map((id) => [id, id === '24w14a' ? 'snapshot' : 'release']))
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [{ path: '/tmp/mmsmanager-e2e-java', version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' }] } }))
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    const software = query.get('software') ?? 'vanilla'
    const selected = query.get('version')
    return route.fulfill({ json: {
      software, versions, versionChannels: channels, loaders: software === 'fabric' && selected ? ['0.20.1'] : [],
      experimentalLoaders: software === 'fabric' && selected ? ['0.20.0', '0.19.0'] : [],
      installerVersion: software === 'fabric' ? '1.1.2' : null,
      installerVersions: software === 'fabric' ? ['1.1.2'] : [], experimentalInstallers: software === 'fabric' ? ['1.1.1'] : [],
      verifiedLoader: query.get('loaderVersion') ?? undefined, verifiedInstaller: query.get('installerVersion') ?? undefined,
      builds: software === 'paper' && selected ? [232, 231] : [], requiredJavaMajor: selected ? 21 : null,
    } })
  })
  for (const language of ['en', 'ru'] as const) {
    for (const theme of ['dark', 'light'] as const) {
      await setBackupVisualPreferences(page, language, theme)
      await page.goto('/')
      await expect(page.locator('html')).toHaveAttribute('lang', language)
      for (const width of [1280, 1920, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
        await page.getByRole('button', { name: language === 'en' ? 'Create server' : 'Создать сервер', exact: true }).click()
        const dialog = page.locator('.install-wizard')
        const game = dialog.getByLabel(language === 'en' ? 'Minecraft version' : 'Версия Minecraft', { exact: true })
        const loader = dialog.getByLabel(language === 'en' ? 'Fabric version' : 'Версия Fabric', { exact: true })
        const installer = dialog.getByLabel(language === 'en' ? 'Fabric installer version' : 'Версия установщика Fabric', { exact: true })
        await expect(dialog).toBeVisible()
        await dialog.locator('.wizard-footer .button-primary').click()
        await dialog.getByRole('button', { name: /Fabric/ }).click()
        await expect(game).toHaveValue('1.21.4')
        await dialog.getByRole('searchbox').first().fill('1.20.1')
        await game.selectOption('1.20.1')
        await dialog.getByRole('searchbox').first().fill('')
        if (width === 1280) await dialog.locator('.version-catalog').screenshot({ path: resolve(screenshotDir, `catalog-search-${language}-${theme}.png`), animations: 'disabled' })
        await dialog.locator('.catalog-channels button').last().click()
        await expect(game).toHaveValue('24w14a · ' + (language === 'en' ? 'Snapshot' : 'Снимок'))
        await expect(game).toHaveAttribute('readonly', '')
        await expect(loader).toHaveValue('0.20.1')
        await loader.selectOption('0.19.0')
        await installer.selectOption('1.1.1')
        const accept = dialog.locator('.catalog-experimental input[type="checkbox"]')
        await expect(accept).toBeVisible()
        await expect(dialog.locator('.wizard-footer .button-primary')).toBeDisabled()
        await accept.check()
        await expect(dialog.locator('.wizard-footer .button-primary')).toBeEnabled()
        await expectNoHorizontalOverflow(page, `catalog ${language} ${theme} ${width}`)
        await dialog.locator('.version-catalog').screenshot({ path: resolve(screenshotDir, `catalog-${language}-${theme}-${width}.png`), animations: 'disabled' })
        if (language === 'en' && theme === 'dark' && width === 1280) {
          await dialog.getByRole('button', { name: 'Continue' }).click()
          await dialog.getByRole('button', { name: 'Continue' }).click()
          await expect(dialog.getByText('1.1.1', { exact: true })).toBeVisible()
          await page.screenshot({ path: resolve(screenshotDir, 'catalog-review-en-dark-1280.png'), animations: 'disabled' })
        }
        await dialog.locator('.wizard-header button').click()
      }
    }
  }
  await setBackupVisualPreferences(page, 'en', 'dark')
})

test('catalog errors retry and Paper replacement requires an explicit stable build', async ({ page }) => {
  await signIn(page)
  const fixture = await mockLocalServer(page, 'stopped')
  await page.route(`**/api/v1/admin/servers/${fixture.serverId}/software`, (route) => route.fulfill({ json: { detection: {
    serverId: fixture.serverId, registeredSoftware: 'paper', registeredVersion: '1.21.4', detectedSoftware: null,
    detectedVersion: null, loaderVersion: null, launchStrategy: null, jarName: null, registrationMatches: false, rollbackAvailable: false,
  } } }))
  let fail = true
  let noStable = true
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    const software = query.get('software') ?? 'vanilla'
    const selected = query.get('version')
    if (software === 'paper' && fail) return route.fulfill({ status: 503, json: { error: { code: 'PROVIDER_RATE_LIMITED', message: 'Official provider metadata returned HTTP 429. Try again later.' } } })
    return route.fulfill({ json: { software, versions: ['1.21.4'], loaders: [], experimentalLoaders: [], installerVersion: null,
      builds: software === 'paper' && selected && !noStable ? [232, 231] : [], requiredJavaMajor: selected ? 21 : null,
      unavailableReason: software === 'paper' && selected && noStable ? 'no-stable-build' : null, paperChannels: ['ALPHA'],
    } })
  })
  await page.goto(`/servers/${fixture.serverId}/overview`)
  await expect(page.getByRole('heading', { name: 'Recover Forge or NeoForge registration' })).toHaveCount(0)
  await page.goto(`/servers/${fixture.serverId}/software`)
  await expect(page.getByRole('heading', { name: 'Recover Forge or NeoForge registration' })).toBeVisible()
  await page.getByLabel('Server software').selectOption('paper')
  await expect(page.getByRole('alert')).toContainText('HTTP 429')
  await page.screenshot({ path: resolve(screenshotDir, 'catalog-provider-error.png'), fullPage: true, animations: 'disabled' })
  fail = false
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText(/No stable Paper build/)).toContainText('ALPHA')
  await page.screenshot({ path: resolve(screenshotDir, 'catalog-paper-empty.png'), fullPage: true, animations: 'disabled' })
  const replace = page.getByRole('button', { name: 'Create backup and replace software' })
  await expect(replace).toBeDisabled()
  noStable = false
  await page.getByLabel('Server software').selectOption('vanilla')
  await page.getByLabel('Server software').selectOption('paper')
  await expect(page.getByLabel('Paper stable build')).toHaveValue('232')
  await page.getByLabel('Paper stable build').selectOption('231')
  await page.getByRole('checkbox', { name: /I understand compatibility may change/ }).check()
  await page.getByRole('textbox', { name: /Type the exact server name to confirm/ }).fill('Local Fixture')
  await expect(replace).toBeEnabled()
  await page.screenshot({ path: resolve(screenshotDir, 'catalog-paper-replacement-desktop.png'), fullPage: true, animations: 'disabled' })
})

test('Fabric requires verification of the selected installer combination', async ({ page }) => {
  await signIn(page)
  let unavailable = true
  await page.route('**/api/v1/admin/server-installs/catalog?*', (route) => {
    const query = new URL(route.request().url()).searchParams
    const loader = query.get('loaderVersion')
    const installer = query.get('installerVersion')
    if (loader && installer && unavailable) return route.fulfill({ status: 409, json: { error: { code: 'BUILD_UNAVAILABLE', message: 'Fabric does not provide a server artifact for this game, loader and installer combination.' } } })
    return route.fulfill({ json: { software: 'fabric', versions: ['1.20.1'], loaders: ['0.20.1'], experimentalLoaders: [],
      builds: [], installerVersion: '1.1.2', installerVersions: ['1.1.2'], requiredJavaMajor: 21,
      verifiedLoader: loader ?? undefined, verifiedInstaller: installer ?? undefined } })
  })
  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  const dialog = page.locator('.install-wizard')
  await dialog.locator('.wizard-footer .button-primary').click()
  await dialog.getByRole('button', { name: /Fabric/ }).click()
  await expect(dialog.getByRole('alert')).toContainText('does not provide a server artifact')
  await expect(dialog.locator('.wizard-footer .button-primary')).toBeDisabled()
  unavailable = false
  await dialog.getByRole('button', { name: 'Retry' }).click()
  await expect(dialog.locator('.wizard-footer .button-primary')).toBeEnabled()
})

test('late catalog responses cannot replace the current version and Paper review retains the selected build', async ({ page }) => {
  await signIn(page)
  let releaseSnapshot: (() => void) | undefined
  let snapshotStarted = false
  await page.route('**/api/v1/admin/java', (route) => route.fulfill({ json: { runtimes: [{ path: '/tmp/mmsmanager-e2e-java', version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' }] } }))
  await page.route('**/api/v1/admin/server-installs/catalog?*', async (route) => {
    const query = new URL(route.request().url()).searchParams
    const software = query.get('software') ?? 'vanilla'
    const version = query.get('version')
    if (version === '24w14a') {
      snapshotStarted = true
      await new Promise<void>((resolveDelay) => { releaseSnapshot = resolveDelay })
    }
    try {
      await route.fulfill({ json: { software, versions: ['1.21.4', '24w14a'], versionChannels: { '1.21.4': 'release', '24w14a': 'snapshot' },
        loaders: [], experimentalLoaders: [], installerVersion: null, builds: software === 'paper' && version ? [232, 231] : [],
        requiredJavaMajor: version ? (version === '24w14a' ? 22 : 21) : null } })
    } catch { /* The browser may have aborted the superseded request. */ }
  })
  await page.getByRole('button', { name: 'Create server', exact: true }).click()
  const dialog = page.locator('.install-wizard')
  await dialog.locator('.wizard-footer .button-primary').click()
  await expect(dialog.getByText('Required Java version 21+')).toBeVisible()
  await dialog.locator('.catalog-channels button').last().click()
  await expect.poll(() => snapshotStarted).toBe(true)
  await expect(dialog.getByText('Contacting official version metadata…')).toBeVisible()
  await dialog.locator('.version-catalog').screenshot({ path: resolve(screenshotDir, 'catalog-loading.png'), animations: 'disabled' })
  await dialog.locator('.catalog-channels button').nth(1).click()
  await expect(dialog.getByText('Required Java version 21+')).toBeVisible()
  releaseSnapshot?.()
  await expect(dialog.getByText('Required Java version 22+')).toHaveCount(0)
  await dialog.getByRole('button', { name: /Paper/ }).click()
  await expect(dialog.getByLabel('Paper stable build')).toHaveValue('232')
  await dialog.getByLabel('Paper stable build').selectOption('231')
  await dialog.locator('.wizard-footer .button-primary').click()
  await dialog.locator('.wizard-footer .button-primary').click()
  await expect(dialog.getByText(/Paper 1.21.4 · build 231/)).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDir, 'catalog-paper-review.png'), animations: 'disabled' })
})

test('world trash preserves an isolated world, refuses an overwrite and keeps safety backups', async ({ page }) => {
  test.setTimeout(150_000)
  const data = process.env['MMSMANAGER_DATA_DIR']!
  const root = process.env['MMSMANAGER_SERVER_ROOT']!
  if (requireFixtureRoot() !== data || root !== join(data, 'servers')) throw new Error('Disposable browser fixture required.')
  const serverId = randomUUID()
  const directory = join(root, 'world-trash-fixture-' + serverId)
  const primary = join(directory, 'world')
  const original = join(directory, 'world-extra')
  const alternate = join(directory, 'world-restored')
  const sibling = join(directory, 'world-sibling')
  const nested = join('DIM-1', 'region', 'r.0.0.mca')
  const region = Buffer.from([0x50, 0x4b, 0x11, 0xfb, 0xfa, 0x45])
  const primaryBytes = Buffer.from('primary world stays untouched')
  const levelBytes = Buffer.from('extra world data')
  const conflictBytes = Buffer.from('unrelated active directory must not be overwritten')
  const at = new Date().toISOString()
  const db = new DatabaseSync(join(data, 'mmsmanager.sqlite'))
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  try {
    mkdirSync(primary, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'level.dat'), 'separate trash item')
    mkdirSync(join(original, 'DIM-1', 'region'), { recursive: true })
    writeFileSync(join(primary, 'level.dat'), primaryBytes)
    writeFileSync(join(original, 'level.dat'), levelBytes)
    writeFileSync(join(original, nested), region)
    writeFileSync(join(directory, 'server.properties'), 'level-name=world\nserver-port=35971\n')
    db.prepare(`INSERT INTO local_servers (id,name,directory,source,software,version,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at)
      VALUES (?, 'World trash fixture', ?, 'created','vanilla','1.21.4',512,1024,'accepted',1,'["world-extra","world-sibling"]',?,?)`).run(serverId, directory, at, at)
    db.prepare("INSERT INTO local_server_runtime (server_id,status,updated_at,restart_required) VALUES (?,'stopped',?,0)").run(serverId, at)
    await signIn(page)
    await setBackupVisualPreferences(page, 'en', 'dark')
    await page.setViewportSize({ width: 1440, height: 980 })
    await page.goto(`/servers/${serverId}/worlds`)
    const worlds = () => page.locator('.local-world-row')
    const row = (name: string) => worlds().filter({ has: page.getByText(name, { exact: true }) }).first()
    const dialog = () => page.getByRole('dialog').or(page.getByRole('alertdialog')).first()
    const confirmation = () => dialog().getByLabel(/Type the confirmation/i)
    const close = () => dialog().getByRole('button', { name: /^(Cancel|Close)$/ })
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'mmsmanager_csrf')?.value
    if (!csrf) throw new Error('Missing fixture CSRF token.')
    const headers = { origin: new URL(page.url()).origin, 'x-mms-csrf': decodeURIComponent(csrf) }
    const rootApi = `/api/v1/admin/servers/${serverId}/worlds/trash`
    const primaryRejected = await page.request.post(rootApi, { headers, data: { source: 'world', confirmation: 'TRASH world' } })
    expect(primaryRejected.ok()).toBe(false)
    expect(await primaryRejected.text()).not.toContain(directory)
    expect(readFileSync(join(primary, 'level.dat'))).toEqual(primaryBytes)
    const itemId = async (name: string): Promise<string> => {
      const response = await page.request.get(rootApi)
      expect(response.ok(), await response.text()).toBe(true)
      const json: unknown = await response.json()
      const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
      const find = (value: unknown): string | undefined => {
        if (Array.isArray(value)) return value.map(find).find(Boolean)
        if (!value || typeof value !== 'object') return undefined
        const record = value as Record<string, unknown>
        if (typeof record['id'] === 'string' && uuid.test(record['id']) && record['id'] !== serverId && Object.values(record).includes(name)) return record['id']
        return Object.values(record).map(find).find(Boolean)
      }
      const result = find(json)
      if (!result) throw new Error('Missing trash metadata for ' + name)
      expect(JSON.stringify(json)).not.toContain(directory)
      return result
    }
    const move = async (name: string) => {
      await row(name).getByRole('button', { name: /^Move to trash$/i }).click()
      await expect(dialog()).toBeVisible()
      const submit = dialog().getByRole('button', { name: /^Move to trash$/i })
      await expect(submit).toBeDisabled()
      await confirmation().fill('TRASH ' + name)
      await submit.click()
      await expect.poll(() => existsSync(join(directory, name)), { timeout: 30_000 }).toBe(false)
      await expect(dialog()).toHaveCount(0, { timeout: 30_000 })
    }
    await row('world-extra').getByRole('button', { name: /^Move to trash$/i }).click()
    await close().click()
    expect(readFileSync(join(original, nested))).toEqual(region)
    await move('world-extra')
    await expect(page.getByRole('heading', { name: 'World trash', exact: true })).toBeVisible()
    await page.getByRole('button', { name: /^Restore world$/i }).first().click()
    await confirmation().fill('RESTORE world-extra')
    await dialog().getByRole('button', { name: /^Restore world$/i }).click()
    await expect(dialog()).toHaveCount(0, { timeout: 30_000 })
    expect(readFileSync(join(original, 'level.dat'))).toEqual(levelBytes)
    expect(readFileSync(join(original, nested))).toEqual(region)
    await move('world-extra')
    const id = await itemId('world-extra')
    await expect(page.getByText('world-extra', { exact: true }).first()).toBeVisible()
    await page.screenshot({ path: screenshotPath('world-trash-en-dark-desktop.png'), fullPage: true, animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.reload()
    await expect(page.getByRole('heading', { name: /Корзина/i }).first()).toBeVisible()
    await expect(page.getByText('world-extra', { exact: true }).first()).toBeVisible()
    await expectNoHorizontalOverflow(page, 'world trash mobile list in Russian')
    await page.screenshot({ path: screenshotPath('world-trash-ru-light-mobile.png'), fullPage: true, animations: 'disabled' })
    await setBackupVisualPreferences(page, 'en', 'dark')
    await page.reload()
    expect(readFileSync(join(primary, 'level.dat'))).toEqual(primaryBytes)

    mkdirSync(original)
    writeFileSync(join(original, 'level.dat'), conflictBytes)
    const blocked = await page.request.post(rootApi + '/' + id + '/restore', { headers, data: { confirmation: 'RESTORE world-extra' } })
    expect(blocked.ok()).toBe(false)
    expect(await blocked.text()).not.toContain(directory)
    expect(readFileSync(join(original, 'level.dat'))).toEqual(conflictBytes)
    await page.getByRole('button', { name: /^Restore world$/i }).first().click()
    await dialog().getByLabel(/Restore as/i).fill('world-restored')
    await confirmation().fill('RESTORE world-restored')
    await page.setViewportSize({ width: 390, height: 844 })
    await expectNoHorizontalOverflow(page, 'world trash mobile restore')
    await page.screenshot({ path: screenshotPath('world-trash-restore-en-dark-mobile.png'), animations: 'disabled' })
    await dialog().getByRole('button', { name: /^Restore world$/i }).click()
    await expect.poll(() => existsSync(join(alternate, nested)), { timeout: 30_000 }).toBe(true)
    await expect(dialog()).toHaveCount(0, { timeout: 30_000 })
    expect(readFileSync(join(alternate, nested))).toEqual(region)
    expect(readFileSync(join(alternate, 'level.dat'))).toEqual(levelBytes)
    expect(readFileSync(join(original, 'level.dat'))).toEqual(conflictBytes)
    await move('world-restored')
    const secondId = await itemId('world-restored')
    await move('world-sibling')
    const siblingId = await itemId('world-sibling')
    const purge = () => page.locator('article').filter({ has: page.getByText('world-restored', { exact: true }) }).getByRole('button', { name: /^Delete permanently$/i })
    await purge().click()
    await close().click()
    expect(await itemId('world-restored')).toBe(secondId)
    await purge().click()
    await expect(dialog().getByRole('button', { name: /^Delete permanently$/i })).toBeDisabled()
    await page.screenshot({ path: screenshotPath('world-trash-permanent-confirmation.png'), animations: 'disabled' })
    await confirmation().fill('DELETE ' + secondId)
    await dialog().getByRole('button', { name: /^Delete permanently$/i }).click()
    await expect(dialog()).toHaveCount(0, { timeout: 30_000 })
    const safety = db.prepare('SELECT count(*) AS n FROM local_server_backups WHERE server_id=?').get(serverId) as { n: number }
    expect(safety.n).toBeGreaterThanOrEqual(4)
    expect(await itemId('world-sibling')).toBe(siblingId)
    await expect(purge()).toHaveCount(0)
    expect(readFileSync(join(primary, 'level.dat'))).toEqual(primaryBytes)
    expect(readFileSync(join(original, 'level.dat'))).toEqual(conflictBytes)
  } finally { db.close() }
})

test('Nodes shows the four provider states in English and on a Russian phone', async ({ page }) => {
  await signIn(page)
  const seen = new Date().toISOString()
  const makeNode = (name: string, status: 'online' | 'offline' | 'connecting' | 'incompatible') => ({
    id: randomUUID(), name, status, revoked: false,
    lastSeenAt: status === 'connecting' ? null : seen,
    host: status === 'online' ? { hostname: 'disposable-node', os: 'Linux', arch: 'x64', agentVersion: '0.1.0' } : null,
    inventoryState: status === 'online' ? 'ready' : 'unconfigured',
    servers: status === 'online' ? [{ id: randomUUID(), name: 'Isolated Paper server', software: 'paper', version: '1.21.4' }] : [],
  })
  const nodes = [makeNode('Fixture Online', 'online'), makeNode('Fixture Offline', 'offline'),
    makeNode('Fixture Connecting', 'connecting'), makeNode('Fixture Incompatible', 'incompatible')]
  await page.route('**/api/v1/admin/nodes', route => route.fulfill({ json: { nodes } }))
  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/nodes')
  await expect(page.getByRole('heading', { name: 'Nodes', exact: true })).toBeVisible()
  for (const [fixture, status] of [['Fixture Online', 'Online'], ['Fixture Offline', 'Offline'],
    ['Fixture Connecting', 'Connecting'], ['Fixture Incompatible', 'Incompatible']] as const) {
    const node = page.locator('.node-card').filter({ has: page.getByRole('heading', { name: fixture, exact: true }) })
    await expect(node.getByText(status, { exact: true })).toBeVisible()
  }
  await expect(page.getByText('Isolated Paper server', { exact: true })).toBeVisible()
  await expect(page.locator('.node-card').getByRole('button', { name: /^(Start|Stop|Restart)$/ })).toHaveCount(0)
  await expectNoHorizontalOverflow(page, 'Nodes EN at 1440px')
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/nodes')
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await expect(page.getByRole('heading', { name: 'Узлы', exact: true })).toBeVisible()
    for (const status of ['В сети', 'Не в сети', 'Подключается', 'Несовместим']) {
      await expect(page.locator('.node-card').getByText(status, { exact: true })).toBeVisible()
    }
    await expectNoHorizontalOverflow(page, 'Nodes RU at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'nodes-all-states-ru-light-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('remote server dashboard separates nodes and checks one command ID after a lost response', async ({ page }) => {
  await signIn(page)
  const [alpha, beta, serverId] = [randomUUID(), randomUUID(), randomUUID()]
  let online = true, state = 'stopped', receipt = '', posts = 0
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [
    { id: alpha, name: 'Runtime Alpha', online, servers: [{ id: serverId, name: 'Survival on Alpha', software: 'vanilla', version: '1.21.4', port: 25565, state, lastExitCode: null, managed: true }] },
    { id: beta, name: 'Runtime Beta', online: false, servers: [{ id: serverId, name: 'Survival on Beta', software: 'paper', version: '1.21.4', port: 25566, state: 'running', lastExitCode: null, managed: true }] },
  ] } }))
  await page.route(`**/api/v1/admin/nodes/${alpha}/commands`, async route => {
    ++posts
    receipt = route.request().headers()['idempotency-key'] ?? ''
    expect(receipt).toMatch(/^[a-f0-9-]{36}$/)
    expect(route.request().postDataJSON()).toEqual({ type: 'start', serverId })
    state = 'running'
    await route.abort()
  })
  await page.route(`**/api/v1/admin/nodes/${alpha}/commands/*`, async route => {
    expect(route.request().url().split('/').at(-1)).toBe(receipt)
    await route.fulfill({ json: { id: receipt, status: 'succeeded', error: null, serverId } })
  })
  await page.route(`**/api/v1/admin/nodes/${alpha}/servers/${serverId}/console?after=*`, route =>
    route.fulfill({ json: { online: true, lines: [{ seq: 1, text: 'Vanilla fixture ready' }] } }))

  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/servers')
  await expect(page.getByRole('heading', { name: 'Registered servers', exact: true })).toBeVisible()
  const betaCard = page.getByRole('link', { name: /Survival on Beta/ })
  await expect(betaCard.getByText('Offline', { exact: true })).toBeVisible()
  await expect(betaCard.getByText('Running', { exact: true })).toHaveCount(0)
  await page.locator('.servers-page-actions').getByRole('button', { name: 'Create server' }).click()
  const wizard = page.getByRole('dialog', { name: 'Create server' })
  const target = wizard.getByLabel('Install on')
  await expect(target.locator('option')).toHaveText(['Local machine', 'Runtime Alpha'])
  await target.selectOption(alpha)
  await page.screenshot({ path: resolve(screenshotDir, 'remote-runtime-target-desktop.png'), fullPage: true, animations: 'disabled' })
  await wizard.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('link', { name: /Survival on Alpha/ }).click()
  await expect(page.getByRole('heading', { name: 'Survival on Alpha' })).toBeVisible()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByText('Command completed', { exact: true })).toBeVisible()
  expect(posts).toBe(1)
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  await page.getByRole('link', { name: 'Console', exact: true }).click()
  await expect(page.getByRole('log')).toContainText('Vanilla fixture ready')
  await page.screenshot({ path: resolve(screenshotDir, 'remote-runtime-console-desktop.png'), fullPage: true, animations: 'disabled' })
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    online = false
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/servers/nodes/${alpha}/${serverId}/overview`)
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await expect(page.getByText('Узел не в сети или недоступен. Текущее состояние сервера неизвестно.', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Остановить', exact: true })).toBeDisabled()
    await expectNoHorizontalOverflow(page, 'offline remote server at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'remote-runtime-offline-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('remote telemetry dashboard, node and calendar keep fresh and offline observations separate', async ({ page }) => {
  await signIn(page)
  const [alpha, beta, serverId] = [randomUUID(), randomUUID(), randomUUID()]
  const date = '2026-10-25'
  const from = Date.parse('2026-10-24T22:00:00Z')
  const to = from + 25 * 60 * 60_000
  const at = Date.now()
  const reading = {
    at, intervalMs: 1000,
    host: { cpuPercent: 23, cpuModel: 'Fixture CPU', coreCount: 8, memoryUsedBytes: 3 * 2 ** 30, memoryTotalBytes: 8 * 2 ** 30,
      swapUsedBytes: 0, swapTotalBytes: 2 * 2 ** 30, rxBytesPerSecond: 4096, txBytesPerSecond: 1024, uptimeSeconds: 3661,
      loadAverage: [0.1, 0.2, 0.3], temperatures: [{ name: 'Package', celsius: 45 }],
      disks: [{ id: 'data', name: 'Data disk', totalBytes: 20 * 2 ** 30, usedBytes: 4 * 2 ** 30, availableBytes: 16 * 2 ** 30 }] },
    servers: [{ id: serverId, name: 'Telemetry Survival', state: 'running', cpuPercent: 10, memoryRssBytes: 512 * 2 ** 20,
      playersOnline: 3, uptimeSeconds: 500, lastExitCode: null, tps: null, mspt: null }],
  }
  let online = true
  const inventory = [
    { id: alpha, name: 'Telemetry Alpha', servers: [{ id: serverId, name: 'Telemetry Survival', software: 'vanilla', version: '1.21.4', port: 25565, state: 'running', lastExitCode: null, managed: true }] },
    { id: beta, name: 'Telemetry Beta', servers: [{ id: serverId, name: 'Telemetry Archive', software: 'paper', version: '1.21.4', port: 25566, state: 'running', lastExitCode: null, managed: true }] },
  ]
  await page.route('**/api/v1/admin/nodes/runtime', (route) => route.fulfill({ json: { nodes: inventory.map((node) => ({ ...node, online: node.id === alpha && online })) } }))
  await page.route('**/api/v1/admin/nodes', (route) => route.fulfill({ json: { nodes: inventory.map((node) => ({
    id: node.id, name: node.name, status: node.id === alpha && online ? 'online' : 'offline', revoked: false,
    lastSeenAt: new Date(at).toISOString(), host: null, inventoryState: 'unconfigured', servers: [],
  })) } }))
  await page.route(/\/api\/v1\/admin\/nodes\/telemetry(\?|$)/, (route) => {
    const nodeId = new URL(route.request().url()).searchParams.get('nodeId')
    const nodes = [
      { id: alpha, name: 'Telemetry Alpha', online, lastSampleAt: at, sample: reading },
      { id: beta, name: 'Telemetry Beta', online: false, lastSampleAt: at - 90_000, sample: {
        ...reading, at: at - 90_000, host: { ...reading.host, cpuPercent: 88 }, servers: [{ ...reading.servers[0], playersOnline: 77 }],
      } },
    ]
    return route.fulfill({ json: { nodes: nodeId ? nodes.filter((node) => node.id === nodeId) : nodes } })
  })
  await page.route(`**/api/v1/admin/nodes/${alpha}/telemetry/calendar?*`, (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('serverId')).toBe(serverId)
    return route.fulfill({ json: { days: [{ date: '2026-10-24', samples: 0 }, { date, samples: 43 }] } })
  })
  await page.route(`**/api/v1/admin/nodes/${alpha}/telemetry/history?*`, (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('serverId')).toBe(serverId)
    if (query.get('date') === '2026-10-24') {
      return route.fulfill({ json: { date: query.get('date'), timeZone: query.get('timeZone'), from: from - 24 * 3600000, to: from,
        summary: { samples: 0, cpuAvg: null, cpuPeak: null, ramAvg: null, ramPeak: null, playersAvg: 0, playersPeak: 0, observedRunningMs: 0 },
        points: [], events: [], outages: [],
      } })
    }
    const summary = { samples: 43, cpuAvg: 10, cpuPeak: 18, ramAvg: 480 * 2 ** 20, ramPeak: 512 * 2 ** 20, playersAvg: 2.3, playersPeak: 5, observedRunningMs: 40_000 }
    return route.fulfill({ json: { date: query.get('date'), timeZone: query.get('timeZone'), from, to, summary,
      points: [{ ...summary, at: from + 5 * 60_000 }, { ...summary, at: from + 31 * 60_000 }],
      events: [{ at: from + 5 * 60_000, serverId, type: 'server_started' }],
      outages: [{ from: from + 8 * 60_000, to: from + 28 * 60_000 }],
    } })
  })
  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/')
  const filter = page.getByLabel('Show node')
  await expect(filter).toHaveValue('all')
  const hostCards = page.locator('.remote-dashboard-hosts')
  await expect(hostCards.getByText('23%', { exact: true })).toBeVisible()
  await expect(hostCards.getByText('88%', { exact: true })).toBeVisible()
  await expect(hostCards.getByText('Last verified reading:', { exact: false })).toBeVisible()
  await expect(hostCards.getByText('111%', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Telemetry Archive/ }).getByText('Offline', { exact: true })).toBeVisible()
  await expectNoHorizontalOverflow(page, 'all telemetry nodes EN at 1440px')
  await page.screenshot({ path: resolve(screenshotDir, 'telemetry-dashboard-en-dark.png'), fullPage: true, animations: 'disabled' })
  await filter.selectOption(alpha)
  await expect(page.locator('.overview-number').filter({ hasText: 'Players online' }).locator('strong')).toHaveText('3current count')
  await expect(hostCards.getByText('Data disk')).toBeVisible()
  await expect(hostCards.getByText('Telemetry Beta')).toHaveCount(0)
  await filter.selectOption('local')
  await expect(hostCards).toHaveCount(0)
  await page.goto('/nodes')
  await expect(page.getByText('Fixture CPU', { exact: false }).first()).toBeVisible()
  await expect(page.getByText('Package: 45 °C', { exact: true }).first()).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDir, 'telemetry-nodes-en-dark.png'), fullPage: true, animations: 'disabled' })

  await page.goto(`/servers/nodes/${alpha}/${serverId}/overview`)
  const process = page.locator('.remote-process-telemetry')
  await expect(process.getByText('512.0 MiB')).toBeVisible()
  await expect(process.getByText('TPS / MSPT')).toHaveCount(0)
  online = false
  await expect(process.getByText('No live readings. Showing the last verified sample.')).toBeVisible()
  const source = `node:${alpha}:${serverId}`
  await process.getByRole('link', { name: 'History' }).click()
  await expect(page.getByLabel('History source')).toHaveValue(source)
  await page.goto('/machine/history?' + new URLSearchParams({ source, date }))
  await expect(page.getByText('Server started', { exact: true })).toBeVisible()
  await expect(page.getByText('Connection unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('Server stopped', { exact: true })).toHaveCount(0)
  await expect(page.getByText('2.3 / 5', { exact: true })).toBeVisible()
  await expect(page.getByRole('img', { name: 'CPU history with gaps left blank' }).locator('circle')).toHaveCount(2)
  await page.screenshot({ path: resolve(screenshotDir, 'telemetry-calendar-en-dark.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: /October 24, 2026.*Saved readings/ }).click()
  await expect(page.getByText('0 / 0', { exact: true })).toBeVisible()
  await expect(page.getByText('No verified readings for this day.')).toHaveCount(0)
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/machine/history?' + new URLSearchParams({ source, date }))
    await expect(page.getByRole('heading', { name: 'Удалённая история', exact: true })).toBeVisible()
    await expect(page.getByText('Потеря связи не означает остановку Minecraft.')).toBeVisible()
    await expectNoHorizontalOverflow(page, 'telemetry history RU at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'telemetry-calendar-ru-light-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('remote Files and Plugins reuse the Editors, validate scoped bytes and require explicit installation', async ({ page }) => {
  await signIn(page)
  const [alpha, beta, serverId] = [randomUUID(), randomUUID(), randomUUID()]
  const server = { id: serverId, name: 'Files on Alpha', software: 'paper', version: '1.21.4', port: 25565, state: 'stopped', lastExitCode: null, managed: true }
  const routeA = `/servers/nodes/${alpha}/${serverId}`
  const routeB = `/servers/nodes/${beta}/${serverId}`
  const apiA = `/api/v1/admin/nodes/${alpha}/servers/${serverId}`
  const apiB = `/api/v1/admin/nodes/${beta}/servers/${serverId}`
  let channel = true
  let online = true
  const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
  const now = new Date().toISOString()
  const notesPath = 'notes.txt'
  let notes = 'Initial text'
  let concurrentChange = true
  let reviews = 0
  let installs = 0
  let deletions = 0
  let downloaded = 0, admissions = 0, quota = false
  const stages = new Map<string, { purpose: string; path: string; size: number; sha256: string; bytes: Buffer }>()
  const received = new Map<string, Buffer>()
  let installed = false
  let allowJar = false
  const basicSettings = { onlineMode: true, motd: 'Remote fixture', gameMode: 'survival', difficulty: 'easy', maxPlayers: 20,
    viewDistance: 2, simulationDistance: 10, spawnProtection: 16, pvp: true, whiteList: false, allowNether: true }
  const makeFile = (name: string, value: string | Buffer) => ({
    name, path: name, kind: 'file', sizeBytes: Buffer.byteLength(value), modifiedAt: now, contentState: typeof value === 'string' ? 'editable' : 'binary',
    reason: null, canRead: typeof value === 'string', canDownload: true, canEdit: typeof value === 'string', canRename: true, canTrash: true,
  })
  const inventory = (which: 'alpha' | 'beta') => ({
    serverId, path: '', breadcrumbs: [], truncated: false, trashCount: 0, canCreate: true, canUpload: true, mutationReason: null,
    entries: which === 'beta' ? [makeFile('other-node.txt', 'A different node')] : [
      makeFile(notesPath, notes), ...Array.from(received, ([name, bytes]) => makeFile(name, bytes)),
    ],
  })
  const textReply = () => ({ path: notesPath, sizeBytes: Buffer.byteLength(notes), modifiedAt: now, sha256: hash(notes), text: notes, contentState: 'editable', reason: null })
  await page.addInitScript(() => {
    const target = window as Window & { fixtureSavedFile?: { name: string; size: number } }
    Object.defineProperty(target, 'showSaveFilePicker', { configurable: true, value: async ({ suggestedName }: { suggestedName: string }) => ({
      createWritable: async () => {
        let size = 0
        return new WritableStream<Uint8Array>({
          write(bytes) { size += bytes.length },
          close() { target.fixtureSavedFile = { name: suggestedName, size } },
        })
      },
    }) })
  })
  await page.route('**/api/v1/admin/nodes/runtime', (route) => route.fulfill({ json: { nodes: [
    { id: alpha, name: 'Files Alpha', online, filesOnline: channel, servers: [server] },
    { id: beta, name: 'Files Beta', online: true, filesOnline: true, servers: [{ ...server, name: 'Files on Beta' }] },
  ] } }))
  await page.route((url) => url.pathname.startsWith(apiA + '/') || url.pathname.startsWith(apiB + '/'), (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const onBeta = url.pathname.startsWith(apiB + '/')
    const suffix = url.pathname.slice((onBeta ? apiB : apiA).length)
    const respond = (body: unknown, status = 200) => route.fulfill({ json: body, status })
    if (onBeta) {
      expect(suffix).toBe('/files')
      expect(req.method()).toBe('GET')
      return respond(inventory('beta'))
    }
    if (suffix === '/files' && req.method() === 'GET') return respond(inventory('alpha'))
    if (suffix === '/files/read') return respond(textReply())
    if (suffix === '/files' && req.method() === 'PUT') {
      const body = req.postDataJSON()
      expect(body.expectedSha256).toBe(hash(notes))
      if (concurrentChange) {
        concurrentChange = false
        notes = 'Changed from another session'
        return respond({ error: { code: 'FILE_CONFLICT', message: 'File changed after opening.' } }, 409)
      }
      notes = body.text
      return respond(textReply())
    }
    if (suffix === '/files/copy') {
      expect(req.postDataJSON()).toEqual({ sourcePath: 'fixture.bin', destinationDirectory: 'copies' })
      received.set('copy.bin', Buffer.from(received.get('fixture.bin')!))
      return respond(inventory('alpha'))
    }
    if (suffix === '/files' && req.method() === 'DELETE') {
      expect(req.postDataJSON()).toEqual({ path: 'copy.bin', confirm: true })
      const sizeBytes = received.get('copy.bin')!.length
      received.delete('copy.bin')
      return respond({ item: { id: randomUUID(), name: 'copy.bin', originalPath: 'copy.bin', kind: 'file', sizeBytes, deletedAt: now }, inventory: inventory('alpha') })
    }
    if (suffix === '/files/download') {
      admissions++
      if (quota) return respond({error:{code:'TRANSFER_QUOTA',message:'TRANSFER_QUOTA'}},429)
      if (admissions===1) return route.fulfill({status:429,headers:{'retry-after':'1'},json:{error:{code:'SERVER_FILE_BUSY',message:'SERVER_FILE_BUSY'}}})
      const bytes = received.get(url.searchParams.get('path') ?? '')
      expect(bytes).toBeDefined()
      downloaded++
      return route.fulfill({ body: bytes, headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes!.length),
        'content-disposition': 'attachment; filename="fixture.bin"', 'x-content-sha256': hash(bytes!),
      } })
    }
    if (suffix === '/properties') {
      if (req.method() === 'PATCH') {
        const update = req.postDataJSON()
        expect(update.expectedSha256).toBe('c'.repeat(64))
        basicSettings.motd = update.motd
      }
      return respond({ properties: { settings: basicSettings, advancedProperties: {}, sha256: 'c'.repeat(64), serverVersion: '1.21.4',
        serverSoftware: 'paper', configuredPort: 25565, portStatus: 'valid', portErrorCode: null, presentKeys: ['motd'], unknownKeys: [],
        protectedProperties: [], unsupportedKeys: [], backups: [], restartRequired: false } })
    }
    if (suffix === '/mods') return respond({ mods: { serverId, supported: true, loader: 'paper', loadDirectory: 'plugins', items: [],
      truncated: false, restartRequired: installed, runtimeStatus: 'stopped' } })
    if (suffix === '/transfers') {
      const id = randomUUID()
      const fields = req.postDataJSON()
      stages.set(id, { ...fields, bytes: Buffer.alloc(0) })
      return respond({ id, offset: 0, chunkSize: 262144 })
    }
    const parts = suffix.split('/')
    const id = parts[2]!
    const staged = stages.get(id)
    expect(staged).toBeDefined()
    if (parts[3] === 'chunks') {
      const input = req.postDataJSON()
      const bytes = Buffer.from(input.data, 'base64')
      expect(input.offset).toBe(staged!.bytes.length)
      expect(input.sha256).toBe(hash(bytes))
      staged!.bytes = Buffer.concat([staged!.bytes, bytes])
      return respond({ offset: staged!.bytes.length })
    }
    if (parts[3] === 'finish') {
      expect(staged!.bytes.length).toBe(staged!.size)
      expect(hash(staged!.bytes)).toBe(staged!.sha256)
      if (staged!.purpose === 'file') {
        received.set(staged!.path, staged!.bytes)
        return respond(inventory('alpha'))
      }
      reviews++
      return respond({ token: 'b'.repeat(64), modId: 'fixture', conflict: { fileName: 'Fixture.jar', state: 'enabled' }, modIdConflicts: [] })
    }
    if (parts[3] === 'install') {
      const input = req.postDataJSON()
      expect(input).toEqual({ token: 'b'.repeat(64), decision: 'replace' })
      installs++
      if (!allowJar) return respond({ error: { code: 'JAR_NOT_TRUSTED_ON_NODE', message: 'Unapproved digest.' } }, 403)
      installed = true
      return respond({ installed: true, restartRequired: true })
    }
    if (req.method() === 'DELETE') {
      stages.delete(id); deletions++
      return respond({ cancelled: true })
    }
    throw new Error('Unexpected isolated remote fixture route ' + suffix)
  })

  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto(routeA + '/files')
  await expect(page.getByRole('heading', { name: server.name })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Download server', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: notesPath, exact: true }).click()
  const editor = page.locator('.local-file-editor')
  const source = editor.locator('.cm-content')
  await expect(source).toContainText('Initial text')
  await source.fill('My local draft')
  await editor.getByRole('button', { name: 'Save text' }).click()
  await expect(editor.getByRole('button', { name: 'Reload file' })).toBeVisible()
  await expect(source).toContainText('My local draft')
  page.once('dialog', (dialog) => void dialog.accept())
  await editor.getByRole('button', { name: 'Reload file' }).click()
  await expect(source).toContainText('Changed from another session')
  await source.fill('Remote edited text')
  await editor.getByRole('button', { name: 'Save text' }).click()
  await expect(editor.getByText('No unsaved edits', { exact: false })).toBeVisible()
  expect(notes).toBe('Remote edited text')
  await editor.getByRole('button', { name: 'Close' }).click()

  const binary = Buffer.alloc(320_000, 129)
  await page.getByTestId('server-file-upload-input').setInputFiles({ name: 'fixture.bin', mimeType: 'application/octet-stream', buffer: binary })
  await expect(page.getByText('Upload complete.', { exact: true })).toBeVisible()
  expect(hash(received.get('fixture.bin')!)).toBe(hash(binary))
  await page.getByRole('button', { name: 'Download fixture.bin', exact: true }).click()
  await expect(page.getByText('Size and SHA-256 verified.', { exact: false })).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { fixtureSavedFile?: unknown }).fixtureSavedFile)).toBeUndefined()
  await page.getByRole('button', { name: 'Save verified file', exact: true }).click()
  await expect(page.getByText('Download verified and saved.', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { fixtureSavedFile?: unknown }).fixtureSavedFile)).toEqual({ name: 'fixture.bin', size: binary.length })
  expect(downloaded).toBe(1)
  expect(admissions).toBe(2)
  quota=true
  await page.getByRole('button', {name:'Download fixture.bin',exact:true}).click()
  await expect(page.getByText('The node reached its transfer quota.',{exact:false})).toBeVisible()
  await expect(page.getByRole('button',{name:'Save verified file'})).toHaveCount(0)
  expect(admissions).toBe(3)
  quota=false
  await page.getByRole('button', { name: 'Copy file fixture.bin', exact: true }).click()
  const copy = page.getByRole('dialog', { name: 'Copy file' })
  await copy.getByLabel('Destination folder').fill('copies')
  await copy.getByRole('button', { name: 'Copy file', exact: true }).click()
  await expect(page.getByText('copy.bin', { exact: true })).toBeVisible()
  expect(hash(received.get('copy.bin')!)).toBe(hash(binary))
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: 'Remove file copy.bin', exact: true }).click()
  await expect(page.getByText('copy.bin', { exact: true })).toHaveCount(0)
  expect(hash(received.get('fixture.bin')!)).toBe(hash(binary))
  await expectNoHorizontalOverflow(page, 'remote Files at 1440px')
  await page.screenshot({ path: resolve(screenshotDir, 'remote-files-en-dark.png'), fullPage: true, animations: 'disabled' })

  await page.getByRole('link', { name: 'Properties', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Server properties', exact: true, level: 2 })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Server properties', exact: true, level: 3 })).toBeVisible()
  await expect(page.locator('#property-viewDistance')).toHaveValue('2')
  await page.locator('#property-motd').fill('Remote changed MOTD')
  await page.getByRole('button', { name: 'Save properties', exact: true }).click()
  await expect(page.getByText('Saved with a recovery copy.', { exact: true })).toBeVisible()
  expect(basicSettings.motd).toBe('Remote changed MOTD')
  expect(basicSettings.viewDistance).toBe(2)

  await page.getByRole('link', { name: 'Plugins', exact: true }).click()
  const jarPicker = page.getByLabel('Choose mod or plugin JAR')
  const jar = { name: 'fixture.jar', mimeType: 'application/java-archive', buffer: Buffer.from('fixture issued to the mock API only') }
  await jarPicker.setInputFiles(jar)
  await page.getByRole('button', { name: 'Review JARs', exact: true }).click()
  await expect(page.getByText('SHA-256 ' + hash(jar.buffer), { exact: true })).toBeVisible()
  const install = page.getByRole('button', { name: 'Upload JAR', exact: true })
  await expect(install).toBeDisabled()
  await page.getByRole('button', { name: 'Replace', exact: true }).click()
  await install.click()
  await expect(page.getByText('Approve this SHA-256 on the node before installing. Then retry installation.', { exact: true })).toBeVisible()
  allowJar = true
  await install.click()
  await expect(page.getByText('Installed', { exact: true })).toBeVisible()
  expect(reviews).toBe(1)
  expect(installs).toBe(2)
  await jarPicker.setInputFiles(jar)
  await page.getByRole('button', { name: 'Review JARs', exact: true }).click()
  await expect(page.getByText('SHA-256 ' + hash(jar.buffer), { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Skip', exact: true }).click()
  await expect.poll(() => deletions).toBe(1)
  await page.screenshot({ path: resolve(screenshotDir, 'remote-plugins-en-dark.png'), fullPage: true, animations: 'disabled' })

  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(routeB + '/files')
    await expect(page.getByRole('button', { name: 'other-node.txt', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: notesPath, exact: true })).toHaveCount(0)
    await expect(page.locator('.topbar-page')).toHaveText('Удалённый сервер')
    await expectNoHorizontalOverflow(page, 'remote Files in Russian at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'remote-files-ru-light-mobile.png'), fullPage: true, animations: 'disabled' })
    channel = false
    await page.goto(routeA + '/files')
    await expect(page.getByText('Узел в сети, но файловый канал ещё не готов. Дождитесь переподключения или обновите старый агент.', { exact: true })).toBeVisible()
    const checkConnection = page.getByRole('button', { name: 'Проверить подключение', exact: true })
    await expect(checkConnection).toBeEnabled()
    await expect(page.getByRole('button', { name: notesPath, exact: true })).toHaveCount(0)
    await expect(page.getByTestId('server-file-upload-input')).toHaveCount(0)
    await expectNoHorizontalOverflow(page, 'reconnecting Files in Russian at 390px')
    online = false
    await page.goto(routeA + '/files')
    await expect(page.getByText('Файловый канал недоступен. Переподключите или обновите агент.', { exact: true })).toBeVisible()
    await expect(page.getByTestId('server-file-upload-input')).toHaveCount(0)
    await expectNoHorizontalOverflow(page, 'offline Files in Russian at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'remote-files-offline-ru-light-mobile.png'), fullPage: true, animations: 'disabled' })
    const inventoryCheck = page.waitForRequest(request => new URL(request.url()).pathname === '/api/v1/admin/nodes/runtime')
    await checkConnection.click()
    await inventoryCheck
    await expect(page.getByTestId('server-file-upload-input')).toHaveCount(0)
    online = true
    channel = true
    await expect(page.getByRole('button', { name: notesPath, exact: true })).toBeVisible()
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('remote Worlds and Backups keep node receipts, confirmations and verified downloads scoped', async ({ page }) => {
  await signIn(page)
  const [alpha, beta, serverId, trashId, backupId, backupBeta, safetyId] = Array.from({ length: 7 }, () => randomUUID()) as [string, string, string, string, string, string, string]
  const now = new Date().toISOString()
  const routeA = `/servers/nodes/${alpha}/${serverId}`
  const apiA = `/api/v1/admin/nodes/${alpha}/servers/${serverId}`, apiB = `/api/v1/admin/nodes/${beta}/servers/${serverId}`
  const server = { id: serverId, name: 'Vanilla on Alpha', software: 'vanilla', version: '1.21.4', port: 25565, state: 'stopped', lastExitCode: null, managed: true }
  let online = true, trashed = false, archived = false, completedRestore = false
  let movePosts = 0, polls = 0
  let levelName = 'world'
  const settings = { onlineMode: true, motd: 'World fixture', gameMode: 'survival', difficulty: 'easy', maxPlayers: 20,
    viewDistance: 10, simulationDistance: 10, spawnProtection: 16, pvp: true, whiteList: false, allowNether: true }
  const clock = { enabled: false, frequency: 'daily' as const, localTime: '03:00', weekday: null, timeZone: 'Europe/Paris',
    nextRunAt: null, lastRunAt: null, lastStatus: null }
  const automation: ServerAutomation = {
    ...clock, serverId, lastError: null, unacknowledgedCount: 0, jobs: [],
    restartSchedule: { ...clock, onlyWhenEmpty: true, waitPolicy: 'skip', retryIntervalMinutes: 5, waitDeadlineMinutes: 30, lastOutcome: null }, restartJobs: [],
  }
  const issued = new Map<string, string>()
  const receipts = new Map<string, { id: string; kind: string; state: 'running' | 'succeeded'; processedBytes: number; updatedAt: string; error: null; result: unknown }>()
  const archive = Buffer.from('Archive content fixture for the browser transport')
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const backup = (id: string) => ({ id, serverId, kind: 'manual', origin: 'manual', createdAt: now, archiveSizeBytes: archive.length, archiveSha256: sha256,
    manifestSha256: sha256, entryCount: 2, fileCount: 1, totalFileBytes: 32, excludedCount: 0 })
  const world = (path: string, dimension: 'overworld' | 'nether' | 'custom', state = 'available') => ({
    name: path, path, dimension, state, sizeBytes: 4_194_304, sizeComplete: true, modifiedAt: now, backupAvailable: true, reason: null,
  })
  await page.addInitScript(() => {
    const target = window as Window & { worldArchiveBytes?: number[] }
    Object.defineProperty(target, 'showSaveFilePicker', { configurable: true, value: async () => ({
      createWritable: async () => {
        const captured: number[] = []
        return new WritableStream<Uint8Array>({ write(bytes) { captured.push(...bytes) }, close() { target.worldArchiveBytes = captured } })
      },
    }) })
  })
  await page.route('**/api/v1/admin/nodes/runtime', (route) => route.fulfill({ json: { nodes: [
    { id: alpha, name: 'Worlds Alpha', online, filesOnline: online, worldsOnline: online, servers: [server] },
    { id: beta, name: 'Worlds Beta', online: true, filesOnline: true, worldsOnline: true, servers: [{ ...server, name: 'Vanilla on Beta' }] },
  ] } }))
  await page.route((url) => url.pathname.startsWith(apiA + '/') || url.pathname.startsWith(apiB + '/'), (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const other = path.startsWith(apiB + '/')
    const suffix = path.slice((other ? apiB : apiA).length)
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status })
    if (suffix === '/backups' && request.method() === 'GET') return respond({ serverId, items: other ? [backup(backupBeta)] : archived ? [backup(backupId)] : [],
      truncated: false, storageUsedBytes: 128, storageLimitBytes: null, storageAvailableBytes: 536_870_912, quotaWarning: false, runtimeStatus: 'stopped' })
    expect(other).toBe(false)
    if (suffix === '/worlds') return respond({ worlds: { serverId, status: 'available', levelName, levelNameSource: 'server.properties',
      entries: [world('world', levelName === 'world' ? 'overworld' : 'custom'), world('world/DIM-1', 'nether'), world('world-spare', levelName === 'world-spare' ? 'overworld' : 'custom', trashed ? 'missing' : 'available')], reason: null } })
    if (suffix === '/worlds/trash' && request.method() === 'GET') return respond({ items: trashed ? [{
      id: trashId, name: 'world-spare', originalPath: 'world-spare', sizeBytes: 4_194_304, deletedAt: now, safetyBackupId: safetyId,
      canRename: true, pending: false, phase: 'available',
    }] : [] })
    if (suffix === '/properties') return respond({ properties: {
      settings, advancedProperties: {}, sha256, serverVersion: '1.21.4', serverSoftware: 'vanilla',
      configuredPort: 25565, portStatus: 'valid', portErrorCode: null, presentKeys: ['level-name'], unknownKeys: [],
      protectedProperties: [], unsupportedKeys: [], backups: [], restartRequired: false,
    } })
    if (suffix === '/delegation/schedule-proposals' && request.method() === 'GET') return respond({ proposals: [] })
    if (suffix === '/automation' && request.method() === 'GET') return respond({ automation })
    if (suffix === '/backup-policy') return respond({ skipUnchanged: false, exclusions: [] })
    if (suffix === '/data-operations/ticket') {
      expect(request.method()).toBe('POST')
      expect(request.headers()['x-mms-csrf']).toBeTruthy()
      const id = randomUUID(), ticket = randomUUID() + '.1.' + 'A'.repeat(43)
      issued.set(id, ticket)
      return respond({ id, ticket })
    }
    if (suffix === '/data-operations') return respond({ operations: [...receipts.values()].reverse() })
    if (suffix.startsWith('/data-operations/')) {
      const current = receipts.get(suffix.split('/').at(-1)!)!
      if (!current) return respond({}, 404)
      if (++polls > 1) current.state = 'succeeded'
      return respond({ operation: current })
    }
    if (suffix === `/backups/${backupId}/download`) return route.fulfill({ body: archive, headers: {
      'content-type': 'application/octet-stream', 'content-length': String(archive.length), 'x-content-sha256': sha256, etag: `"${sha256}"`,
    } })
    if (suffix === `/backups/${backupId}/preview`) return respond({ preview: {
      backup: backup(backupId), integrityValid: true, serverStopped: true, canRestore: true, confirmationText: 'RESTORE Vanilla on Alpha',
      issue: null, entries: [{ path: 'world/level.dat', kind: 'file', sizeBytes: 32, sha256 }], entriesTruncated: false, excludedPaths: [], excludedPathsTruncated: false,
    } })
    const id = request.headers()['idempotency-key']!
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(request.headers()['x-mms-csrf']).toBeTruthy()
    expect(issued.get(id)).toBe(request.headers()['x-mms-data-ticket'])
    expect(receipts.has(id)).toBe(false)
    const accepted = (kind: string, result: unknown, state: 'running' | 'succeeded' = 'succeeded') => {
      const operation = { id, kind, state, processedBytes: 128, updatedAt: now, error: null, result }
      receipts.set(id, operation)
      return operation
    }
    if (suffix === '/worlds/trash') {
      movePosts++
      expect(request.postDataJSON()).toEqual({ source: 'world-spare', confirmation: 'TRASH world-spare' })
      trashed = true
      accepted('worldTrash', { id: trashId, safetyBackupId: safetyId }, 'running')
      return route.abort('failed')
    }
    if (suffix === `/worlds/trash/${trashId}/restore`) {
      expect(request.postDataJSON().confirmation).toBe('RESTORE world-spare')
      trashed = false
      return respond({ operation: accepted('worldRestore', { id: trashId, safetyBackupId: safetyId }) }, 202)
    }
    if (suffix === '/worlds/active') {
      expect(request.postDataJSON()).toEqual({ destination: 'world-spare', expectedSha256: sha256, confirmation: 'SWITCH world-spare' })
      levelName = 'world-spare'
      return respond({ operation: accepted('worldActive', { safetyBackupId: safetyId }) }, 202)
    }
    if (suffix === '/automation' && request.method() === 'PUT') {
      expect(request.postDataJSON()).toEqual({ enabled: true, frequency: 'daily', localTime: '03:00', weekday: null })
      automation.enabled = true
      return respond({ operation: accepted('automationUpdate', { automation }) }, 202)
    }
    if (suffix === '/backups') {
      archived = true
      return respond({ operation: accepted('backupCreate', { backup: backup(backupId) }) }, 202)
    }
    if (suffix === `/backups/${backupId}/restore`) {
      expect(request.postDataJSON().confirmation).toBe('RESTORE Vanilla on Alpha')
      completedRestore = true
      return respond({ operation: accepted('backupRestore', { ok: true, restoreId: randomUUID(), backupId, safetyBackupId: safetyId,
        restoredFileCount: 1, restoredDirectoryCount: 1, restoredBytes: 32, completedAt: now, rollbackCleanupPending: false }) }, 202)
    }
    throw new Error('Unknown fixture route: ' + suffix)
  })

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(routeA + '/worlds')
  await expect(page.getByRole('heading', { name: 'World folders' })).toBeVisible()
  await expect(page.locator('.local-world-row').filter({ hasText: 'world · overworld' }).getByRole('button', { name: 'Move to trash' })).toBeDisabled()
  await page.locator('.local-world-row').filter({ hasText: 'world-spare' }).getByRole('button', { name: 'Move to trash' }).click()
  const trash = page.getByRole('dialog', { name: 'Move to trash' })
  await expect(trash.getByRole('button', { name: 'Move to trash' })).toBeDisabled()
  await trash.getByLabel('Type the confirmation').fill('TRASH world-spare')
  await trash.getByRole('button', { name: 'Move to trash' }).click()
  await expect(page.getByText('World moved to trash.', { exact: false })).toBeVisible({ timeout: 10_000 })
  expect(movePosts).toBe(1)
  expect(polls).toBeGreaterThan(1)
  await expectNoHorizontalOverflow(page, 'remote worlds at 1440px')
  await page.screenshot({ path: resolve(screenshotDir, 'remote-worlds-en-dark-1440.png'), fullPage: true, animations: 'disabled' })
  await page.locator('.world-trash-row').getByRole('button', { name: 'Restore world' }).click()
  const restored = page.getByRole('dialog', { name: 'Restore world' })
  await restored.getByLabel('Type the confirmation').fill('RESTORE world-spare')
  await restored.getByRole('button', { name: 'Restore world' }).click()
  await expect(page.getByText('World restored.', { exact: false })).toBeVisible()

  await page.locator('.local-world-row').filter({ hasText: 'world-spare · custom' }).getByRole('button', { name: 'Set as active world' }).click()
  const switchWorld = page.getByRole('dialog', { name: 'Set as active world' })
  await switchWorld.getByLabel('Type the confirmation').fill('SWITCH world-spare')
  await switchWorld.getByRole('button', { name: 'Set as active world' }).click()
  await expect(page.getByText('Active world changed. Safety backup', { exact: false })).toBeVisible()
  await expect(page.locator('.local-world-row').filter({ hasText: 'world-spare · overworld' }).getByRole('button', { name: 'Move to trash' })).toBeDisabled()
  await page.getByRole('navigation', { name: 'Server sections' }).getByRole('link', { name: 'Automation', exact: true }).click()
  await page.getByLabel('Enable automatic backup', { exact: false }).check()
  await page.getByRole('button', { name: 'Save backup schedule' }).click()
  await expect(page.getByText(/Schedule saved in Europe\/Paris/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Scheduled restarts' })).toHaveCount(0)

  await page.getByRole('navigation', { name: 'Server sections' }).getByRole('link', { name: 'Backups', exact: true }).click()
  await page.getByRole('button', { name: 'Create backup', exact: true }).click()
  await expect(page.getByText(/Backup verified and saved/)).toBeVisible()
  await page.getByRole('button', { name: 'Download Vanilla on Alpha' }).click()
  await expect(page.getByText('Archive downloaded and verified.')).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { worldArchiveBytes?: number[] }).worldArchiveBytes)).toEqual([...archive])
  await page.getByRole('button', { name: 'Preview restore Vanilla on Alpha' }).click()
  const restore = page.getByRole('dialog', { name: 'Preview server restore' })
  await expect(restore.getByRole('button', { name: 'Restore Vanilla on Alpha' })).toBeDisabled()
  await restore.getByRole('textbox').fill('RESTORE Vanilla on Alpha')
  await restore.getByRole('button', { name: 'Restore Vanilla on Alpha' }).click()
  await expect(page.getByText(/Restore complete/)).toBeVisible()
  expect(completedRestore).toBe(true)
  await page.screenshot({ path: resolve(screenshotDir, 'remote-backups-en-dark-1440.png'), fullPage: true, animations: 'disabled' })

  await page.goto('/backups')
  await page.getByLabel('Backup source').selectOption(beta)
  await expect(page.getByText('Vanilla on Beta', { exact: true })).toBeVisible()
  await expect(page.getByText('Vanilla on Alpha', { exact: true })).toHaveCount(0)

  await page.screenshot({ path: resolve(screenshotDir, 'remote-backups-node-filter-en-dark-1440.png'), fullPage: true, animations: 'disabled' })
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(routeA + '/backups')
    await expect(page.getByRole('heading', { name: 'Закрытые снимки сервера' })).toBeVisible()
    await expectNoHorizontalOverflow(page, 'remote backups at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'remote-backups-ru-light-390.png'), fullPage: true, animations: 'disabled' })
    await page.goto(routeA + '/worlds')
    await expect(page.getByRole('heading', { name: 'Папки миров' })).toBeVisible()
    await expectNoHorizontalOverflow(page, 'remote worlds at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'remote-worlds-ru-light-390.png'), fullPage: true, animations: 'disabled' })
    online = false
    await expect(page.getByRole('heading', { name: 'Данные узла недоступны' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Сделать мир основным' })).toHaveCount(0)
    await expectNoHorizontalOverflow(page, 'offline remote worlds at 390px')
    await page.screenshot({ path: resolve(screenshotDir, 'remote-worlds-offline-ru-light-390.png'), fullPage: true, animations: 'disabled' })
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('Nodes setup keeps enrollment secrets in the file and only advertises compatible verified updates', async ({ page }) => {
  await signIn(page)
  const [nodeId, wrongPlatform] = [randomUUID(), randomUUID()]
  const token = 'X'.repeat(43)
  const panel = 'https://panel.example.org'
  const host = { hostname: 'isolated-agent', os: 'Linux 6.12', arch: 'x64', agentVersion: '0.1.0', agentReleaseRevision: 7 }
  const node = { id: nodeId, name: 'Isolated build', status: 'online', revoked: false, lastSeenAt: new Date().toISOString(),
    host, inventoryState: 'ready', servers: [] }
  let checks = 0, invalid = false
  await page.route('**/api/v1/admin/nodes', (route) => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({ name: 'Wizard fixture' })
      expect(route.request().headers()['x-mms-csrf']).toBeTruthy()
      return route.fulfill({ json: { nodeId, token, expiresAt: new Date(Date.now() + 60_000).toISOString() } })
    }
    return route.fulfill({ json: { nodes: [node, { ...node, id: wrongPlatform, name: 'Unsupported platform', host: { ...host, arch: 'ppc64' } }] } })
  })
  await page.route('**/api/v1/admin/nodes/agent-release', (route) => {
    expect(route.request().method()).toBe('GET')
    checks++
    return route.fulfill({ json: { panel, state: invalid ? 'invalid' : 'verified',
      release: invalid ? null : { version: '0.1.0', revision: 8, targets: ['x86_64', 'aarch64'], compatible: true } } })
  })
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/nodes')
  await expect(page.getByText('Verified update available. Confirm it on the node.')).toBeVisible()
  await expect(page.getByText('No verified package for this platform.')).toBeVisible()
  await page.getByLabel('Node name').fill('Wizard fixture')
  await page.getByRole('button', { name: 'Add node', exact: true }).click()
  await expect(page.getByText('Enrollment ticket ready')).toBeVisible()
  const guide = page.getByRole('region', { name: 'Agent setup wizard' })
  await guide.getByLabel('Use a private trusted CA').check()
  const command = guide.locator('.node-command code')
  await expect(command).toHaveText(/mms-agentctl enroll.*https:\/\/panel\.example\.org.*--ticket-file.*--ca-file/)
  await expect(page.locator('body')).not.toContainText(token)
  const downloading = page.waitForEvent('download')
  await guide.getByRole('button', { name: 'Download enrollment file' }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('mms-agent-' + nodeId + '.json')
  expect(JSON.parse(readFileSync(await download.path(), 'utf8'))).toMatchObject({ nodeId, token })
  await expectNoHorizontalOverflow(page, 'agent setup EN 1440')
  await page.getByRole('region', { name: 'Agent setup wizard' }).screenshot({ path: resolve(screenshotDir, 'agent-installer-en-desktop.png'), animations: 'disabled' })
  invalid = true
  await page.getByRole('button', { name: 'Check releases' }).click()
  await expect(page.getByText('The release manifest could not be verified.')).toBeVisible()
  await expect(page.getByText('Verified update available. Confirm it on the node.')).toHaveCount(0)
  expect(checks).toBeGreaterThanOrEqual(2)
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/nodes')
    await page.getByRole('button', { name: 'Открыть мастер подключения' }).click()
    await expect(page.getByRole('region', { name: 'Мастер подключения агента' })).toBeVisible()
    await expectNoHorizontalOverflow(page, 'agent setup RU 390')
    await page.screenshot({ path: resolve(screenshotDir, 'agent-installer-ru-mobile.png'), fullPage: true, animations: 'disabled' })
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('history V2 keeps gaps visible, changes granularity and requires a distinct cleanup confirmation', async ({ page }) => {
  await signIn(page)
  const [nodeId, serverId] = [randomUUID(), randomUUID()]
  const source = `node:${nodeId}:${serverId}`
  const endpoint = '/api/v1/admin/history/v2'
  const counts = { minute: 801, hour: 21, day: 11 }
  const settings = { minuteDays: 30, hourDays: 365, dayDays: null, quotaMiB: 2048 }
  const summary = { samples: 27, coveredMinutes: 21, cpuAvg: 12.5, cpuPeak: 96, ramAvg: null, ramPeak: null,
    playersAvg: 4, playersPeak: 6, observedRunningMs: 1_260_000, starts: 3, stops: 2, crashes: 1, diskPeakBytes: null,
    rxBytes: null, txBytes: null }
  let ranges = 0, deletes = 0, lastSpan = 0
  const token = 'a'.repeat(64)
  await page.route('**/api/v1/admin/history/v2/**', route => {
    const req = route.request(), url = new URL(req.url()), suffix = url.pathname.slice(endpoint.length)
    const respond = (json: unknown) => route.fulfill({ json })
    if (suffix === '/range') {
      expect(url.searchParams.get('node')).toBe(nodeId)
      expect(url.searchParams.get('scope')).toBe(serverId)
      const zone = url.searchParams.get('timeZone')
      expect(zone).toBeTruthy()
      const from = Date.parse(url.searchParams.get('from')! + 'T00:00:00Z')
      const to = Date.parse(url.searchParams.get('to')! + 'T00:00:00Z') + 86_400_000
      lastSpan = (to - from) / 86_400_000
      ranges++
      return respond({ from, to, timeZone: zone, detail: lastSpan > 35 ? 'day' : 'hour',
        points: [{ ...summary, at: from, end: from + 3600000, cpuAvg: 3 }, { ...summary, at: to - 3600000, end: to }],
        summary, partialBoundaries: true, outages: [{ from: from + 3600000, to: from + 7200000, reason: 'transport' }] })
    }
    if (suffix === '/storage') return respond({ settings, rows: deletes ? { minute:0,hour:0,day:0 } : counts,
      historyBytes: 12058624, databaseBytes: 22058624, quotaReached: true })
    expect(req.headers()['x-mms-csrf']).toBeTruthy()
    if (suffix === '/cleanup/preview') return respond({ before: req.postDataJSON().before, rows: counts, legacyRows: 2, outageRows: 1, token })
    if (suffix === '/cleanup') {
      expect(req.postDataJSON()).toEqual({ before: '2026-12-01', token, confirm: true })
      deletes++
      return respond({ ok: true })
    }
    throw new Error('Unexpected V2 fixture request: ' + suffix)
  })
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/machine/history?view=range&source=' + encodeURIComponent(source))
  await expect(page.getByRole('heading', { name: 'Historical statistics' })).toBeVisible()
  await expect(page.getByText('12.5% / 96%', { exact: true })).toBeVisible()
  await expect(page.getByText('— / —', { exact: true }).first()).toBeVisible()
  await page.getByRole('combobox', { name: 'Period', exact: true }).selectOption('year')
  await expect(page.getByText('Day', { exact: true })).toBeVisible()
  expect(lastSpan).toBe(365)
  expect(ranges).toBeGreaterThan(1)
  await expectNoHorizontalOverflow(page, 'history V2 desktop')
  await page.screenshot({ path: resolve(screenshotDir, 'history-v2-en-desktop.png'), fullPage:true, animations:'disabled' })

  await page.goto('/settings?section=history-storage')
  await expect(page.getByRole('heading', { name: 'History storage' })).toBeVisible()
  await expect(page.getByText('History quota reached.', { exact:false })).toBeVisible()
  await page.getByLabel('Delete before (UTC)').fill('2026-12-01')
  await page.getByRole('button', { name:'Preview cleanup' }).click()
  const clear = page.getByRole('button', { name:'Clear selected history' })
  await expect(clear).toBeDisabled()
  await page.getByLabel('Type CLEAR HISTORY to confirm').fill('CLEAR HISTORY')
  await clear.click()
  await expect(page.getByText('Selected history was cleared.')).toBeVisible()
  expect(deletes).toBe(1)
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/settings?section=history-storage')
    await expect(page.getByRole('heading', { name: 'Хранение истории' })).toBeVisible()
    await expectNoHorizontalOverflow(page, 'history storage RU 390')
    await page.screenshot({ path: resolve(screenshotDir, 'history-v2-storage-ru-mobile.png'), fullPage:true, animations:'disabled' })
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('unified Local and Agent workspaces share a responsive shell without advertising unsupported capabilities', async ({ page }) => {
  await signIn(page)
  const { serverId: localId } = await mockLocalServer(page)
  const [nodeId, serverId] = [randomUUID(), randomUUID()]
  const remoteBase = '/servers/nodes/' + nodeId + '/' + serverId
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Parity node', online: true, filesOnline: true, worldsOnline: true,
    servers: [{ id: serverId, name: 'Parity agent server', software: 'paper', version: '1.21.4', port: 25566,
      state: 'running', lastExitCode: null, managed: true }],
  }] } }))
  let restartRequests = 0
  await page.route(`**/api/v1/admin/nodes/${nodeId}/commands`, route => {
    restartRequests++
    return route.fulfill({ status: 400, json: { error: { code: 'TEST_UNEXPECTED_SUBMISSION' } } })
  })
  const common = ['Overview', 'Console', 'Files', 'Properties', 'Worlds', 'Backups']
  const shell = page.getByTestId('server-workspace')
  const tabs = page.getByTestId('server-workspace-tabs')
  await setBackupVisualPreferences(page, 'en', 'dark')
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/servers/' + localId + '/overview')
  await expect(shell).toHaveAttribute('data-provider', 'local')
  for (const name of common) await expect(tabs.getByRole('link', { name, exact: true }).locator('svg')).toHaveCount(1)
  await expect(tabs.getByRole('link', { name: 'Logs', exact: true })).toBeVisible()
  await page.goto(remoteBase + '/overview')
  await expect(shell).toHaveAttribute('data-provider', 'agent')
  for (const name of common) await expect(tabs.getByRole('link', { name, exact: true }).locator('svg')).toHaveCount(1)
  await expect(shell.getByRole('heading', { name: 'Parity agent server', exact: true })).toBeVisible()
  await expect(shell.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  const restarted = page.waitForEvent('dialog', { timeout: 5000 }).then(async dialog => {
    expect(dialog.type()).toBe('confirm')
    expect(dialog.message()).toMatch(/restart/i)
    await dialog.dismiss()
  })
  await shell.getByRole('button', { name: 'Restart', exact: true }).click()
  await restarted
  expect(restartRequests).toBe(0)
  await expect(shell.getByText('Parity node', { exact: true }).first()).toBeVisible()
  await expect(tabs.getByRole('link', { name: 'Logs', exact: true })).toHaveCount(0)
  // Access grants belong to the panel, so the administrator can manage them even
  // on an old agent. Node-side Danger Zone must still require the new capability.
  await expect(tabs.getByRole('link', { name: 'Access', exact: true })).toBeVisible()
  await expect(tabs.getByRole('link', { name: 'Danger zone', exact: true })).toHaveCount(0)
  await expect(tabs.getByRole('link', { name: 'Overview', exact: true })).toHaveAttribute('aria-current', 'page')
  await expectNoHorizontalOverflow(page, 'shared Agent shell at 1440px')
  try {
    await setBackupVisualPreferences(page, 'ru', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(remoteBase + '/overview')
    await expect(tabs.getByRole('link', { name: 'Обзор', exact: true })).toHaveAttribute('aria-current', 'page')
    await expectNoHorizontalOverflow(page, 'shared Agent shell at 390px')
  } finally { await setBackupVisualPreferences(page, 'en', 'dark') }
})

test('unified Agent workspace offers no mutation on offline or unmanaged routes', async ({ page }) => {
  await signIn(page)
  const [nodeId, serverId] = [randomUUID(), randomUUID()]
  const remoteBase = '/servers/nodes/' + nodeId + '/' + serverId
  let online = false, managed = true, serviceRequests = 0
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Unavailable parity node', online, filesOnline: online, worldsOnline: online,
    servers: [{ id: serverId, name: 'Unconfirmed runtime', software: 'vanilla', version: '1.21.4', port: 25565,
      state: 'running', lastExitCode: 0, managed }],
  }] } }))
  await page.route(`**/api/v1/admin/nodes/${nodeId}/servers/${serverId}/**`, route => {
    serviceRequests++
    return route.fulfill({ status: 403, json: { error: { code: 'TEST_UNEXPECTED_REQUEST' } } })
  })
  const shell = page.getByTestId('server-workspace')
  const tabs = page.getByTestId('server-workspace-tabs')
  await page.goto(remoteBase + '/overview')
  await expect(shell.getByRole('heading', { name: 'Unconfirmed runtime', exact: true })).toBeVisible()
  await expect(shell.getByText('Node is offline or unavailable. The live server state is unknown.', { exact: true })).toBeVisible()
  await expect(shell.getByRole('button', { name: 'Stop', exact: true })).toBeDisabled()
  await expect(shell.getByText('Running', { exact: true })).toHaveCount(0)
  await page.goto(remoteBase + '/files')
  await expect(shell).toHaveAttribute('data-provider', 'agent')
  await expect(shell.getByRole('button', { name: 'Stop', exact: true })).toBeDisabled()
  expect(serviceRequests).toBe(0)
  online = true; managed = false
  await page.goto(remoteBase + '/worlds')
  await expect(shell.getByRole('heading', { name: 'Unconfirmed runtime', exact: true })).toBeVisible()
  await expect(tabs.getByRole('link', { name: 'Worlds', exact: true })).toHaveCount(0)
  await expect(shell.getByRole('button', { name: /^(Start|Stop|Restart)$/, disabled: false })).toHaveCount(0)
  expect(serviceRequests).toBe(0)
  await page.route(`**/api/v1/admin/nodes/${nodeId}/servers/${serverId}/console?after=*`, route =>
    route.fulfill({ json: { online: true, lines: [{ seq: 1, text: 'Read-only retained console output' }] } }))
  await page.goto(remoteBase + '/console')
  await expect(shell.getByRole('log')).toContainText('Read-only retained console output')
  await expect(shell.getByRole('textbox', { name: /Minecraft command/ })).toBeDisabled()
})

test('unified Agent overview distinguishes measured zero, missing fields and stale process observations', async ({ page }) => {
  await signIn(page)
  const [nodeId, serverId] = [randomUUID(), randomUUID()]
  const serverName = 'Parity telemetry server'
  const observedAt = Date.now()
  let stale = false
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Parity telemetry node', online: true,
    servers: [{ id: serverId, name: serverName, software: 'vanilla', version: '1.21.4', port: 25565,
      state: 'running', lastExitCode: null, managed: true }],
  }] } }))
  await page.route(/\/api\/v1\/admin\/nodes\/telemetry(\?|$)/, route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Parity telemetry node', online: !stale, lastSampleAt: stale ? observedAt - 3_600_000 : observedAt,
    sample: {
      at: stale ? observedAt - 3_600_000 : observedAt, intervalMs: 1000,
      host: { cpuPercent: null, cpuModel: null, coreCount: null, memoryUsedBytes: null, memoryTotalBytes: null,
        swapUsedBytes: null, swapTotalBytes: null, rxBytesPerSecond: null, txBytesPerSecond: null, uptimeSeconds: null,
        loadAverage: null, temperatures: [], disks: [] },
      servers: [{ id: serverId, name: serverName, state: 'running', cpuPercent: null, memoryRssBytes: 512 * 2 ** 20,
        playersOnline: 0, uptimeSeconds: 83, lastExitCode: null, tps: null, mspt: null }],
    },
  }] } }))
  await page.goto('/servers/nodes/' + nodeId + '/' + serverId + '/overview')
  const shell = page.getByTestId('server-workspace')
  const strip = shell.locator('.local-runtime-metrics')
  const observations = page.getByTestId('process-observations')
  await expect(observations).toHaveAttribute('data-freshness', 'live')
  await expect(strip.locator(':scope > div').filter({ hasText: 'Players online' }).locator('strong')).toHaveText('0')
  await expect(strip.locator(':scope > div').filter({ hasText: 'Process CPU' }).locator('strong')).toHaveText('—')
  await expect(shell.getByRole('link', { name: 'Explore period', exact: true })).toHaveAttribute(
    'href', '/machine/history?' + new URLSearchParams({ source: 'node:' + nodeId + ':' + serverId }) + '&view=range',
  )
  stale = true
  await page.reload()
  await expect(observations).toHaveAttribute('data-freshness', 'stale')
  await expect(shell.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  await expect(strip.locator(':scope > div').filter({ hasText: 'Players online' }).locator('strong')).toHaveText('0')
})

test('Agent Players distinguishes unknown lists and confirms a typed action only with game evidence', async ({ page }) => {
  await signIn(page)
  const [nodeId, serverId] = [randomUUID(), randomUUID()]
  const generation = 'running:' + randomUUID()
  const routeBase = '/servers/nodes/' + nodeId + '/' + serverId
  const apiBase = '/api/v1/admin/nodes/' + nodeId
  let online = true, posts = 0, commandId = ''
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Players node', online, workspaceSupported: true, workspaceOnline: online, filesOnline: true, worldsOnline: true,
    servers: [{ id: serverId, name: 'Players parity server', software: 'vanilla', version: '1.21.4', port: 25565,
      state: 'running', lastExitCode: null, managed: true, generation }],
  }] } }))
  const api = apiBase + '/servers/' + serverId + '/workspace'
  await page.route('**' + api + '/players', route => route.fulfill({ json: { players: {
    serverId, state: 'authoritative', source: 'owned-console-list', names: ['FixturePlayer'], sampledAt: new Date().toISOString(), reason: null,
  } } }))
  await page.route('**' + api + '/lists', route => route.fulfill({ json: { onlineMode: false, ops: ['ExistingOp'], bans: [], whitelist: null } }))
  await page.route('**' + apiBase + '/commands', route => {
    posts++
    expect(route.request().postDataJSON()).toEqual({ type: 'player', serverId, generation, action: 'op', username: 'FixturePlayer', confirmed: true })
    commandId = route.request().headers()['idempotency-key'] ?? ''
    expect(commandId).toMatch(/^[a-f0-9-]{36}$/)
    return route.fulfill({ status: 202, json: { id: commandId, status: 'queued', error: null, serverId } })
  })
  await page.route('**' + apiBase + '/commands/*', route => {
    expect(new URL(route.request().url()).pathname).toBe(apiBase + '/commands/' + commandId)
    return route.fulfill({ json: { id: commandId, status: 'unverified', error: 'GAME_RESULT_UNVERIFIED', serverId } })
  })
  await page.goto(routeBase + '/players')
  await expect(page.getByRole('heading', { name: 'Online identities', exact: true })).toBeVisible()
  await expect(page.getByText('FixturePlayer', { exact: true })).toBeVisible()
  await expect(page.getByText('ExistingOp', { exact: true })).toBeVisible()
  await expect(page.getByText('Banned players', { exact: true }).locator('..')).toContainText('No entries')
  await expect(page.getByText('Whitelisted players', { exact: true }).locator('..')).toContainText('Unavailable')
  await page.getByLabel('Player action').selectOption('op')
  await page.getByLabel('Minecraft username').fill('FixturePlayer')
  page.once('dialog', dialog => void dialog.dismiss())
  await page.getByRole('button', { name: 'Send player command' }).click()
  expect(posts).toBe(0)
  page.once('dialog', dialog => void dialog.accept())
  await page.getByRole('button', { name: 'Send player command' }).click()
  await expect(page.getByText(/command was sent, but the server response was not recognized/)).toBeVisible()
  expect(posts).toBe(1)
  await expect(page.getByText('The Minecraft process confirmed the player action.')).toHaveCount(0)
  online = false
  await page.goto(routeBase + '/players')
  await expect(page.getByRole('button', { name: 'Send player command' })).toHaveCount(0)
  await expect(page.getByText('FixturePlayer', { exact: true })).toHaveCount(0)
  expect(posts).toBe(1)
})

test('a server absent from the authenticated inventory shows not found after loading', async ({ page }) => {
  await signIn(page)
  let requests = 0
  await page.route('**/api/v1/servers', route => {
    requests++
    return route.fulfill({ json: { servers: [] } })
  })
  await page.goto('/servers/00000000-0000-4000-8000-000000000001/overview')
  await expect(page.getByRole('heading', { name: 'Server not found' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Return to servers' })).toBeVisible()
  expect(requests).toBeGreaterThan(0)
  await expect(page.getByRole('heading', { name: 'Loading local server' })).toHaveCount(0)
})

test('Agent Console binds a single Minecraft line to the live generation and Logs keeps session history', async ({ page }) => {
  await signIn(page)
  const [nodeId, serverId, live, old] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const generation = 'running:' + live
  const routeBase = '/servers/nodes/' + nodeId + '/' + serverId
  const apiBase = '/api/v1/admin/nodes/' + nodeId
  const workspaceApi = apiBase + '/servers/' + serverId + '/workspace'
  const now = new Date().toISOString()
  let posts = 0, sought = false
  const inputLine = 'tellraw @a {"text":"Привет Minecraft!","bold":true}'
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: nodeId, name: 'Console node', online: true, workspaceOnline: true, workspaceSupported: true,
    servers: [{ id: serverId, name: 'Console parity server', software: 'vanilla', version: '1.21.4', port: 25565,
      state: 'running', lastExitCode: 0, managed: true, generation }],
  }] } }))
  await page.route('**' + workspaceApi + '/sessions', route => route.fulfill({ json: { sessions: [
    { id: live, startedAt: now, endedAt: null, outcome: 'running', entryCount: 1, oldestEntryId: 3, latestEntryId: 3, live: true },
    { id: old, startedAt: '2026-12-01T10:00:00Z', endedAt: '2026-12-01T11:00:00Z', outcome: 'stopped', entryCount: 2, oldestEntryId: 1, latestEntryId: 2, live: false },
  ] } }))
  const entry = (id: number, message: string, severity: 'warn' | 'info' = 'info') => ({
    id, occurredAt: now, receivedAt: now, eventClock: id === 2 ? '10:59:58' : null,
    source: 'stdout', severity, message,
  })
  await page.route('**' + workspaceApi + '/logs?*', route => {
    const query = new URL(route.request().url()).searchParams
    const id = query.get('sessionId')
    const before = query.get('before'), search = query.get('search')
    expect(Number(query.get('limit'))).toBeLessThanOrEqual(24)
    if (search === 'Archived warning') sought = true
    if (id === live) return route.fulfill({ json: {
      sessionId: live, entries: Number(query.get('after')) > 0 ? [] : [entry(3, 'Current session online')], nextAfter: null, olderThan: null,
    } })
    expect(id).toBe(old)
    return route.fulfill({ json: { sessionId: old, nextAfter: null, olderThan: before || search ? null : 2,
      entries: before ? [entry(1, 'Archived startup')] : [entry(2, 'Archived warning', 'warn')],
    } })
  })
  await page.route('**' + apiBase + '/commands', route => {
    posts++
    expect(route.request().postDataJSON()).toEqual({ type: 'minecraft', serverId, generation, command: inputLine })
    const id = route.request().headers()['idempotency-key']
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    return route.fulfill({ status: 202, json: { id, status: 'succeeded', error: null, serverId } })
  })
  await page.goto(routeBase + '/console')
  const console = page.getByRole('log', { name: 'Minecraft process output' })
  await expect(console).toContainText('Current session online')
  const input = page.getByRole('textbox', { name: 'Minecraft server command' })
  await expect(input).toBeEnabled()
  await input.fill(inputLine)
  await input.press('Enter')
  await expect(page.getByText('Delivered to Minecraft stdin. Check the game output for the result.', { exact: true })).toBeVisible()
  expect(posts).toBe(1)
  await input.press('ArrowUp')
  await expect(input).toHaveValue(inputLine)
  await page.getByRole('textbox', { name: 'Search console' }).fill('absent')
  await expect(console.getByText('Current session online')).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Search console' }).fill('')
  await page.getByRole('button', { name: 'Clear view' }).click()
  await expect(console.getByText('Current session online')).toHaveCount(0)

  await page.getByRole('link', { name: 'Logs', exact: true }).click()
  const logs = page.getByRole('log', { name: 'Node process logs' })
  await expect(logs).toContainText('Current session online')
  await page.getByLabel('Choose process session').selectOption(old)
  await expect(logs).toContainText('Archived warning')
  await expect(logs.locator('time[title="Event clock: 10:59:58"]')).toHaveCount(1)
  await page.getByRole('button', { name: 'Load earlier lines' }).click()
  await expect(logs).toContainText('Archived startup')
  await page.getByRole('textbox', { name: 'Search node process logs' }).fill('Archived warning')
  await expect.poll(() => sought).toBe(true)
  await expect(logs).not.toContainText('Archived startup')
  await expect(page.getByRole('link', { name: 'Download session log (JSONL)' })).toHaveAttribute('href', workspaceApi + '/download?sessionId=' + old)
  expect(posts).toBe(1)
})

test.describe('Onboarding', () => {
  // The legacy login helper caches the browser profile after re-login. Share its authentication
  // cookies, but each independent test starts as a fresh browser for tour progress. Reloads and
  // account switches *within* a test still exercise the application's real persistence.
  test.use({ storageState: async ({browser: _browser}, use) => {
    void _browser
    if (!existsSync(browserSessionPath)) return use(undefined)
    const snapshot: Awaited<ReturnType<BrowserContext['storageState']>> = JSON.parse(readFileSync(browserSessionPath,'utf8'))
    await use({...snapshot, origins: snapshot.origins.map(origin => ({
      ...origin, localStorage:origin.localStorage.filter(item => !item.name.startsWith('mmsmanager:guided-tours:')),
    }))})
  } })

test('guided tours: first visit, keyboard, routes, resume, replay and explicit reset', async ({page})=>{
  await signIn(page)
  const prompt = page.locator('[data-guide-invite="welcome"]')
  const guide = page.locator('[data-guide-dialog="welcome"]')
  await prompt.getByRole('button',{name:'Start tour',exact:true}).click()
  await expect(guide.getByRole('heading',{name:'Your dashboard'})).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect.poll(()=>guide.evaluate(el=>el.contains(document.activeElement))).toBe(true)
  await guide.getByRole('button',{name:'Next',exact:true}).click()
  await expect(guide.getByRole('heading',{name:'Find your way'})).toBeVisible()
  await page.reload()
  await expect(guide).toHaveCount(0)
  await prompt.getByRole('button',{name:'Resume tour'}).click()
  await expect(guide.getByRole('heading',{name:'Find your way'})).toBeVisible()
  await guide.getByRole('button',{name:'Back',exact:true}).click()
  await expect(guide.getByRole('heading',{name:'Your dashboard'})).toBeVisible()
  const writes:string[]=[]
  page.on('request',req=>{if(req.url().includes('/api/')&&!['HEAD','GET','OPTIONS'].includes(req.method()))writes.push(req.method()+' '+new URL(req.url()).pathname)})
  for(const path of ['/','/servers','/nodes','/backups','/settings']){
    await guide.getByRole('button',{name:'Next',exact:true}).click()
    await expect.poll(()=>new URL(page.url()).pathname).toBe(path)
    await expect(guide.locator('#guided-description')).not.toHaveText(/^\s*$/)
    await expect(page.locator('.guided-ring')).toBeVisible()
  }
  await guide.getByRole('button',{name:'Finish',exact:true}).click()
  expect(writes).toEqual([])
  await page.getByRole('button',{name:'Guided tours',exact:true}).click()
  const row=page.locator('.guided-settings-row').filter({has:page.locator('[data-guide-replay="welcome"]')})
  await expect(row).toContainText('Completed')
  await row.getByRole('button').click()
  await expect(guide).toBeVisible();await page.keyboard.press('Escape')
  await expect(guide).toHaveCount(0)
  await signOut(page);await signIn(page)
  await expect(prompt).toHaveCount(0)
  await page.goto('/settings');await page.getByRole('button',{name:'Guided tours',exact:true}).click()
  await expect(row).toContainText('Skipped')
  await page.getByRole('button',{name:'Reset tour progress'}).click()
  await page.getByRole('button',{name:'Cancel',exact:true}).click();await expect(row).toContainText('Skipped')
  await page.getByRole('button',{name:'Reset tour progress'}).click()
  await page.getByRole('button',{name:'Reset progress',exact:true}).click()
  await expect(row).toContainText('Not started')
})

test('guided tours: wizard, nodes, users and snapshots are observational',async({page})=>{
  await signIn(page)
  await page.locator('[data-guide-invite="welcome"]').getByRole('button',{name:'Skip tour'}).click()
  const writes:string[]=[]
  page.on('request',req=>{if(req.url().includes('/api/')&&!['HEAD','GET','OPTIONS'].includes(req.method()))writes.push(req.method()+' '+new URL(req.url()).pathname)})
  await page.locator('.top-create').click()
  const originalName = await page.locator('input[placeholder="e.g. Alder community"]').inputValue()
  await page.locator('[data-guide-invite="wizard"]').getByRole('button',{name:'Start tour'}).click()
  const guide=page.locator('[data-guide-dialog]')
  for(const title of ['A dedicated server folder','Software and version','Java and memory','Review before installation']){
    await expect(guide.getByRole('heading',{name:title})).toBeVisible()
    await guide.getByRole('button',{name:title==='Review before installation'?'Finish':'Next',exact:true}).click()
  }
  await expect(page.locator('input[placeholder="e.g. Alder community"]')).toBeFocused()
  await expect(page.locator('input[placeholder="e.g. Alder community"]')).toHaveValue(originalName)
  await page.getByRole('button',{name:'Close server setup'}).click()
  for(const [path,id,title] of [['/nodes','nodes','Pair a game host'],['/users','users','Workspace accounts'],['/backups','worlds','Worlds and snapshots']]){
    await page.goto(path!)
    await page.locator('[data-guide-invite="'+id+'"]').getByRole('button',{name:'Start tour'}).click()
    await expect(guide.getByRole('heading',{name:title!})).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(guide).toHaveCount(0)
  }
  expect(writes).toEqual([])
})

test('guided tours: small light Russian workspace and disappearing targets',async({page})=>{
  await signIn(page)
  try {
    await setBackupVisualPreferences(page,'ru','light')
    await page.setViewportSize({width:390,height:844});await page.goto('/')
    await page.locator('[data-guide-invite="welcome"]').getByRole('button',{name:'Начать обучение'}).click()
    const guide=page.locator('[data-guide-dialog="welcome"]')
    await expect(guide.getByRole('heading',{name:'Ваш обзор'})).toBeVisible()
    await guide.getByRole('button',{name:'Далее',exact:true}).click()
    await expect(guide.getByRole('heading',{name:'Навигация по панели'})).toBeVisible()
    const rect=await guide.boundingBox()
    expect(rect).not.toBeNull();expect(rect!.x).toBeGreaterThanOrEqual(0);expect(rect!.x+rect!.width).toBeLessThanOrEqual(390)
    await expectNoHorizontalOverflow(page,'mobile guided tour')
    // Models disappearance of an anchor without swapping the application route.
    await page.locator('[data-guide-target="mobile-menu"]').evaluate(el=>el.setAttribute('aria-hidden','true'))
    await expect(guide.getByRole('heading',{name:'Этот шаг сейчас недоступен.'})).toBeVisible()
    await expect(page.locator('.guided-ring')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(guide).toHaveCount(0)
  }finally{await setBackupVisualPreferences(page,'en','dark')}
})

test('guided tours: real Member grants, account isolation and live workspace revocation',async({page,browser})=>{
  const data = process.env['MMSMANAGER_DATA_DIR']!
  if (requireFixtureRoot() !== data) throw Error('Isolated database required')
  const id=randomUUID(), now=new Date().toISOString(),username='guide-'+id.slice(0,8),password='Disposable Guide 48603! '+id.slice(0,6)
  const directory=mkdtempSync(join(data,'guide-server-'))
  const db=new DatabaseSync(join(data,'mmsmanager.sqlite')); db.exec('PRAGMA foreign_keys=ON')
  // Do not inherit the suite's cached administrator storageState through Playwright defaults.
  const memberContext=await browser.newContext({baseURL:test.info().project.use.baseURL,storageState:{cookies:[],origins:[]}})
  const member=await memberContext.newPage();let userId=''
  try {
    await signIn(page)
    await page.locator('[data-guide-invite="welcome"]').getByRole('button',{name:'Skip tour'}).click()
    db.prepare(`INSERT INTO local_servers (id,name,directory,source,software,version,min_memory_mb,max_memory_mb,eula,managed,world_folders,created_at,updated_at)
      VALUES (?,?,?,'created','vanilla','1.21.4',512,1024,'accepted',1,'[]',?,?)`).run(id,'Guide QA',directory,now,now)
    db.prepare('INSERT INTO local_server_runtime (server_id,status,updated_at,restart_required) VALUES (?, ?, ?, 0)').run(id,'stopped',now)
    const cookie=(await page.context().cookies()).find(c=>c.name==='mmsmanager_csrf')
    const headers={origin:new URL(page.url()).origin,'x-mms-csrf':decodeURIComponent(cookie!.value)}
    const created=await page.request.post('/api/v1/admin/users',{headers,data:{username,displayName:'Guide Member',password,role:'member'}})
    expect(created.status()).toBe(201);userId=(await created.json()).user.id
    const endpoint='/api/v1/admin/servers/'+id+'/access'
    const users=await (await page.request.get(endpoint)).json() as {users:{userId:string;permissions:Record<string,boolean>}[]}
    const permissions=users.users.find(u=>u.userId===userId)!.permissions
    const grant=async(allowed:boolean)=>expect((await page.request.put(endpoint,{headers,data:{userId,permissions:{...permissions,viewServer:allowed}}})).ok()).toBe(true)
    await grant(true)
    await member.goto('/login')
    await expect(member.locator('[data-guide-invite]')).toHaveCount(0)
    await member.getByLabel('Username').fill(username);await member.locator('input[name=password]').fill(password)
    await member.getByRole('button',{name:'Sign in'}).click()
    await expect(member.locator('#required-password-title')).toBeVisible()
    await expect(member.locator('[data-guide-invite]')).toHaveCount(0)
    await member.locator('input[name=currentPassword]').fill(password)
    const nextPassword=password+' B'
    await member.locator('input[name=newPassword]').fill(nextPassword);await member.locator('input[name=confirmPassword]').fill(nextPassword)
    await member.getByRole('button',{name:'Change password'}).click()
    await member.locator('[data-guide-invite="welcome"]').getByRole('button',{name:'Skip tour'}).click()
    await member.goto('/settings');await member.getByRole('button',{name:'Guided tours',exact:true}).click()
    await expect(member.locator('[data-guide-replay="nodes"],[data-guide-replay="wizard"],[data-guide-replay="users"]')).toHaveCount(0)
    await member.locator('[data-guide-replay="workspace"]').click()
    await expect(member.getByText('Select a server you can access to start its tour.')).toBeVisible()
    await member.locator('a[href="/servers/'+id+'/overview"]').first().click()
    const guide=member.locator('[data-guide-dialog="workspace"]')
    await expect(guide.getByRole('heading',{name:'Server identity and status'})).toBeVisible()
    await grant(false)
    await expect(guide.getByRole('heading',{name:'This step is unavailable here.'})).toBeVisible({timeout:9500})
    await expect(member.locator('.guided-ring')).toHaveCount(0)
    await expect(guide.getByText('Process controls')).toHaveCount(0)
    await member.keyboard.press('Escape')
    await expect(member.locator('[data-guide-dialog]')).toHaveCount(0)
  }finally{
    await memberContext.close()
    db.prepare('DELETE FROM local_servers WHERE id=?').run(id)
    if(userId)db.prepare('DELETE FROM users WHERE id=?').run(userId)
    db.close();rmSync(directory,{recursive:true,force:true})
  }
})

})

test('administrator node file inventory distinguishes metadata navigation, dedicated settings and older agents', async ({page})=>{
  await signIn(page)
  const node=randomUUID(),id=randomUUID(),site='/servers/nodes/'+node+'/'+id,api='/api/v1/admin/nodes/'+node+'/servers/'+id
  const server={id,name:'Vanilla inventory',software:'vanilla',version:'1.21.4',port:25565,state:'stopped',lastExitCode:null,managed:true}
  await page.route('**/api/v1/admin/nodes/runtime',route=>route.fulfill({json:{nodes:[{id:node,name:'QA',online:true,filesOnline:true,worldsOnline:true,servers:[server]}]}}))
  const row=(name:string,kind:'file'|'folder',nodeView?:string)=>({name,path:name,kind,nodeView,sizeBytes:kind==='file'?42:null,modifiedAt:null,
    contentState:nodeView?'protected':'read-only',reason:nodeView?'Metadata only; file operations are not available here.':null,canRead:false,canDownload:false,canEdit:false,canRename:false,canTrash:false})
  let legacy=false
  await page.route('**'+api+'/files?**',route=>{
    expect(route.request().headers().accept).toBe('application/json; profile=mms-node-file-inventory-v2')
    const path=new URL(route.request().url()).searchParams.get('path')??''
    const entries=legacy?[row('logs','folder')]:path==='versions'?[{...row('server-1.21.4.jar','file','locked'),path:'versions/server-1.21.4.jar'}]:
      [row('logs','folder'),row('server.jar','file','locked'),row('server.properties','file','properties'),row('versions','folder','browse'),row('world','folder','worlds')]
    return route.fulfill({json:{serverId:id,path,breadcrumbs:path?[{name:path,path}]:[],entries,inventoryVersion:legacy?undefined:2,
      truncated:false,trashCount:0,canCreate:!path,canUpload:!path,mutationReason:null}})
  })
  await setBackupVisualPreferences(page,'en','dark')
  await page.goto(site+'/files')
  await expect(page.getByText('server.jar',{exact:true})).toBeVisible()
  await expect(page.getByRole('link',{name:'server.properties',exact:true})).toHaveAttribute('href',site+'/properties')
  await expect(page.getByRole('button',{name:'Download server.jar',exact:true})).toHaveCount(0)
  await page.getByRole('button',{name:'versions',exact:true}).click()
  await expect(page.getByText('server-1.21.4.jar',{exact:true})).toBeVisible()
  await expect(page.getByRole('button',{name:'New folder',exact:true})).toBeDisabled()
  await page.getByRole('button',{name:'Parent folder',exact:true}).click()
  await expect(page.getByText('server.jar',{exact:true})).toBeVisible()
  legacy=true
  await page.getByRole('button',{name:'Refresh',exact:true}).click()
  await expect(page.getByText('This node provides a limited file listing.',{exact:false})).toBeVisible()
  await expect(page.getByText('server.jar',{exact:true})).toHaveCount(0)
})

for(const language of ['en','ru'] as const) test('wizard keeps creation draft and checks the port on the selected node: '+language,async({page})=>{
  const ru=language==='ru', width=ru?390:1280
  await page.setViewportSize({width,height:ru?844:900})
  await signIn(page)
  try {
    await setBackupVisualPreferences(page,language,'dark')
    const alpha=randomUUID(),beta=randomUUID(),old=randomUUID(),serverId=randomUUID()
    const requests:string[]=[]
    await page.route('**/api/v1/deployment',r=>r.fulfill({json:{mode:'controller',localRuntime:false}}))
    await page.route('**/api/v1/admin/nodes/runtime',r=>r.fulfill({json:{nodes:[{id:alpha,name:'Alpha',online:true,portPreflightOnline:true,servers:[{id:serverId,name:'Alpha reserve',software:'vanilla',version:'1.21.4',port:25565,state:'stopped',managed:true,lastExitCode:null}]},{id:beta,name:'Beta',online:true,portPreflightOnline:true,servers:[]},{id:old,name:'Old',online:true,servers:[]}]}}))
    await page.route('**/api/v1/admin/server-installs/catalog?*',r=>r.fulfill({json:{software:'vanilla',versions:['1.21.4'],loaders:[],experimentalLoaders:[],builds:[],installerVersion:null,requiredJavaMajor:21}}))
    let releaseSlow:()=>void=()=>{},seenSlow:()=>void=()=>{}
    const slowGate=new Promise<void>(resolve=>{releaseSlow=resolve}),slowSeen=new Promise<void>(resolve=>{seenSlow=resolve})
    await page.route('**/api/v1/admin/nodes/*/port-preflight',async r=>{
      const {port}=r.request().postDataJSON() as {port:number}
      const node=r.request().url().split('/').at(-2)
      requests.push(node+':'+port)
      if(port===25566){seenSlow();await slowGate}
      const reason=node===alpha&&port===25565?'registered':port===25567?'in-use':'available'
      return r.fulfill({json:{port,available:reason==='available',reason}}).catch(()=>{})
    })
    let posts=0
    await page.route('**/api/v1/admin/nodes/'+beta+'/commands',r=>{
      posts++; expect(r.request().postDataJSON()).toMatchObject({port:25565,name:'Island QA',directoryName:'island-qa'})
      return r.fulfill({status:202,json:{id:r.request().headers()['idempotency-key'],status:'queued',error:null,serverId:null}})
    })
    await page.route('**/api/v1/admin/nodes/'+beta+'/commands/*',r=>r.fulfill({json:{id:r.request().url().split('/').at(-1),status:'failed',error:ru?'PORT_CONFLICT_PARTIAL_PRESERVED':'PORT_CONFLICT',serverId:null}}))
    await page.goto('/servers')
    await page.locator('.servers-page-actions button').filter({hasText:ru?'Создать сервер':'Create server'}).click()
    const dialog=page.locator('.install-wizard'),next=dialog.getByRole('button',{name:ru?'Далее':'Continue',exact:true}),back=dialog.getByRole('button',{name:ru?'Назад':'Back',exact:true}),field=dialog.locator('#wizard-server-port'),note=dialog.locator('#wizard-port-status')
    const host=dialog.locator('.remote-install-target select')
    const textBoxes=dialog.locator('.wizard-body input[type=text],.wizard-body input:not([type])')
    await textBoxes.nth(0).fill('Island QA'); await textBoxes.nth(1).fill('island-qa')
    await host.selectOption(alpha);await next.click();await next.click()
    await expect(note).toContainText(ru?'другому серверу':'another server');await expect(next).toBeDisabled()
    await field.fill('100000');await expect(note).toContainText('65535');await expect(next).toBeDisabled()
    expect(requests.some(r=>r.endsWith(':100000'))).toBe(false)
    await field.fill('25566');await slowSeen;await field.fill('25567')
    await expect(note).toContainText(ru?'уже занят':'already in use');releaseSlow()
    await expect(next).toBeDisabled()
    await back.click();await back.click();await host.selectOption(old);await expect(host).toHaveValue(old);await next.click();await next.click()
    await expect(note).toContainText(ru?'не подтвердил поддержку':'has not confirmed port-check support')
    await expect(next).toBeDisabled()
    await back.click();await back.click();await host.selectOption(beta);await expect(host).toHaveValue(beta);await next.click();await next.click()
    await field.fill('25565');await expect(note).toContainText(ru?'сейчас свободен':'is available now')
    await next.click();await dialog.locator('input[type=checkbox]').check();await dialog.locator('.wizard-footer .button-primary, .wizard-footer button').last().click()
    await expect(note).toContainText(ru?'другому серверу':'another server')
    await expect(field).toHaveValue('25565');await expect(next).toBeDisabled();expect(posts).toBe(1)
    if(ru)await expect(dialog.getByRole('alert')).toContainText('Каталог незавершённой установки сохранён.')
    await expectNoHorizontalOverflow(page,'port conflict '+language)
    await page.screenshot({path:screenshotPath('wizard-port-conflict-'+language+'-'+width+'.png'),animations:'disabled'})
    await back.click();await back.click();await expect(host).toHaveValue(beta);await expect(textBoxes.nth(0)).toHaveValue('Island QA');await expect(textBoxes.nth(1)).toHaveValue('island-qa')
    if(ru){await expect(next).toBeDisabled();await textBoxes.nth(1).fill('island-new');await expect(next).toBeEnabled()}
  }finally{if(ru)await setBackupVisualPreferences(page,'en','dark')}
})
