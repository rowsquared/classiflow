import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'csv-parse/sync'
import type { User, Workspace } from '@/lib/generated/prisma/client'
import { decryptCredential, deploymentKeyring, providerKeyAad } from '@/lib/ai-credentials'
import {
  createAIConnection,
  createSentences,
  createTaxonomy,
  createUser,
  createWorkspace,
  params,
  plainParams,
  prisma,
  request,
  resetDatabase,
  selectWorkspace,
  signInAs
} from './helpers'

import * as endpointRoute from '@/app/api/ai-endpoints/[endpointId]/route'
import * as settingsRoute from '@/app/api/workspaces/[workspaceId]/ai-settings/route'
import * as keyRoute from '@/app/api/workspaces/[workspaceId]/ai-settings/llm-key/route'
import * as jobsRoute from '@/app/api/workspaces/[workspaceId]/ai-labeling/jobs/route'
import * as queueRoute from '@/app/api/workspaces/[workspaceId]/sentences/route'
import * as detailRoute from '@/app/api/workspaces/[workspaceId]/sentences/[sentenceId]/route'
import * as exportRoute from '@/app/api/workspaces/[workspaceId]/export/route'

// Jobs stay queued: these tests look at what job creation records, not at the monitor.
vi.mock('@/lib/ai-job-monitor', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/ai-job-monitor')>()),
  scheduleAIJobs: vi.fn()
}))

// LLM suggestions (docs/taxomind-llm-methods.md, Phase 1): the workspace's
// write-only LLM provider key, the platform switch per endpoint, the deployment
// flag and the workspace's default method.
vi.hoisted(() => {
  process.env.AI_SOURCE_SLUG = 'stub-deployment'
  process.env.AI_CREDENTIALS_KEYS = 'k2026:W2yqrU25xVWcv6H1lvt11YmB5W8aFNzjyXGwGQJpp1Q='
  process.env.AI_LLM_METHODS = 'true'
})

const KEY = 'sk-ant-test-0123456789abcdef-WXYZ'

let ws: Workspace
let platform: User, admin: User, supervisor: User

beforeEach(async () => {
  process.env.AI_LLM_METHODS = 'true'
  await resetDatabase()
  ws = await createWorkspace()
  admin = await createUser('admin')
  supervisor = await createUser('supervisor')
  platform = await createUser('labeller', { platformAdmin: true })
})

const setKey = (body: unknown) => keyRoute.POST(request('/x', { method: 'POST', body }), params())
const removeKey = () => keyRoute.DELETE(request('/x', { method: 'DELETE' }), params())
const put = (body: unknown) => settingsRoute.PUT(request('/x', { method: 'PUT', body }), params())
const settings = async () => (await settingsRoute.GET(request('/x'), params())).json()
const allowLLM = (endpointId: string, llmAllowed: boolean) =>
  endpointRoute.PUT(request('/x', { method: 'PUT', body: { llmAllowed } }), plainParams({ endpointId }))

async function connectedEndpoint() {
  const connection = await createAIConnection({ credential: 'taxomind-token' })
  return connection.endpointId
}

describe('LLM provider key', () => {
  it('is for workspace admins only', async () => {
    signInAs(supervisor)
    expect((await setKey({ provider: 'anthropic', key: KEY })).status).toBe(403)
    expect((await removeKey()).status).toBe(403)
  })

  it('is write-only and encrypted with its own additional data', async () => {
    signInAs(admin)
    const res = await setKey({ provider: 'anthropic', key: KEY })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(JSON.stringify(body)).not.toContain(KEY)
    expect(body.llm.key).toMatchObject({ provider: 'anthropic', last4: 'WXYZ', version: 1 })

    const row = await prisma.aIProviderKey.findFirstOrThrow({ where: { workspaceId: ws.id } })
    expect(row.credential).not.toContain(KEY)
    expect(decryptCredential(row.credential!, providerKeyAad(ws.id, row.id), deploymentKeyring()!)).toBe(KEY)

    const audits = await prisma.auditLog.findMany({ where: { workspaceId: ws.id } })
    expect(audits.map(a => a.action)).toEqual(['ai.llm_key_set'])
    expect(JSON.stringify(audits)).not.toContain(KEY)
    expect(JSON.stringify(await settings())).not.toContain(KEY)
  })

  it('never echoes a refused body', async () => {
    signInAs(admin)
    for (const body of [
      { provider: 'other', key: KEY },
      { provider: 'anthropic', key: `${KEY} with spaces` }
    ]) {
      const res = await setKey(body)
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain(KEY)
    }
    expect(await prisma.aIProviderKey.count()).toBe(0)
  })

  it('is versioned: a new key retires the previous one and erases its unused ciphertext', async () => {
    signInAs(admin)
    await setKey({ provider: 'anthropic', key: KEY })
    await setKey({ provider: 'anthropic', key: `${KEY}-2nd1` })
    const rows = await prisma.aIProviderKey.findMany({ where: { workspaceId: ws.id }, orderBy: { version: 'asc' } })
    expect(rows.map(r => [r.version, r.retiredAt !== null, r.credential !== null])).toEqual([
      [1, true, false],
      [2, false, true]
    ])
    expect((await settings()).llm.key).toMatchObject({ version: 2, last4: '2nd1' })
  })

  it('removing it sets the default method back to the trained model', async () => {
    signInAs(platform)
    expect((await allowLLM(await connectedEndpoint(), true)).status).toBe(200)
    signInAs(admin)
    await setKey({ provider: 'anthropic', key: KEY })
    expect((await put({ defaultMethod: 'llm' })).status).toBe(200)
    const body = await (await removeKey()).json()
    expect(body.llm).toMatchObject({ key: null, defaultMethod: 'engine', available: false, reason: 'llm_key_missing' })
  })

  it("replacing or removing a key leaves other workspaces' keys alone", async () => {
    signInAs(admin)
    await setKey({ provider: 'anthropic', key: KEY })
    const other = await createWorkspace('Other')
    selectWorkspace(ws.id)
    await prisma.aIProviderKey.create({
      data: { workspaceId: other.id, version: 1, provider: 'anthropic', credential: 'other-ciphertext', last4: '0000' }
    })
    await setKey({ provider: 'anthropic', key: `${KEY}-2nd1` })
    await removeKey()
    expect(await prisma.aIProviderKey.findFirstOrThrow({ where: { workspaceId: other.id } })).toMatchObject({
      retiredAt: null,
      credential: 'other-ciphertext'
    })
  })

  it("is invisible to another workspace's admins", async () => {
    signInAs(admin)
    await setKey({ provider: 'anthropic', key: KEY })
    const other = await createWorkspace()
    const otherAdmin = await createUser('admin')
    signInAs(otherAdmin)
    expect((await settings()).llm.key).toBeNull()
    selectWorkspace(ws.id)
    expect((await settingsRoute.GET(request('/x'), { params: Promise.resolve({ workspaceId: ws.id }) })).status).toBe(
      404
    )
    selectWorkspace(other.id)
  })
})

describe('availability and default method', () => {
  it('needs the deployment flag, a connection, the endpoint switch and a key, in that order', async () => {
    signInAs(admin)
    process.env.AI_LLM_METHODS = 'false'
    expect((await settings()).llm).toMatchObject({ offered: false, available: false, reason: 'llm_disabled' })

    process.env.AI_LLM_METHODS = 'true'
    expect((await settings()).llm).toMatchObject({ offered: true, reason: 'no_connection' })

    const endpointId = await connectedEndpoint()
    expect((await settings()).llm).toMatchObject({ reason: 'llm_not_allowed', allowedByEndpoint: false })

    signInAs(platform)
    await allowLLM(endpointId, true)
    signInAs(admin)
    expect((await settings()).llm).toMatchObject({ reason: 'llm_key_missing', allowedByEndpoint: true })

    await setKey({ provider: 'anthropic', key: KEY })
    expect((await settings()).llm).toMatchObject({ available: true, reason: null })
  })

  it('LLM can become the default only while LLM jobs can start', async () => {
    signInAs(admin)
    const refused = await put({ defaultMethod: 'llm' })
    expect(refused.status).toBe(409)
    expect((await refused.json()).code).toBe('no_connection')

    const endpointId = await connectedEndpoint()
    signInAs(platform)
    await allowLLM(endpointId, true)
    signInAs(admin)
    await setKey({ provider: 'anthropic', key: KEY })
    const res = await put({ defaultMethod: 'llm', llmBackend: 'sonnet' })
    expect(res.status).toBe(200)
    expect((await res.json()).llm).toMatchObject({ defaultMethod: 'llm', backend: 'sonnet' })
    const audits = await prisma.auditLog.findMany({ where: { action: 'ai.method_settings_changed' } })
    expect(audits).toHaveLength(1)
  })

  it('refuses a model that is not offered', async () => {
    signInAs(admin)
    expect((await put({ llmBackend: 'gpt-something' })).status).toBe(400)
    expect((await put({ llmBackend: null })).status).toBe(200)
    expect((await settings()).llm.backend).toBe('haiku')
  })
})

describe('endpoint LLM switch', () => {
  it('is changed by platform admins only, with an audit entry', async () => {
    const endpointId = await connectedEndpoint()
    signInAs(admin)
    expect((await allowLLM(endpointId, true)).status).toBe(403)
    signInAs(platform)
    const res = await allowLLM(endpointId, true)
    expect(res.status).toBe(200)
    expect((await res.json()).endpoint).toMatchObject({ id: endpointId, llmAllowed: true, allWorkspaces: true })
    expect((await allowLLM('missing', true)).status).toBe(404)
    const audits = await prisma.auditLog.findMany({ where: { action: 'ai.endpoint_llm_allowed' } })
    expect(audits.map(a => [a.workspaceId, a.entityId])).toEqual([[null, endpointId]])
  })

  it('keeps the access settings when only the switch changes', async () => {
    const endpointId = await connectedEndpoint()
    signInAs(platform)
    await endpointRoute.PUT(
      request('/x', { method: 'PUT', body: { allWorkspaces: false, workspaceIds: [ws.id] } }),
      plainParams({ endpointId })
    )
    const body = await (await allowLLM(endpointId, true)).json()
    expect(body.endpoint).toMatchObject({ allWorkspaces: false, workspaceIds: [ws.id], llmAllowed: true })
  })
})

describe('method on labeling jobs', () => {
  async function readyForLLM() {
    const endpointId = await connectedEndpoint()
    signInAs(platform)
    await allowLLM(endpointId, true)
    signInAs(admin)
    await setKey({ provider: 'anthropic', key: KEY })
    const taxonomy = await createTaxonomy()
    const sentences = await createSentences(2)
    return { taxonomy, sentenceIds: sentences.map(s => s.id) }
  }
  const start = (body: unknown) => jobsRoute.POST(request('/x', { method: 'POST', body }), params())

  it('records the workspace default, or the requested method with its model and key version', async () => {
    const { taxonomy, sentenceIds } = await readyForLLM()
    expect((await start({ taxonomyKey: taxonomy.key, sentenceIds: [sentenceIds[0]] })).status).toBe(200)
    await put({ llmBackend: 'sonnet' })
    expect((await start({ taxonomyKey: taxonomy.key, sentenceIds: [sentenceIds[1]], method: 'llm' })).status).toBe(200)

    const key = await prisma.aIProviderKey.findFirstOrThrow({ where: { workspaceId: ws.id } })
    const jobs = await prisma.aILabelingJob.findMany({ orderBy: { startedAt: 'asc' } })
    expect(jobs.map(j => [j.method, j.llmBackend, j.providerKeyId])).toEqual([
      ['engine', null, null],
      ['llm', 'sonnet', key.id]
    ])
    const audits = await prisma.auditLog.findMany({ where: { action: 'ai.labeling_started' } })
    expect(audits.map(a => (a.payload as { method: string }).method)).toEqual(['engine', 'llm'])
  })

  it('keeps the key of a queued LLM job when the key is replaced', async () => {
    const { taxonomy, sentenceIds } = await readyForLLM()
    await start({ taxonomyKey: taxonomy.key, sentenceIds, method: 'llm' })
    await setKey({ provider: 'anthropic', key: `${KEY}-2nd1` })
    const rows = await prisma.aIProviderKey.findMany({ orderBy: { version: 'asc' } })
    expect(rows.map(r => [r.version, r.retiredAt !== null, r.credential !== null])).toEqual([
      [1, true, true],
      [2, false, true]
    ])
  })

  it('refuses LLM jobs while LLM is unavailable', async () => {
    const { taxonomy, sentenceIds } = await readyForLLM()
    process.env.AI_LLM_METHODS = 'false'
    const res = await start({ taxonomyKey: taxonomy.key, sentenceIds, method: 'llm' })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('llm_disabled')
    expect(await prisma.aILabelingJob.count()).toBe(0)
  })
})

describe('method on suggestions', () => {
  async function suggested() {
    signInAs(admin)
    const taxonomy = await createTaxonomy('occ')
    const [engine, llm] = await createSentences(2)
    const suggestion = (sentenceId: string, method: 'engine' | 'llm', confidenceScore: number) => ({
      workspaceId: ws.id,
      taxonomyId: taxonomy.id,
      sentenceId,
      level: 1,
      nodeCode: '02',
      confidenceScore,
      method,
      model: method === 'llm' ? 'haiku' : null
    })
    await prisma.sentenceAISuggestion.createMany({
      data: [suggestion(engine.id, 'engine', 0.4), suggestion(llm.id, 'llm', 0.9)]
    })
    return { engine, llm }
  }

  it('shows the method in the queue and the record, and filters by it', async () => {
    const { engine, llm } = await suggested()
    const ids = async (query: string) =>
      (await (await queueRoute.GET(request(`/x?limit=100${query}`), params())).json()).sentences
        .map((s: { id: string }) => s.id)
        .sort()
    expect(await ids('&aiMethod=llm')).toEqual([llm.id])
    expect(await ids('&aiMethod=engine')).toEqual([engine.id])
    expect(await ids('&aiMethod=llm&aiConfidenceMax=0.5')).toEqual([])

    const list = await (await queueRoute.GET(request('/x?limit=100'), params())).json()
    const methods = Object.fromEntries(
      list.sentences.map((s: { id: string; annotations: Array<{ source: string; aiMethod?: string }> }) => [
        s.id,
        s.annotations.find(a => a.source === 'ai')?.aiMethod
      ])
    )
    expect(methods).toEqual({ [engine.id]: 'engine', [llm.id]: 'llm' })
    const record = await (await detailRoute.GET(request('/x'), params({ sentenceId: llm.id }))).json()
    expect(record.annotations.map((a: { aiMethod?: string }) => a.aiMethod)).toEqual(['llm'])
  })

  it('exports the method only when asked', async () => {
    const { engine, llm } = await suggested()
    const csv = async (query: string) => {
      const res = await exportRoute.GET(request(`/x?statusColumns=false${query}`), params())
      expect(res.status).toBe(200)
      const [header, ...rows] = parse(await res.text()) as string[][]
      return { header: header!, rows }
    }
    expect((await csv('')).header).not.toContain('occ_aimethod')
    const { header, rows } = await csv('&aiMethod=true')
    expect(header.slice(header.indexOf('occ_ai1'), header.indexOf('occ_ai1') + 5)).toEqual([
      'occ_ai1',
      'occ_ai1c',
      'occ_ai2',
      'occ_ai2c',
      'occ_aimethod'
    ])
    const byId = Object.fromEntries(rows.map(r => [r[0], r[header.indexOf('occ_aimethod')]]))
    expect(byId).toEqual({ [engine.recordKey]: 'engine', [llm.recordKey]: 'llm' })
  })
})
