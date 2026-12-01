// Empties the e2e database and seeds the journeys' data: an admin, a labeller,
// a two-level taxonomy and three records. Run by global-setup.ts with plain
// Node (Prisma 7's generated client is ES modules, which Playwright's
// TypeScript loader cannot import).
import { connect } from '../../scripts/lib/db.ts'
import { setPassword } from '../../lib/passwords.ts'
import { symmetricEncrypt } from 'better-auth/crypto'
import { ADMIN, ADMIN_TOTP_SECRET, AUTH_SECRET, RECORDS, WORKSPACE_ID, WORKSPACE_ADMIN } from './fixtures.ts'
import { fixtureDatabaseUrl } from './database.ts'

const prisma = connect(fixtureDatabaseUrl())
try {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map(t => `"public"."${t.tablename}"`).join(', ')} CASCADE`)

  const workspace = await prisma.workspace.create({ data: { id: WORKSPACE_ID, name: 'E2E workspace' } })
  const ws = workspace.id
  const admin = await prisma.user.create({
    data: {
      username: ADMIN.username,
      email: 'e2e-admin@test.local',
      name: 'E2E Admin',
      // Platform admin too, for the accounts journey.
      role: 'admin',
      mustResetPassword: false,
      memberships: { create: { workspaceId: ws, role: 'admin' } }
    },
    include: { memberships: true }
  })
  await setPassword(prisma, admin.id, ADMIN.password)
  const workspaceAdmin = await prisma.user.create({
    data: {
      username: WORKSPACE_ADMIN.username,
      email: 'workspace-admin@test.local',
      name: 'Workspace Admin',
      mustResetPassword: false,
      memberships: { create: { workspaceId: ws, role: 'admin' } }
    }
  })
  await setPassword(prisma, workspaceAdmin.id, WORKSPACE_ADMIN.password)
  // Both admins have two-factor sign-in with a known authenticator secret
  // (helpers.ts enterTwoFactorCode), the way the setup page stores it.
  for (const id of [admin.id, workspaceAdmin.id]) {
    await prisma.twoFactor.create({
      data: {
        userId: id,
        secret: await symmetricEncrypt({ key: AUTH_SECRET, data: ADMIN_TOTP_SECRET }),
        backupCodes: await symmetricEncrypt({ key: AUTH_SECRET, data: JSON.stringify(['e2e-backup-1']) })
      }
    })
    await prisma.user.update({ where: { id }, data: { twoFactorEnabled: true } })
  }
  await prisma.user.create({
    data: {
      username: 'e2e-labeller',
      email: 'e2e-labeller@test.local',
      name: 'E2E Labeller',
      memberships: { create: { workspaceId: ws, role: 'labeller' } }
    }
  })
  const taxonomy = await prisma.taxonomy.create({
    data: { workspaceId: ws, key: 'ISCO', maxDepth: 2, levelNames: { '1': 'Group', '2': 'Item' } }
  })
  await prisma.taxonomyNode.createMany({
    data: [
      {
        workspaceId: ws,
        taxonomyId: taxonomy.id,
        code: '01',
        label: 'Professionals',
        level: 1,
        parentCode: null,
        isLeaf: false
      },
      {
        workspaceId: ws,
        taxonomyId: taxonomy.id,
        code: '011',
        label: 'Teachers',
        level: 2,
        parentCode: '01',
        isLeaf: true
      },
      {
        workspaceId: ws,
        taxonomyId: taxonomy.id,
        code: '012',
        label: 'Health professionals',
        level: 2,
        parentCode: '01',
        isLeaf: true
      },
      {
        workspaceId: ws,
        taxonomyId: taxonomy.id,
        code: '02',
        label: 'Technicians',
        level: 1,
        parentCode: null,
        isLeaf: true
      }
    ]
  })
  const imp = await prisma.sentenceImport.create({
    data: { workspaceId: ws, fileName: 'e2e.csv', totalRows: RECORDS.length }
  })
  for (const [i, text] of RECORDS.entries()) {
    const labeled = process.argv.includes('--with-activity') && i === RECORDS.length - 1
    const record = await prisma.sentence.create({
      data: {
        workspaceId: ws,
        recordKey: String(i + 1),
        importId: imp.id,
        importOrder: i,
        field1: text,
        status: labeled ? 'submitted' : 'pending',
        ...(labeled ? { lastEditedAt: new Date(), lastEditorId: admin.id } : {}),
        fieldMapping: { '1': 'job_title' },
        assignments: { create: [{ membershipId: admin.memberships[0]!.id }] }
      }
    })
    if (labeled) {
      await prisma.sentenceAnnotation.create({
        data: {
          workspaceId: ws,
          sentenceId: record.id,
          taxonomyId: taxonomy.id,
          nodeCode: '02',
          level: 1,
          source: 'user',
          createdById: admin.id
        }
      })
      await prisma.labelingActivity.create({
        data: {
          workspaceId: ws,
          sentenceId: record.id,
          taxonomyId: taxonomy.id,
          actorId: admin.id,
          operationId: 'progress-fixture'
        }
      })
    }
  }
} finally {
  await prisma.$disconnect()
}
