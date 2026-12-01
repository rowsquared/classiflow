import { expect, test } from '@playwright/test'
import { createHmac } from 'node:crypto'
import { expectAccessible } from './a11y'
import { failOnCspViolations, seedBeforeAll, signIn } from './helpers'

seedBeforeAll()
failOnCspViolations()

const TEMP_PASSWORD = 'Copper-signal-meadow-417'
const OWN_PASSWORD = 'violet-harbour-lantern-93'

/** The current code for the base32 key the setup page shows (RFC 6238). */
function codeFor(base32Key: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const char of base32Key.replace(/=+$/, '').toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, '0')
  }
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hmac = createHmac('sha1', key).update(counter).digest()
  const offset = hmac.readUInt8(hmac.length - 1) & 0xf
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

test('a new admin sets up two-factor sign-in, then needs a code at every sign-in', async ({ page, browser }) => {
  await signIn(page)
  const email = `e2e-new-admin-${Date.now()}@test.local`
  const created = await page.request.post('/api/users', {
    data: { email, name: 'New Admin', platformRole: 'admin', tempPassword: TEMP_PASSWORD, access: 'password' }
  })
  expect(created.status(), await created.text()).toBe(201)

  const context = await browser.newContext()
  const admin = await context.newPage()
  await admin.goto('/login')
  await admin.getByLabel(/username or email/i).fill(email)
  await admin.getByLabel(/password/i).fill(TEMP_PASSWORD)
  await admin.getByRole('button', { name: /sign in/i }).click()
  await expect(admin).toHaveURL(/\/reset-password/)
  const reset = await admin.request.post('/api/auth/reset-password', {
    data: { currentPassword: TEMP_PASSWORD, newPassword: OWN_PASSWORD }
  })
  expect(reset.status(), await reset.text()).toBe(200)

  // Nothing else opens, and the application APIs refuse, until it is set up.
  await admin.goto('/workspaces')
  await expect(admin).toHaveURL(/\/two-factor$/)
  expect((await admin.request.get('/api/workspaces')).status()).toBe(403)
  await expect(admin.getByRole('heading', { name: 'Set up two-factor sign-in' })).toBeVisible()
  await expectAccessible(admin, 'two-factor setup')

  await admin.getByLabel('Confirm your password').fill(OWN_PASSWORD)
  await admin.getByRole('button', { name: 'Continue' }).click()
  await expect(admin.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible()
  await expectAccessible(admin, 'two-factor QR code')
  const key = (await admin.getByText(/^[A-Z2-7]{16,}=*$/).textContent())!.trim()
  await admin.getByLabel('Code from the app').fill(codeFor(key))
  await admin.getByRole('button', { name: 'Turn on two-factor sign-in' }).click()

  await expect(admin.getByRole('heading', { name: 'Save your backup codes' })).toBeVisible()
  const backupCodes = await admin.getByRole('list', { name: 'Backup codes' }).getByRole('listitem').allTextContents()
  expect(backupCodes).toHaveLength(10)
  await expectAccessible(admin, 'two-factor backup codes')
  await admin.getByRole('button', { name: 'I have saved my codes' }).click()
  await expect(admin).toHaveURL(/\/(?:queue|workspaces)$/)
  await context.close()

  // A new browser: the password alone is not enough.
  const again = await browser.newContext()
  const next = await again.newPage()
  await next.goto('/login')
  await next.getByLabel(/username or email/i).fill(email)
  await next.getByLabel(/password/i).fill(OWN_PASSWORD)
  await next.getByRole('button', { name: /sign in/i }).click()
  await expect(next.getByLabel('Authentication code')).toBeVisible()
  await expectAccessible(next, 'two-factor sign-in')
  await next.getByLabel('Authentication code').fill('000000')
  await next.getByRole('button', { name: 'Verify' }).click()
  await expect(next.getByText('That code is not valid.')).toBeVisible()
  await next.getByRole('button', { name: 'Use a backup code' }).click()
  await next.getByLabel('Backup code').fill(backupCodes[0]!)
  await next.getByRole('button', { name: 'Verify' }).click()
  await expect(next).toHaveURL(/\/(?:queue|workspaces)$/)
  await again.close()
})
