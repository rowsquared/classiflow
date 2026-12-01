// Recovery: set a new temporary password for an existing admin account.
//
//   NEW_PASSWORD='…' node scripts/reset-admin-password.ts <username-or-email> [--reset-two-factor]
//
// --reset-two-factor also removes the account's authenticator and backup codes
// (both lost); the admin sets two-factor sign-in up again after signing in.
//
// In the production container:
//   docker compose exec -e NEW_PASSWORD='…' app node scripts/reset-admin-password.ts admin
//
// The account must change the password at next sign-in, and all of its existing
// sessions end. Only admin accounts can be reset this way (other users are reset
// by an admin on the Users page). The password is never logged.
import { connect } from './lib/db.ts'
import { revokeSessions, setPassword } from '../lib/passwords.ts'
import { passwordProblem } from '../lib/password-policy.ts'

const prisma = connect()

async function resetAdminPassword() {
  const args = process.argv.slice(2)
  const resetTwoFactor = args.includes('--reset-two-factor')
  const identifier = (args.find(arg => !arg.startsWith('--')) || '').toLowerCase()
  const newPassword = process.env.NEW_PASSWORD || ''

  if (!identifier) {
    throw new Error(
      'Usage: NEW_PASSWORD=… node scripts/reset-admin-password.ts <username-or-email> [--reset-two-factor]'
    )
  }
  if (!newPassword) {
    throw new Error('Set NEW_PASSWORD in the environment')
  }

  const user = await prisma.user.findFirst({
    where: { OR: [{ username: identifier }, { email: identifier }] },
    select: { id: true, username: true, role: true }
  })
  if (!user) {
    throw new Error(`No user "${identifier}". To create the first admin, run scripts/init-admin.ts`)
  }
  const weak = passwordProblem(newPassword, { username: user.username })
  if (weak) throw new Error(`NEW_PASSWORD is not acceptable: ${weak}`)
  if (user.role !== 'admin') {
    throw new Error(`"${user.username}" is not an admin; reset it from the Users page instead`)
  }

  await prisma.$transaction(async tx => {
    await setPassword(tx, user.id, newPassword)
    await revokeSessions(tx, user.id)
    // A ban would keep the admin out even with the new password.
    await tx.user.update({
      where: { id: user.id },
      data: {
        mustResetPassword: true,
        banned: false,
        banReason: null,
        banExpires: null,
        ...(resetTwoFactor ? { twoFactorEnabled: false } : {})
      }
    })
    if (resetTwoFactor) await tx.twoFactor.deleteMany({ where: { userId: user.id } })
  })

  console.log(`✓ Password for admin "${user.username}" reset. It must be changed at next sign-in;`)
  console.log('  existing sessions for this account have been signed out.')
  if (resetTwoFactor) console.log('  Two-factor sign-in was removed; it is set up again after the next sign-in.')
}

resetAdminPassword()
  .catch(error => {
    console.error('✗', error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
