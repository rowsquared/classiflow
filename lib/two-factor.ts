import { prisma } from '@/lib/prisma'

/** The page where an admin sets up their authenticator app. */
export const TWO_FACTOR_SETUP_PATH = '/two-factor'

/** Better Auth's second sign-in step (lib/auth.ts). */
export const TWO_FACTOR_VERIFY_PATHS = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code'])

type Account = { id: string; role?: string | null; twoFactorEnabled?: boolean | null }

/**
 * Admins (platform admins and admins of any workspace they are still a member
 * of) must use two-factor sign-in. Until they have set it up, proxy.ts sends
 * them to the setup page and lib/api-auth.ts refuses every application API.
 * Once it is on, Better Auth asks for a code at every sign-in (no trusted
 * devices, lib/auth.ts).
 */
export async function twoFactorSetupRequired(account: Account): Promise<boolean> {
  if (account.twoFactorEnabled) return false
  if (account.role === 'admin') return true
  const membership = await prisma.workspaceMembership.findFirst({
    where: { userId: account.id, role: 'admin', status: 'active' },
    select: { id: true }
  })
  return membership !== null
}
