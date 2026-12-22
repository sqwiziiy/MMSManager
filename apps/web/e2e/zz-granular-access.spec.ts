import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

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

const supported = ['server.view', 'statistics.view', 'console.send', 'console.read', 'files.view', 'files.edit', 'process.start', 'logs.view']

async function workspaceFixture(page: Page, provider: 'local' | 'agent') {
  const id = randomUUID(), node = randomUUID(), member = randomUUID()
  const common = { id, name: 'Granular access fixture', software: 'vanilla', version: '1.21.4', managed: true, port: 25565 }
  if (provider === 'local') {
    await page.route(/\/api\/v1\/servers$/, route => route.fulfill({ json: { servers: [{
      ...common, source: 'created', jarName: 'server.jar', javaMajor: 21, minMemoryMb: 512, maxMemoryMb: 2048,
      portStatus: 'valid', portErrorCode: null, eula: 'accepted', worldFolders: ['world'],
      createdAt: new Date().toISOString(), runtimeStatus: 'stopped',
    }] } }))
    await page.route('**/api/v1/servers/'+id+'/access', route => route.fulfill({ json: { administrator: true, permissions: {
      viewServer: true, startServer: true, stopServer: true, restartServer: true, viewPlayers: true, moderatePlayers: true,
      viewLogs: true, sendConsoleCommands: true, controlLifecycle: true, viewMods: true, manageMods: true, viewFiles: true,
      manageFiles: true, viewSettings: true, manageSettings: true, viewWorlds: true, viewBackups: true, createBackups: true,
    } } }))
  } else {
    await page.route('**/api/v1/admin/nodes/runtime', route => route.fulfill({ json: { nodes: [{
      id: node, name: 'Granular access node', online: true, filesOnline: true, worldsOnline: true,
      lifecycleOnline: true, workspaceOnline: true, servers: [{ ...common, state: 'stopped', lastExitCode: null }],
    }] } }))
  }
  const base = provider === 'local' ? '/servers/'+id : '/servers/nodes/'+node+'/'+id
  const path = provider === 'local' ? '/api/v1/admin/servers/'+id : '/api/v1/admin/nodes/'+node+'/servers/'+id
  return { base, api: path+'/delegation', member }
}

for (const provider of ['local', 'agent'] as const) test(`granular ${provider} profiles do not select trusted actions; custom changes persist separately`, async ({ page }) => {
  await signIn(page)
  const { base, api, member } = await workspaceFixture(page, provider)
  let revision = 0, permissions: string[] = [], trusted = false, writes = 0
  await page.route('**'+api, route => {
    if (route.request().method() === 'PUT') {
      const changed = route.request().postDataJSON()
      expect(changed.revision).toBe(revision)
      expect(changed.userId).toBe(member)
      expect(changed.confirmRisk).toBe(writes === 1)
      trusted = changed.trusted
      permissions = changed.permissions
      revision++
      writes++
    }
    return route.fulfill({ json: { revision, supported, users: [{ userId: member, username: 'test-member', displayName: 'Test Member', role: 'member', enabled: true, trusted, permissions }] } })
  })
  await page.goto(base+'/access')
  const policy = page.getByTestId('granular-access')
  await expect(policy).toBeVisible()
  await policy.getByLabel('Permission profile').selectOption('Operator')
  const raw = policy.getByRole('checkbox', { name: /Send a Minecraft command/ })
  await expect(raw).toBeDisabled()
  await expect(raw).not.toBeChecked()
  await expect(policy.getByRole('checkbox', { name: 'Read live console' })).toBeChecked()
  await policy.getByLabel('Search permissions').fill('Install new JAR')
  await expect(policy.getByRole('checkbox', { name: /Install new JAR/ })).toBeDisabled()
  await policy.getByLabel('Search permissions').clear()
  expect(writes).toBe(0)
  page.once('dialog', dialog => void dialog.accept())
  await policy.getByRole('button', { name: 'Save permissions' }).click()
  await expect(policy.getByText('Permissions saved and active immediately.')).toBeVisible()
  expect(permissions).toContain('console.read')
  expect(permissions).not.toContain('console.send')
  await policy.getByRole('checkbox', { name: /Trusted operator for this server/ }).check()
  await policy.getByLabel('Search permissions').fill('console')
  await raw.check()
  expect(writes).toBe(1)
  await expect(policy.getByLabel('Permission profile')).toHaveValue('Custom')
  page.once('dialog', async dialog => {
    expect(dialog.message()).toMatch(/trusted operator/)
    await dialog.accept()
  })
  await policy.getByRole('button', { name: 'Save permissions' }).click()
  await expect(policy.getByText('Permissions saved and active immediately.')).toBeVisible()
  expect(permissions).toContain('console.send')
  expect(trusted).toBe(true)
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
