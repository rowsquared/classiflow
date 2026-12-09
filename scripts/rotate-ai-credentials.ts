// Re-encrypts every stored AI credential (connection credentials and LLM
// provider keys) with the active key, the first entry of AI_CREDENTIALS_KEYS
// (lib/ai-credentials.ts).
//
// Rotating a key:
//   1. Put the new key first in AI_CREDENTIALS_KEYS, keep the old one after
//      it, and restart (new credentials now use the new key; old ones still
//      decrypt with the old key).
//   2. node scripts/rotate-ai-credentials.ts           # in the container:
//      docker compose exec app node scripts/rotate-ai-credentials.ts
//   3. When it reports nothing left under the old key, remove that key and
//      restart.
//
// DATABASE_URL must be the schema owner (as in the container), which sees the
// connections and keys of every workspace. `--check` only counts values per key.
// Credentials are never printed.
import { connect } from './lib/db.ts'
import {
  credentialAad,
  credentialKeyId,
  providerKeyAad,
  decryptCredential,
  deploymentKeyring,
  encryptCredential
} from '../lib/ai-credentials.ts'

const prisma = connect()

type Stored = { id: string; workspaceId: string; credential: string | null }

async function rotate(checkOnly: boolean) {
  const keyring = deploymentKeyring()
  if (!keyring) throw new Error('AI_CREDENTIALS_KEYS is not set')
  const where = { credential: { not: null } }
  const select = { id: true, workspaceId: true, credential: true }
  const tables: Array<{
    label: string
    rows: Stored[]
    aad: (row: Stored) => string
    // Only if nobody changed the row meanwhile.
    update: (row: Stored, stored: string, credential: string) => Promise<{ count: number }>
  }> = [
    {
      label: 'connection credential(s)',
      rows: await prisma.aIConnectionVersion.findMany({ where, select }),
      aad: row => credentialAad(row.workspaceId, row.id),
      update: (row, stored, credential) =>
        prisma.aIConnectionVersion.updateMany({ where: { id: row.id, credential: stored }, data: { credential } })
    },
    {
      label: 'LLM provider key(s)',
      rows: await prisma.aIProviderKey.findMany({ where, select }),
      aad: row => providerKeyAad(row.workspaceId, row.id),
      update: (row, stored, credential) =>
        prisma.aIProviderKey.updateMany({ where: { id: row.id, credential: stored }, data: { credential } })
    }
  ]
  for (const table of tables) {
    const byKey = new Map<string, number>()
    let rotated = 0
    for (const row of table.rows) {
      const stored = row.credential!
      const keyId = credentialKeyId(stored)
      byKey.set(keyId, (byKey.get(keyId) ?? 0) + 1)
      if (checkOnly || keyId === keyring.active.id) continue
      const aad = table.aad(row)
      const credential = encryptCredential(decryptCredential(stored, aad, keyring), aad, keyring)
      rotated += (await table.update(row, stored, credential)).count
    }
    for (const [keyId, count] of byKey) console.log(`  ${keyId}: ${count} ${table.label}`)
    if (!checkOnly) console.log(`✓ Re-encrypted ${rotated} ${table.label} with key "${keyring.active.id}"`)
  }
}

rotate(process.argv.includes('--check'))
  .catch(error => {
    console.error('✗ Rotation failed:', error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
