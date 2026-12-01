import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { createHash } from 'node:crypto'
import { prismaAdapter } from 'better-auth/adapters/prisma'
import { nextCookies } from 'better-auth/next-js'
import { admin, twoFactor, username } from 'better-auth/plugins'
import { headers } from 'next/headers'
import { prisma } from '@/lib/prisma'
import { USERNAME_PATTERN } from '@/lib/passwords'
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@/lib/password-policy'
import { allowRequest, clientIp } from '@/lib/rate-limit'
import { logError } from '@/lib/logger'
import { audit } from '@/lib/audit'
import { TWO_FACTOR_VERIFY_PATHS } from '@/lib/two-factor'

const signInPerIp = { windowSeconds: 60, max: Number(process.env.SIGN_IN_RATE_LIMIT) || 10 }
const signInPerAccount = { windowSeconds: 900, max: Number(process.env.SIGN_IN_ACCOUNT_RATE_LIMIT) || 10 }
const adminPlugin = admin({ defaultRole: 'user', adminRoles: ['admin'] })
const signInPaths = new Set(['/sign-in/email', '/sign-in/username'])

function signInLimited(retryAfter: number) {
  return new APIError(
    'TOO_MANY_REQUESTS',
    { message: 'Too many sign-in attempts. Please try again later.' },
    { 'Retry-After': String(retryAfter) }
  )
}

/**
 * Better Auth: database sessions (one Session row per browser), passwords on
 * the "credential" Account row. Users are created and changed by the app's own
 * admin API (app/api/users), not by Better Auth's sign-up or admin endpoints,
 * so those are switched off below. BETTER_AUTH_SECRET and BETTER_AUTH_URL come
 * from the environment (ENV_SETUP.md).
 */
export const auth = betterAuth({
  appName: 'classiflow',
  database: prismaAdapter(prisma, { provider: 'postgresql' }),
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    minPasswordLength: PASSWORD_MIN_LENGTH,
    maxPasswordLength: PASSWORD_MAX_LENGTH
  },
  user: {
    additionalFields: {
      // Set for new users and admin-set passwords; proxy.ts and
      // lib/api-auth.ts allow only the reset page until it is cleared.
      mustResetPassword: { type: 'boolean', defaultValue: true, input: false }
    }
  },
  rateLimit: {
    // Counted per client IP in the database, so every instance shares them.
    // Better Auth enables rate limiting in production only.
    storage: 'database',
    customRules: {
      // These two endpoints use the application's IP and account limits.
      '/sign-in/email': false,
      '/sign-in/username': false,
      // Reading one's own session is not limited: a counter only resets after
      // a quiet window, so steady traffic from one address (an office behind
      // one IP) would eventually be refused and the app would lose its session.
      '/get-session': false,
      // The two-factor plugin's own limit (3 per 10 s per address); each
      // challenge also allows 5 codes and an account locks after 10 failures.
      '/two-factor/*': { window: 10, max: Number(process.env.TWO_FACTOR_RATE_LIMIT) || 3 }
    }
  },
  advanced: { ipAddress: { ipAddressHeaders: ['x-classiflow-client-ip'] } },
  hooks: {
    before: createAuthMiddleware(async ctx => {
      // Admins give a code at every sign-in: no "trust this device".
      if (TWO_FACTOR_VERIFY_PATHS.has(ctx.path) && ctx.body?.trustDevice) {
        throw new APIError('BAD_REQUEST', { message: 'Trusted devices are not available' })
      }
      const field = ctx.path === '/sign-in/email' ? 'email' : ctx.path === '/sign-in/username' ? 'username' : null
      if (!field) return
      try {
        const ip = ctx.request ? clientIp(ctx.request) : 'unknown'
        if (ip !== 'unknown' && !(await allowRequest(`sign-in:ip:${ip}`, signInPerIp))) {
          throw signInLimited(signInPerIp.windowSeconds)
        }
        const value: unknown = ctx.body?.[field]
        if (typeof value !== 'string') return
        const identifier = value.trim().toLowerCase()
        const where = field === 'email' ? { email: identifier } : { username: identifier }
        const account = await prisma.user.findUnique({ where, select: { id: true } })
        const key = account?.id ?? createHash('sha256').update(`${field}:${identifier}`).digest('hex')
        if (!(await allowRequest(`sign-in:account:${key}`, signInPerAccount))) {
          throw signInLimited(signInPerAccount.windowSeconds)
        }
      } catch (error) {
        if (error instanceof APIError) throw error
        await logError('Could not check sign-in limits', error)
        throw new APIError('SERVICE_UNAVAILABLE', { message: 'Sign-in is temporarily unavailable' })
      }
    }),
    after: createAuthMiddleware(async ctx => {
      if (ctx.path !== '/two-factor/generate-backup-codes') return
      const userId = ctx.context.session?.user.id
      if (!userId || ctx.context.returned instanceof Error) return
      await audit({
        workspaceId: null,
        actorId: userId,
        action: 'user.backup_codes_regenerated',
        entityType: 'user',
        entityId: userId
      })
    })
  },
  databaseHooks: {
    session: {
      create: {
        // Raw SQL so a sign-in does not count as an edit of the account (updatedAt).
        after: async (session, ctx) => {
          const path = ctx?.path ?? ''
          // With two-factor on, the password step's session is deleted again
          // at once; the sign-in completes with the code (verify paths).
          if (signInPaths.has(path)) {
            const user = await prisma.user.findUnique({
              where: { id: session.userId },
              select: { twoFactorEnabled: true }
            })
            if (user?.twoFactorEnabled) return
          }
          if (TWO_FACTOR_VERIFY_PATHS.has(path)) {
            // The first code confirms the setup and replaces the session of a
            // signed-in admin: that is no new sign-in.
            const setup = await prisma.twoFactor.findUnique({
              where: { userId: session.userId },
              select: { verified: true }
            })
            if (setup && !setup.verified) {
              await audit({
                workspaceId: null,
                actorId: session.userId,
                action: 'user.two_factor_enabled',
                entityType: 'user',
                entityId: session.userId
              })
              return
            }
          }
          await prisma.$executeRaw`UPDATE "User" SET "lastLogin" = (now() AT TIME ZONE 'UTC') WHERE id = ${session.userId}`
          await audit({
            workspaceId: null,
            actorId: session.userId,
            action: 'user.signed_in',
            entityType: 'user',
            entityId: session.userId
          })
        }
      }
    }
  },
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 100,
      usernameValidator: name => USERNAME_PATTERN.test(name)
    }),
    // Keep the ban checks on session creation. Administration is handled by the app.
    adminPlugin,
    // Authenticator apps (TOTP) with one-time backup codes, both encrypted
    // with BETTER_AUTH_SECRET. Required for admins (lib/two-factor.ts).
    twoFactor({ issuer: 'classiflow' }),
    nextCookies()
  ],
  // Account changes go through app/api/users and app/api/auth/reset-password,
  // which apply the team rules and write the audit log.
  disabledPaths: [
    '/update-user',
    '/change-email',
    '/change-password',
    '/set-password',
    '/delete-user',
    '/request-password-reset',
    '/reset-password',
    '/is-username-available',
    // Admins cannot switch two-factor off; a platform admin resets a lost
    // authenticator (Users) and the admin sets it up again. Codes by email or
    // SMS are not configured.
    '/two-factor/disable',
    '/two-factor/get-totp-uri',
    '/two-factor/send-otp',
    '/two-factor/verify-otp',
    ...Object.values(adminPlugin.endpoints).map(endpoint => endpoint.path)
  ]
})

export type AuthSession = typeof auth.$Infer.Session

/**
 * The current request's session, read from the database (no cookie cache), or
 * null. Server components and lib/api-auth.ts use this; integration tests
 * replace it (tests/integration/setup.ts).
 */
export async function getSession(): Promise<AuthSession | null> {
  return auth.api.getSession({ headers: await headers() })
}
