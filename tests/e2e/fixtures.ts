// Seeded by tests/e2e/seed.ts, used by the journeys. No imports: Node and
// Playwright both load this file.
export const ADMIN = { username: 'e2e-admin', password: 'e2e-password-123' }
export const WORKSPACE_ADMIN = { username: 'e2e-workspace-admin', password: 'e2e-workspace-password-482' }
export const WORKSPACE_ID = 'e2e-workspace'
// The server's BETTER_AUTH_SECRET (playwright.config.ts) and the authenticator
// secret seeded for both admins, so the journeys can compute sign-in codes.
export const AUTH_SECRET = 'e2e-only-not-a-real-secret-0123456789'
export const ADMIN_TOTP_SECRET = 'e2eTotpSecret0123456789abcdefABCD'
export const RECORDS = ['software developer', 'hospital nurse', 'primary school teacher']
