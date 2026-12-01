import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { ADMIN, ADMIN_TOTP_SECRET, WORKSPACE_ID } from './fixtures'
import { fixtureDatabaseUrl } from './database'

/** Give every spec its own baseline in the single disposable browser database. */
export function seedBeforeAll({ activity = false } = {}) {
  test.beforeAll(() => {
    execFileSync(
      process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', 'tests/e2e/seed.ts', ...(activity ? ['--with-activity'] : [])],
      {
        env: { ...process.env, DATABASE_URL: fixtureDatabaseUrl() },
        stdio: 'inherit'
      }
    )
  })
}

export const api = (path: string) => `/api/workspaces/${WORKSPACE_ID}${path}`
export const pagePath = (path: string) => `/w/${WORKSPACE_ID}${path}`

/** The current authenticator code of the seeded admins (RFC 6238, 30 s, 6 digits). */
export function totpCode(now = Date.now()) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)))
  const hmac = createHmac('sha1', Buffer.from(ADMIN_TOTP_SECRET, 'utf8')).update(counter).digest()
  const offset = hmac.readUInt8(hmac.length - 1) & 0xf
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** The second sign-in step of the seeded admins, after their password. */
export async function enterTwoFactorCode(page: Page) {
  await page.getByLabel('Authentication code').fill(totpCode())
  await page.getByRole('button', { name: 'Verify' }).click()
}

export async function signIn(page: Page, password = ADMIN.password) {
  await page.goto('/login')
  await page.getByLabel(/username or email/i).fill(ADMIN.username)
  await page.getByLabel(/password/i).fill(password)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  if (password === ADMIN.password) {
    await enterTwoFactorCode(page)
    await expect(page).toHaveURL(/\/(?:queue|workspaces)$/)
    // Later journeys create more workspaces; keep shared record journeys on their fixture workspace.
    if (new URL(page.url()).pathname === '/workspaces') await page.goto(pagePath('/queue'))
  }
}

export const rows = (page: Page) => page.locator('tbody tr')

/**
 * The Content-Security-Policy is enforced (proxy.ts); any violation is logged
 * to the console and fails the journey. Call once at the top of a spec file.
 */
export function failOnCspViolations() {
  let reports: string[] = []
  test.beforeEach(({ page }) => {
    reports = []
    page.on('console', msg => {
      if (msg.text().includes('Content Security Policy')) reports.push(msg.text())
    })
  })
  test.afterEach(() => {
    expect(reports).toEqual([])
  })
}
