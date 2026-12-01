import { redirect } from 'next/navigation'
import { getSession } from '@/lib/auth'
import { twoFactorSetupRequired } from '@/lib/two-factor'
import TwoFactorClient from './TwoFactorClient'

export const metadata = { title: 'Two-factor sign-in' }

/**
 * Sets up two-factor sign-in (required for admins: proxy.ts sends them here
 * until it is on) and, once it is on, replaces the backup codes.
 */
export default async function TwoFactorPage() {
  const session = await getSession()
  if (!session?.user) redirect('/login')
  const user = session.user
  return (
    <TwoFactorClient
      enabled={Boolean(user.twoFactorEnabled)}
      required={await twoFactorSetupRequired(user)}
      email={user.email}
    />
  )
}
