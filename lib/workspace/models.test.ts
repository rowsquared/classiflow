import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: { $extends: () => ({}) } }))
const { WORKSPACE_MODELS } = await import('./db')

// Carry a workspaceId but belong to the platform: read and written outside
// withWorkspace(), always with an explicit workspace filter.
const CONTROL_PLANE = ['AIEndpointGrant', 'OutgoingMail']

it('limits every workspace-owned model to the current workspace', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8')
  const owned = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)]
    .filter(([, , body]) => /^\s+workspaceId\s/m.test(body!))
    .map(([, name]) => name!)
  expect(owned.length).toBeGreaterThan(20)
  expect([...WORKSPACE_MODELS, ...CONTROL_PLANE].sort()).toEqual(owned.sort())
})
