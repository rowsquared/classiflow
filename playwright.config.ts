import { defineConfig, devices } from '@playwright/test'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserDatabaseUrl } from './tests/e2e/database'
import { AUTH_SECRET } from './tests/e2e/fixtures'

// Browser journeys against a production build (`npm run build` first) and a
// disposable database. See tests/e2e/README.md.
const PORT = Number(process.env.E2E_PORT || 3200)
const baseURL = `http://localhost:${PORT}`
// The journeys' stand-in for the n8n mail workflow (tests/e2e/mail.spec.ts).
const MAIL_PORT = PORT + 1

export default defineConfig({
  testDir: 'tests/e2e',
  // Downloads in a Windows Desktop checkout can stay locked. Keep each
  // checkout's temporary artifacts separate, including concurrent worktrees.
  outputDir:
    process.platform === 'win32'
      ? join(tmpdir(), 'classiflow-e2e', createHash('sha256').update(process.cwd()).digest('hex').slice(0, 12))
      : 'test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 12_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure'
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/e2e/global-setup.ts && npx next start -p ${PORT}`,
    url: `${baseURL}/api/health`,
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      DATABASE_URL: browserDatabaseUrl(process.env.E2E_DATABASE_URL),
      BETTER_AUTH_SECRET: AUTH_SECRET,
      BETTER_AUTH_URL: baseURL,
      // The journeys sign in more often than a person would.
      SIGN_IN_RATE_LIMIT: '1000',
      SIGN_IN_ACCOUNT_RATE_LIMIT: '1000',
      TWO_FACTOR_RATE_LIMIT: '1000',
      // The AI queue journey runs a Taxomind stand-in on loopback.
      AI_SOURCE_SLUG: 'ai',
      AI_CREDENTIALS_KEYS: 'e2e:MlYB0Tmfes0OCnkWHxv/4MwbwWkWUTFZAj7YUvaDDcg=',
      AI_ALLOW_PRIVATE_ENDPOINTS: 'true',
      AI_LLM_METHODS: 'true',
      AI_JOB_POLL_INTERVAL_MS: '100',
      // Mail on, sent to the journeys' local webhook.
      N8N_EMAIL_WEBHOOK_SECRET: 'e2e-only-mail-secret',
      N8N_EMAIL_WEBHOOK_URL: `http://127.0.0.1:${MAIL_PORT}/webhook/send-email`,
      APP_BASE_URL: baseURL
    }
  }
})
