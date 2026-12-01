import { beforeAll, describe, expect, it, vi } from 'vitest'
import { base32 } from '@better-auth/utils/base32'
import { createOTP } from '@better-auth/utils/otp'
import { setPassword } from '@/lib/passwords'
import { createUser, createWorkspace, plainParams, prisma, params, request, resetDatabase, signInAs } from './helpers'

import * as authRoute from '@/app/api/auth/[...all]/route'
import * as taxonomiesRoute from '@/app/api/workspaces/[workspaceId]/taxonomies/route'
import * as accountsRoute from '@/app/api/users/route'
import * as accountRoute from '@/app/api/users/[userId]/route'

vi.hoisted(() => {
  process.env.BETTER_AUTH_URL = 'http://localhost:3000'
  process.env.BETTER_AUTH_SECRET = 'integration-two-factor-test-only-0123456789'
  process.env.SIGN_IN_ACCOUNT_RATE_LIMIT = '100'
  process.env.SIGN_IN_RATE_LIMIT = '100'
})

const PASSWORD = 'quiet-harbour-lantern-42'

beforeAll(async () => {
  await resetDatabase()
  await createWorkspace()
})

/** A browser: keeps the cookies Better Auth sets and sends them back. */
function browser() {
  const jar = new Map<string, string>()
  return {
    jar,
    async post(path: string, body: unknown) {
      const response = await authRoute.POST(
        new Request(`http://localhost:3000/api/auth${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost:3000',
            cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
          },
          body: JSON.stringify(body)
        })
      )
      for (const line of response.headers.getSetCookie()) {
        const [pair = '', ...attributes] = line.split(';')
        const name = pair.slice(0, pair.indexOf('='))
        const value = pair.slice(pair.indexOf('=') + 1)
        const expired = !value || attributes.some(a => /max-age=0\b/i.test(a.trim()))
        if (expired) jar.delete(name)
        else jar.set(name, value)
      }
      return { status: response.status, body: await response.json().catch(() => null) }
    },
    signedIn() {
      return [...jar.keys()].some(name => name.endsWith('session_token'))
    }
  }
}

/** The current code for the base32 key an authenticator app reads from the QR code. */
const code = (secret: string) => createOTP(base32.decode(secret)).totp()

async function adminWithPassword() {
  const admin = await createUser('admin', { platformAdmin: true, twoFactorEnabled: false })
  await setPassword(prisma, admin.id, PASSWORD)
  return admin
}

/** Signs in with the password and sets up an authenticator; returns its secret. */
async function enrol(username: string) {
  const b = browser()
  expect((await b.post('/sign-in/username', { username, password: PASSWORD })).status).toBe(200)
  const enabled = await b.post('/two-factor/enable', { password: PASSWORD })
  expect(enabled.status).toBe(200)
  expect(enabled.body.backupCodes).toHaveLength(10)
  const secret = new URL(enabled.body.totpURI).searchParams.get('secret')!
  expect((await b.post('/two-factor/verify-totp', { code: await code(secret) })).status).toBe(200)
  return { secret, backupCodes: enabled.body.backupCodes as string[] }
}

describe('two-factor sign-in for admins', () => {
  it('keeps admins without it out of the application until it is set up', async () => {
    const platformAdmin = await createUser('labeller', { platformAdmin: true, twoFactorEnabled: false })
    const workspaceAdmin = await createUser('admin', { twoFactorEnabled: false })
    const labeller = await createUser('labeller', { twoFactorEnabled: false })

    for (const user of [platformAdmin, workspaceAdmin]) {
      signInAs(user)
      const res = await taxonomiesRoute.GET(request('/x'), params())
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe('TWO_FACTOR_SETUP_REQUIRED')
    }
    signInAs(platformAdmin)
    expect((await accountsRoute.GET(request('/api/users'))).status).toBe(403)

    signInAs(labeller)
    expect((await taxonomiesRoute.GET(request('/x'), params())).status).toBe(200)

    // A suspended admin membership no longer requires it.
    await prisma.workspaceMembership.updateMany({ where: { userId: workspaceAdmin.id }, data: { status: 'suspended' } })
    signInAs(workspaceAdmin)
    expect((await taxonomiesRoute.GET(request('/x'), params())).status).not.toBe(403)
  })

  it('asks for a code at every sign-in and never trusts a device', async () => {
    const admin = await adminWithPassword()
    const { secret } = await enrol(admin.username)
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })
    expect(stored.twoFactorEnabled).toBe(true)
    expect((await prisma.twoFactor.findUniqueOrThrow({ where: { userId: admin.id } })).verified).toBe(true)
    expect(await prisma.auditLog.count({ where: { action: 'user.two_factor_enabled', actorId: admin.id } })).toBe(1)

    const b = browser()
    const password = await b.post('/sign-in/username', { username: admin.username, password: PASSWORD })
    expect(password.status).toBe(200)
    expect(password.body.twoFactorRedirect).toBe(true)
    expect(b.signedIn()).toBe(false)

    const trusted = await b.post('/two-factor/verify-totp', { code: await code(secret), trustDevice: true })
    expect(trusted.status).toBe(400)
    expect(b.signedIn()).toBe(false)

    expect((await b.post('/two-factor/verify-totp', { code: '000000' })).status).toBe(401)
    expect((await b.post('/two-factor/verify-totp', { code: await code(secret) })).status).toBe(200)
    expect(b.signedIn()).toBe(true)
    expect([...b.jar.keys()].some(name => name.includes('trust_device'))).toBe(false)

    // The next sign-in asks again.
    const again = browser()
    expect(
      (await again.post('/sign-in/username', { username: admin.username, password: PASSWORD })).body
    ).toMatchObject({ twoFactorRedirect: true })
  })

  it('accepts each backup code once', async () => {
    const admin = await adminWithPassword()
    const { backupCodes } = await enrol(admin.username)
    for (const expected of [200, 401]) {
      const b = browser()
      await b.post('/sign-in/username', { username: admin.username, password: PASSWORD })
      expect((await b.post('/two-factor/verify-backup-code', { code: backupCodes[0] })).status).toBe(expected)
    }
  })

  it('cannot be switched off by the admin', async () => {
    const admin = await adminWithPassword()
    const { secret } = await enrol(admin.username)
    const b = browser()
    await b.post('/sign-in/username', { username: admin.username, password: PASSWORD })
    await b.post('/two-factor/verify-totp', { code: await code(secret) })
    expect((await b.post('/two-factor/disable', { password: PASSWORD })).status).toBe(404)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).twoFactorEnabled).toBe(true)
  })

  it('is reset by another platform admin for a lost authenticator', async () => {
    const admin = await adminWithPassword()
    await enrol(admin.username)
    const other = await createUser('admin', { platformAdmin: true })

    signInAs(admin)
    await prisma.user.update({ where: { id: admin.id }, data: { twoFactorEnabled: true } })
    const self = await accountRoute.PUT(
      request('/x', { method: 'PUT', body: { resetTwoFactor: true } }),
      plainParams({ userId: admin.id })
    )
    expect(self.status).toBe(400)

    signInAs(other)
    const reset = await accountRoute.PUT(
      request('/x', { method: 'PUT', body: { resetTwoFactor: true } }),
      plainParams({ userId: admin.id })
    )
    expect(reset.status).toBe(200)
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })
    expect(stored.twoFactorEnabled).toBe(false)
    expect(await prisma.twoFactor.count({ where: { userId: admin.id } })).toBe(0)
    expect(await prisma.session.count({ where: { userId: admin.id } })).toBe(0)
    expect(await prisma.auditLog.count({ where: { action: 'user.two_factor_reset', entityId: admin.id } })).toBe(1)

    // The password alone signs in again, straight into the setup.
    const b = browser()
    const signIn = await b.post('/sign-in/username', { username: admin.username, password: PASSWORD })
    expect(signIn.status).toBe(200)
    expect(signIn.body.twoFactorRedirect).toBeUndefined()
  })
})
