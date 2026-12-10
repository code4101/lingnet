import { defineConfig, devices } from '@playwright/test'

const apiPort = Number(process.env.LINGNET_TEST_API_PORT ?? 8794)
const webPort = Number(process.env.LINGNET_TEST_WEB_PORT ?? 5183)

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  workers: 1,
  use: { baseURL: `http://127.0.0.1:${webPort}`, channel: 'chrome', screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 960 } } },
    { name: 'phone', use: { ...devices['Pixel 7'], channel: 'chrome' } },
  ],
  webServer: [
    { command: 'npm run server', port: apiPort, env: { LINGNET_PORT: String(apiPort), LINGNET_IN_MEMORY: '1' }, reuseExistingServer: false },
    { command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${webPort} --strictPort`,
      port: webPort, env: { LINGNET_API_PORT: String(apiPort) }, reuseExistingServer: false },
  ],
})
