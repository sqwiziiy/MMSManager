import { defineConfig } from '@playwright/test'
import { requireFixtureRoot } from './e2e/fixture-root.mjs'

const dataDirectory = requireFixtureRoot()
const chromiumPath = process.env['MMSMANAGER_E2E_CHROMIUM_PATH']
const webPort = Number(process.env['MMSMANAGER_E2E_WEB_PORT'] ?? 5184)
const apiPort = Number(process.env['MMSMANAGER_E2E_API_PORT'] ?? 4184)
const production = process.env['MMSMANAGER_E2E_PRODUCTION'] === '1'
const webOrigin = `http://127.0.0.1:${production ? apiPort : webPort}`

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: webOrigin,
    browserName: 'chromium',
    headless: true,
    launchOptions: chromiumPath ? { executablePath: chromiumPath } : {},
    trace: 'retain-on-failure',
  },
  webServer: {
    command: production ? 'pnpm --dir ../api start' : 'pnpm --dir ../.. dev',
    url: `http://127.0.0.1:${apiPort}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      MMSMANAGER_DATA_DIR: dataDirectory,
      MMSMANAGER_TIME_ZONE: 'Europe/Paris',
      MMSMANAGER_API_PORT: String(apiPort),
      MMSMANAGER_WEB_PORT: String(webPort),
      MMSMANAGER_WEB_ORIGIN: webOrigin,
      MMSMANAGER_E2E: '1',
      // This suite deliberately exercises the historical local provider; production defaults to controller.
      MMSMANAGER_PANEL_MODE: process.env['MMSMANAGER_E2E_PANEL_MODE'] ?? 'legacy-local',
      MMSMANAGER_SERVE_WEB: String(production),
    },
  },
})
