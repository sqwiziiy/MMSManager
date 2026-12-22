import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { NodeTaskDefinition, ServerAutomation } from '@mmsmanager/shared'

const data = process.env['MMSMANAGER_DATA_DIR']!
const storage = resolve(data, 'browser-session.json')
test.use({ storageState: async ({ browser: _browser }, use) => { void _browser; await use(existsSync(storage) ? storage : undefined) } })

async function signIn(page: Page) {
  await page.goto('/')
  const setup = page.getByRole('heading', { name: 'Create your administrator' })
  const login = page.getByRole('heading', { name: 'Sign in to MMSManager' })
  await expect(page.locator('.profile-trigger').or(setup).or(login)).toBeVisible()
  const changed = resolve(data, 'admin-password.txt')
  const password = existsSync(changed) ? readFileSync(changed, 'utf8') : process.env['MMSMANAGER_E2E_ADMIN_PASSWORD']!
  if (await setup.isVisible()) {
    await page.getByLabel('One-time setup key').fill(readFileSync(resolve(data, 'bootstrap-token'), 'utf8').trim())
    await page.getByLabel('Username').fill('stage-admin')
    await page.getByLabel('Display name').fill('Browser fixture')
    await page.locator('input[name="password"]').fill(password)
    await page.getByLabel('Confirm password').fill(password)
    await page.getByRole('button', { name: 'Create administrator' }).click()
  } else if (await login.isVisible()) {
    await page.getByLabel('Username').fill('stage-admin')
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
  }
  await expect(page.locator('.profile-trigger')).toBeVisible()
}

async function fixture(page: Page) {
  const node = randomUUID(), id = randomUUID()
  const base = `/servers/nodes/${node}/${id}`, api = `/api/v1/admin/nodes/${node}/servers/${id}`
  const state = { online: true, config: true, supported: true, localCalls: 0 }
  await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
    id: node, name: 'Fixture node', online: state.online, configOnline: state.config, configSupported: state.supported,
    filesOnline: state.online, worldsOnline: state.online,
    servers: [{ id, name: 'Configuration fixture', software: 'vanilla', version: '1.21.4', port: 25565, state: 'running', managed: true, lastExitCode: null }],
  }] } }))
  await page.route(`**/api/v1/admin/servers/${id}/**`, route => {
    state.localCalls++
    return route.fulfill({ status: 404, json: { error: { code: 'UNEXPECTED_LOCAL_FALLBACK' } } })
  })
  return { id, base, api, state }
}
function receipt(id: string, kind: string, result: unknown) {
  return { operation: { id, kind, result, state: 'succeeded', updatedAt: new Date().toISOString(), processedBytes: 0, error: null } }
}
async function tickets(page: Page, api: string) {
  await page.route(`**${api}/data-operations/ticket`, route => {
    const id = randomUUID()
    return route.fulfill({ json: { id, ticket: `${randomUUID()}.17.${'A'.repeat(43)}` } })
  })
}

test('Agent Launch Environment saves an opaque Java selection and distinguishes pending memory from the running profile', async ({ page }) => {
  await signIn(page)
  const { id, base, api, state } = await fixture(page)
  await tickets(page, api)
  const javaId = 'j1-' + 'a'.repeat(64), alternative = 'j1-' + 'b'.repeat(64)
  const jvmOptions = { collector: 'default', maxGCPauseMs: null, parallelGcThreads: null, alwaysPreTouch: false, disableExplicitGc: false }
  let settings = { serverId: id, javaPath: javaId, javaMajor: 21, requiredJavaMajor: 21, javaSelectionMode: 'manual', javaSelectionReason: 'manual-selection',
    javaCompatibilityOverrideConfirmed: false, minMemoryMb: 512, maxMemoryMb: 1024, runtimeStatus: 'running', restartRequired: false,
    compatibility: 'meets-minimum', startScript: 'synchronized', jvmOptions }
  const active = { javaMajor: 21, minMemoryMb: 512, maxMemoryMb: 1024, jvmOptions }
  const runtimes = [{ path: javaId, version: '21.0.4', major: 21, vendor: 'OpenJDK', source: 'discovered' },
    { path: alternative, version: '21.0.13', major: 21, vendor: 'Temurin', source: 'discovered' }]
  let writes = 0
  await page.route(`**${api}/runtime-settings`, async route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: { settings, runtimes, active } })
    writes++
    expect(request.method()).toBe('PUT')
    expect(request.postDataJSON()).toMatchObject({ javaPath: alternative, maxMemoryMb: 1536, confirmCompatibilityOverride: false })
    expect(request.headers()['x-mms-data-ticket']).toBeTruthy()
    settings = { ...settings, javaPath: alternative, maxMemoryMb: 1536, restartRequired: true }
    return route.fulfill({ status: 202, json: receipt(request.headers()['idempotency-key']!, 'runtimeUpdate', { settings }) })
  })
  await page.goto(base + '/runtime')
  await expect(page.getByRole('heading', { name: 'Running process profile' })).toBeVisible()
  await page.getByRole('combobox', { name: 'Selected Java executable', exact: true }).selectOption(alternative)
  await page.getByLabel('Maximum memory', { exact: true }).fill('1536')
  await page.getByRole('button', { name: 'Save runtime settings' }).click()
  await expect(page.getByText('Settings saved. Restart required before the running process uses them.')).toBeVisible()
  await expect(page.getByText(/512 \/ 1024 MiB/)).toBeVisible()
  await expect(page.locator('body')).not.toContainText(javaId)
  expect(writes).toBe(1)
  expect(state.localCalls).toBe(0)
})

test('Agent software progress permits cancellation only before publication and remains unavailable on an old agent', async ({ page }) => {
  await signIn(page)
  const { id, base, api, state } = await fixture(page)
  const key = randomUUID()
  let phase = 'downloading', cancellable = true, reads = 0, cancels = 0
  await page.route(`**${api}/software/detection`, route => {
    reads++
    return route.fulfill({ json: { javaMajor: 21, detection: { serverId: id, registeredSoftware: 'vanilla', registeredVersion: '1.21.4',
      detectedSoftware: 'vanilla', detectedVersion: '1.21.4', loaderVersion: null, launchStrategy: 'jar', jarName: 'server.jar', registrationMatches: true, rollbackAvailable: false },
      progress: { id: key, phase, percent: 42, cancellable } } })
  })
  await page.route(`**${api}/software/${key}/cancel`, route => { cancels++; return route.fulfill({ json: { cancelled: true } }) })
  await page.goto(base + '/software')
  await expect(page.locator('main progress')).toHaveAttribute('value', '42')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(cancels).toBe(1)
  phase = 'publishing'; cancellable = false
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled({ timeout: 8000 })
  const tabs = page.getByTestId('server-workspace-tabs')
  state.config = false; state.supported = false
  await page.goto(base + '/overview')
  await expect(tabs.getByRole('link', { name: 'Server software', exact: true })).toHaveCount(0)
  const previous = reads
  await page.goto(base + '/software')
  await expect(page.getByRole('heading', { name: 'Configuration fixture', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0)
  expect(reads).toBe(previous)
  expect(state.localCalls).toBe(0)
})

test('Agent Automation creates a once-only restart and retains history when a task is disabled or deleted', async ({ page }) => {
  await signIn(page)
  const { id, base, api, state } = await fixture(page)
  await tickets(page, api)
  const now = new Date().toISOString(), taskId = randomUUID()
  const automation: ServerAutomation = {
    serverId: id, enabled: false, frequency: 'daily', localTime: '03:00', weekday: null, timeZone: 'Europe/Paris',
    nextRunAt: null, lastRunAt: null, lastStatus: null, lastError: null, unacknowledgedCount: 0, jobs: [],
    restartSchedule: { enabled: false, frequency: 'daily', localTime: '03:00', weekday: null, timeZone: 'Europe/Paris', onlyWhenEmpty: true, waitPolicy: 'skip',
      retryIntervalMinutes: 5, waitDeadlineMinutes: 30, nextRunAt: null, lastRunAt: null, lastStatus: null, lastOutcome: null }, restartJobs: [],
  }
  await page.route(`**${api}/automation`, route => route.fulfill({ json: { automation } }))
  let task: (NodeTaskDefinition & { id: string; next: string | null }) | undefined
  let changes: string[] = []
  const future = new Date(Date.now() + 86400_000).toISOString().slice(0, 16)
  await page.route(new RegExp(api + '/scheduled-tasks(?:/[^/]+)?$'), route => {
    const req = route.request(), method = req.method()
    const result = () => ({ tasks: task ? [task] : [], history: [{ id: randomUUID(), task: taskId, action: 'restart', scheduled: now, finished: now, result: 'succeeded', code: null }] })
    if (method === 'GET') return route.fulfill({ json: result() })
    changes = [...changes, method]
    if (method === 'DELETE') task = undefined
    else {
      const body = req.postDataJSON() as NodeTaskDefinition
      expect(body).toMatchObject({ action: 'restart', frequency: 'once', at: future + ':00.000Z', enabled: method === 'POST' })
      task = { ...body, id: taskId, next: body.enabled ? body.at : null }
    }
    return route.fulfill({ status: 202, json: receipt(req.headers()['idempotency-key']!, method === 'POST' ? 'taskCreate' : method === 'PUT' ? 'taskEdit' : 'taskDelete', result()) })
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(base + '/automation')
  const card = page.getByRole('heading', { name: 'Node tasks' }).locator('..').locator('..').locator('..')
  await expect(card).toBeVisible()
  await card.getByRole('combobox', { name: 'Action', exact: true }).selectOption('restart')
  await card.getByRole('combobox', { name: 'Frequency', exact: true }).selectOption('once')
  await card.getByLabel('Date and time (UTC)').fill(future)
  await card.getByRole('button', { name: 'Add task' }).click()
  await card.getByRole('button', { name: 'Edit', exact: true }).click()
  await card.getByLabel('Enabled', { exact: true }).uncheck()
  await card.getByRole('button', { name: 'Save task' }).click()
  await expect(card.getByText('Disabled', { exact: true })).toBeVisible()
  page.once('dialog', dialog => void dialog.accept())
  await card.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(card.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
  await expect(card.getByRole('heading', { name: 'Task history' })).toBeVisible()
  expect(changes).toEqual(['POST', 'PUT', 'DELETE'])
  expect(state.localCalls).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
