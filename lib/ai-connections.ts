import 'server-only'
import { randomUUID } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import { prisma } from '@/lib/prisma'
import { db, scopeWorkspaceId, withWorkspace } from '@/lib/workspace/db'
import {
  AI_LABELING_BATCH_SIZE,
  AI_LEARNING_BATCH_SIZE,
  AI_LEARNING_MIN_NEW_ANNOTATIONS,
  AI_SOURCE_SLUG,
  aiSourceSlug
} from '@/lib/constants'
import {
  CredentialError,
  credentialAad,
  decryptCredential,
  deploymentKeyring,
  encryptCredential
} from '@/lib/ai-credentials'
import { taxomindClient, type TaxomindClient } from '@/lib/ai-labeling'
import { logger } from '@/lib/logger'

/**
 * Per-workspace AI connections (docs/archive/plans-2026-10/workspace-isolation.md, "Optional
 * AI").
 *
 * - Platform admins approve endpoints (AIEndpoint, control plane), for every
 *   workspace or only for chosen ones (AIEndpointGrant).
 * - A workspace admin creates a connection version: an approved endpoint plus
 *   the workspace's own credential, encrypted (lib/ai-credentials.ts). A new
 *   version retires the previous one. Versions never change; a retired
 *   version's credential is erased once no active job uses it.
 * - New jobs need `Workspace.aiEnabled`, an active version on an unretired
 *   endpoint, and a deployment that can decrypt (AI_CREDENTIALS_KEYS) and name
 *   namespaces (AI_SOURCE_SLUG). Jobs record their version and keep using it
 *   (polling, cancelling) whatever changes later.
 *
 * The deployment variable AI_LABELING_API_URL, if set, is only registered as
 * an approved endpoint (ensureEnvEndpoint); it configures no workspace.
 */

export type AIDeployment = {
  /** AI_CREDENTIALS_KEYS is set and valid. */
  keysConfigured: boolean
  /** AI_CREDENTIALS_KEYS is set but malformed (message without key material). */
  keysError: string | null
  sourceSlugConfigured: boolean
  /** Workspaces may configure and run AI. */
  ready: boolean
}

export function aiDeployment(): AIDeployment {
  let keysConfigured = false
  let keysError: string | null = null
  try {
    keysConfigured = deploymentKeyring() !== null
  } catch (error) {
    keysError = error instanceof Error ? error.message : 'invalid'
  }
  const sourceSlugConfigured = AI_SOURCE_SLUG !== ''
  return { keysConfigured, keysError, sourceSlugConfigured, ready: keysConfigured && sourceSlugConfigured }
}

export function keyring() {
  const ring = deploymentKeyring()
  if (!ring) throw new CredentialError('AI_CREDENTIALS_KEYS is not set')
  return ring
}

// ---------------------------------------------------------------------------
// Approved endpoints (platform)
// ---------------------------------------------------------------------------

export class EndpointUrlError extends Error {
  name = 'EndpointUrlError'
}

const nonPublicIPv4 = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3]
] as const)
  nonPublicIPv4.addSubnet(address, prefix)
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')

/**
 * The canonical form of an endpoint base URL: http(s), no credentials, query
 * or fragment, no trailing slash. Taxomind may sit under a path prefix
 * (`https://host/api`).
 */
export function normalizeEndpointUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new EndpointUrlError('Not a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new EndpointUrlError('Use an http(s) URL')
  if (url.username || url.password) throw new EndpointUrlError('The URL must not contain credentials')
  if (url.search || url.hash) throw new EndpointUrlError('The URL must not contain a query or fragment')
  if (process.env.NODE_ENV === 'production' && process.env.AI_ALLOW_PRIVATE_ENDPOINTS !== 'true') {
    const hostname = url.hostname.replace(/^\[|\]$|\.$/g, '')
    const family = isIP(hostname)
    const isPrivate =
      family === 4
        ? nonPublicIPv4.check(hostname)
        : family === 6
          ? !globalIPv6.check(hostname, 'ipv6')
          : !hostname.includes('.') || hostname.endsWith('.localhost') || hostname.endsWith('.local')
    if (url.protocol !== 'https:' || isPrivate) {
      throw new EndpointUrlError(
        'Use a public HTTPS endpoint, or configure this deployment to allow private AI services'
      )
    }
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

export type EndpointSummary = {
  id: string
  name: string
  baseUrl: string
  createdAt: Date
  retiredAt: Date | null
  allWorkspaces: boolean
  /** The workspaces it is open to when not open to all. */
  workspaceIds: string[]
  /** Workspaces may run LLM jobs through it (record text goes to an LLM provider). */
  llmAllowed: boolean
}

const endpointSelect = {
  id: true,
  name: true,
  baseUrl: true,
  createdAt: true,
  retiredAt: true,
  allWorkspaces: true,
  llmAllowed: true,
  grants: { select: { workspaceId: true }, orderBy: { workspaceId: 'asc' } }
} as const

type EndpointRow = Omit<EndpointSummary, 'workspaceIds'> & { grants: { workspaceId: string }[] }

const endpointSummary = ({ grants, ...row }: EndpointRow): EndpointSummary => ({
  ...row,
  workspaceIds: grants.map(g => g.workspaceId)
})

/** Every approved endpoint with the workspaces it is open to (platform admins). */
export async function listEndpoints({ includeRetired = false } = {}): Promise<EndpointSummary[]> {
  const rows = await prisma.aIEndpoint.findMany({
    where: includeRetired ? {} : { retiredAt: null },
    select: endpointSelect,
    orderBy: [{ retiredAt: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }]
  })
  return rows.map(endpointSummary)
}

/** Unretired endpoints open to every workspace or granted to this one. */
const availableTo = (workspaceId: string) => ({
  retiredAt: null,
  OR: [{ allWorkspaces: true }, { grants: { some: { workspaceId } } }]
})

/** The endpoints one workspace may connect to. */
export async function endpointsForWorkspace(workspaceId: string) {
  return prisma.aIEndpoint.findMany({
    where: availableTo(workspaceId),
    select: { id: true, name: true, baseUrl: true },
    orderBy: { name: 'asc' }
  })
}

/**
 * Opens an endpoint to every workspace, or only to the given ones. Workspaces
 * that lose access cannot start new jobs on it (their connection reports
 * `endpoint_not_allowed`); jobs already running finish. Returns null for an
 * unknown endpoint, or the ids that are not workspaces.
 */
export async function setEndpointAccess(input: {
  endpointId: string
  allWorkspaces: boolean
  workspaceIds: string[]
  actorId: string
}): Promise<EndpointSummary | null | { unknownWorkspaces: string[] }> {
  const workspaceIds = input.allWorkspaces ? [] : [...new Set(input.workspaceIds)]
  return prisma.$transaction(async tx => {
    const endpoint = await tx.aIEndpoint.findUnique({ where: { id: input.endpointId }, select: { id: true } })
    if (!endpoint) return null
    const found = await tx.workspace.findMany({ where: { id: { in: workspaceIds } }, select: { id: true } })
    const unknown = workspaceIds.filter(id => !found.some(w => w.id === id))
    if (unknown.length > 0) return { unknownWorkspaces: unknown }
    await tx.aIEndpointGrant.deleteMany({ where: { endpointId: input.endpointId } })
    await tx.aIEndpointGrant.createMany({
      data: workspaceIds.map(workspaceId => ({ endpointId: input.endpointId, workspaceId, createdById: input.actorId }))
    })
    const row = await tx.aIEndpoint.update({
      where: { id: input.endpointId },
      data: { allWorkspaces: input.allWorkspaces },
      select: endpointSelect
    })
    return endpointSummary(row)
  })
}

/**
 * Opens an endpoint to LLM jobs, or closes it. Closing stops new LLM jobs on
 * it (`llm_not_allowed`); running jobs finish. Returns null for an unknown
 * endpoint.
 */
export async function setEndpointLLMAllowed(endpointId: string, llmAllowed: boolean): Promise<EndpointSummary | null> {
  const result = await prisma.aIEndpoint.updateMany({ where: { id: endpointId }, data: { llmAllowed } })
  if (result.count === 0) return null
  return endpointSummary(
    await prisma.aIEndpoint.findUniqueOrThrow({ where: { id: endpointId }, select: endpointSelect })
  )
}

/** Approves an endpoint, or approves a retired one again. */
export async function approveEndpoint(input: { name: string; baseUrl: string; actorId: string }) {
  const baseUrl = normalizeEndpointUrl(input.baseUrl)
  const row = await prisma.aIEndpoint.upsert({
    where: { baseUrl },
    create: { name: input.name, baseUrl, createdById: input.actorId },
    update: { name: input.name, retiredAt: null },
    select: endpointSelect
  })
  return endpointSummary(row)
}

/** Retired endpoints take no new connections or jobs; running jobs finish. */
export async function retireEndpoint(id: string) {
  const result = await prisma.aIEndpoint.updateMany({ where: { id, retiredAt: null }, data: { retiredAt: new Date() } })
  return result.count === 1
}

/**
 * Registers AI_LABELING_API_URL (the pre-workspace setting) as an approved
 * endpoint, once. It configures no workspace: each still needs its own
 * connection and credential. An endpoint a platform admin retired stays
 * retired.
 */
export async function ensureEnvEndpoint(): Promise<void> {
  const raw = process.env.AI_LABELING_API_URL
  if (!raw) return
  let baseUrl: string
  try {
    baseUrl = normalizeEndpointUrl(raw)
  } catch (error) {
    logger.error({ err: error }, 'AI_LABELING_API_URL is not usable')
    return
  }
  await prisma.aIEndpoint.upsert({
    where: { baseUrl },
    create: { name: 'Deployment default (AI_LABELING_API_URL)', baseUrl },
    update: {}
  })
}

// ---------------------------------------------------------------------------
// Workspace connections (inside withWorkspace)
// ---------------------------------------------------------------------------

const versionSelect = {
  id: true,
  version: true,
  namespace: true,
  createdAt: true,
  retiredAt: true,
  credential: true,
  endpoint: {
    select: { id: true, name: true, baseUrl: true, retiredAt: true, allWorkspaces: true, llmAllowed: true }
  }
} as const

type VersionRow = {
  id: string
  version: number
  namespace: string
  createdAt: Date
  retiredAt: Date | null
  credential: string | null
  endpoint: {
    id: string
    name: string
    baseUrl: string
    retiredAt: Date | null
    allWorkspaces: boolean
    llmAllowed: boolean
  }
}

/** What the API shows of a connection version: never the credential, only whether one is stored. */
export function connectionSummary(row: VersionRow, endpointAllowed = true) {
  return {
    id: row.id,
    version: row.version,
    namespace: row.namespace,
    createdAt: row.createdAt,
    retiredAt: row.retiredAt,
    credentialStored: row.credential !== null,
    endpoint: { id: row.endpoint.id, name: row.endpoint.name, baseUrl: row.endpoint.baseUrl },
    endpointRetired: row.endpoint.retiredAt !== null,
    endpointAllowed
  }
}
export type ConnectionSummary = ReturnType<typeof connectionSummary>

export async function activeVersion(): Promise<VersionRow | null> {
  return db().aIConnectionVersion.findFirst({
    where: { retiredAt: null },
    orderBy: { version: 'desc' },
    select: versionSelect
  })
}

/** Whether the workspace may (still) use an endpoint. */
async function endpointAllowed(endpoint: { id: string; allWorkspaces: boolean }, workspaceId: string) {
  if (endpoint.allWorkspaces) return true
  const grant = await db().aIEndpointGrant.findUnique({
    where: { endpointId_workspaceId: { endpointId: endpoint.id, workspaceId } },
    select: { endpointId: true }
  })
  return grant !== null
}

/** Why the active version cannot run new jobs, or null when it can. */
export async function activeVersionProblem(
  active: VersionRow | null,
  workspaceId: string
): Promise<AIUnavailable | null> {
  if (!active) return 'no_connection'
  if (active.endpoint.retiredAt) return 'endpoint_retired'
  if (!(await endpointAllowed(active.endpoint, workspaceId))) return 'endpoint_not_allowed'
  if (!active.credential) return 'credential_missing'
  return null
}

const jobSettingsSelect = {
  aiLabelingBatchSize: true,
  aiLearningBatchSize: true,
  aiLearningMinNewAnnotations: true
} as const

type JobSettingsRow = {
  aiLabelingBatchSize: number | null
  aiLearningBatchSize: number | null
  aiLearningMinNewAnnotations: number | null
}

/** Batch sizes and learning threshold: the workspace's own, else the deployment's. */
export type AIJobSettings = { labelingBatchSize: number; learningBatchSize: number; learningMinNewAnnotations: number }

export const deploymentJobSettings = (): AIJobSettings => ({
  labelingBatchSize: AI_LABELING_BATCH_SIZE,
  learningBatchSize: AI_LEARNING_BATCH_SIZE,
  learningMinNewAnnotations: AI_LEARNING_MIN_NEW_ANNOTATIONS
})

const effectiveJobSettings = (row: JobSettingsRow): AIJobSettings => {
  const fallback = deploymentJobSettings()
  return {
    labelingBatchSize: row.aiLabelingBatchSize ?? fallback.labelingBatchSize,
    learningBatchSize: row.aiLearningBatchSize ?? fallback.learningBatchSize,
    learningMinNewAnnotations: row.aiLearningMinNewAnnotations ?? fallback.learningMinNewAnnotations
  }
}

/** The current workspace's effective job settings (inside withWorkspace). */
export async function workspaceJobSettings(): Promise<AIJobSettings> {
  const row = await db().workspace.findUniqueOrThrow({ where: { id: scopeWorkspaceId() }, select: jobSettingsSelect })
  return effectiveJobSettings(row)
}

/** Workspace overrides; null returns a setting to the deployment default. */
export type AIJobSettingsInput = {
  labelingBatchSize?: number | null
  learningBatchSize?: number | null
  learningMinNewAnnotations?: number | null
}

export async function setWorkspaceJobSettings(input: AIJobSettingsInput): Promise<void> {
  await db().workspace.update({
    where: { id: scopeWorkspaceId() },
    data: {
      ...(input.labelingBatchSize !== undefined && { aiLabelingBatchSize: input.labelingBatchSize }),
      ...(input.learningBatchSize !== undefined && { aiLearningBatchSize: input.learningBatchSize }),
      ...(input.learningMinNewAnnotations !== undefined && {
        aiLearningMinNewAnnotations: input.learningMinNewAnnotations
      })
    }
  })
}

/** The workspace's AI settings for its admins (no secrets). */
export async function workspaceAISettings() {
  const workspaceId = scopeWorkspaceId()
  const [workspace, active, versions] = await Promise.all([
    db().workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { aiEnabled: true, ...jobSettingsSelect }
    }),
    activeVersion(),
    db().aIConnectionVersion.findMany({ orderBy: { version: 'desc' }, take: 20, select: versionSelect })
  ])
  const deployment = aiDeployment()
  const activeAllowed = active ? await endpointAllowed(active.endpoint, workspaceId) : true
  return {
    deployment: {
      ready: deployment.ready,
      keysConfigured: deployment.keysConfigured,
      sourceSlugConfigured: deployment.sourceSlugConfigured
    },
    enabled: workspace.aiEnabled,
    namespace: deployment.sourceSlugConfigured ? aiSourceSlug(workspaceId) : null,
    active: active ? connectionSummary(active, activeAllowed) : null,
    versions: versions.map(v => connectionSummary(v)),
    endpoints: await endpointsForWorkspace(workspaceId),
    jobSettings: {
      overrides: {
        labelingBatchSize: workspace.aiLabelingBatchSize,
        learningBatchSize: workspace.aiLearningBatchSize,
        learningMinNewAnnotations: workspace.aiLearningMinNewAnnotations
      },
      defaults: deploymentJobSettings(),
      effective: effectiveJobSettings(workspace)
    }
  }
}

/** Why the workspace cannot start AI jobs now, or null when it can. */
export type AIUnavailable =
  | 'deployment_not_configured'
  | 'disabled'
  | 'no_connection'
  | 'endpoint_retired'
  | 'endpoint_not_allowed'
  | 'credential_missing'
  | 'llm_disabled'
  | 'llm_not_allowed'
  | 'llm_key_missing'

export const AI_UNAVAILABLE_MESSAGES: Record<AIUnavailable, string> = {
  deployment_not_configured: 'AI is not available on this deployment (AI_CREDENTIALS_KEYS and AI_SOURCE_SLUG).',
  disabled: 'AI is turned off for this workspace. An admin can turn it on under Admin › AI settings.',
  no_connection: 'This workspace has no AI connection. An admin can add one under Admin › AI settings.',
  endpoint_retired: "The AI service of this workspace's connection is no longer approved. Choose another one.",
  endpoint_not_allowed: "This workspace may no longer use its connection's AI service. Choose another one.",
  credential_missing: "The AI connection's credential is missing. Add the connection again.",
  llm_disabled: 'LLM suggestions are not available on this deployment.',
  llm_not_allowed: "This workspace's AI service does not allow LLM suggestions. A platform admin can allow them.",
  llm_key_missing: 'LLM suggestions need an LLM provider key. An admin can add one under Admin › AI settings.'
}

/**
 * The connection version new jobs of the current workspace run with, or why
 * there is none. Call inside the transaction that creates the jobs.
 */
export async function connectionForNewJobs(): Promise<{ id: string } | { unavailable: AIUnavailable }> {
  if (!aiDeployment().ready) return { unavailable: 'deployment_not_configured' }
  const workspaceId = scopeWorkspaceId()
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { aiEnabled: true } })
  if (!workspace.aiEnabled) return { unavailable: 'disabled' }
  const active = await activeVersion()
  const problem = await activeVersionProblem(active, workspaceId)
  if (problem || !active) return { unavailable: problem ?? 'no_connection' }
  return { id: active.id }
}

export class ConnectionInputError extends Error {
  name = 'ConnectionInputError'
}

/**
 * A new connection version for the current workspace (write transaction). The
 * previous version is retired; jobs that use it keep it until they finish.
 * The credential is encrypted before it reaches the database.
 */
export async function approvedEndpoint(endpointId: string) {
  const endpoint = await db().aIEndpoint.findFirst({
    where: { id: endpointId, ...availableTo(scopeWorkspaceId()) },
    select: { baseUrl: true }
  })
  if (!endpoint) throw new ConnectionInputError('Choose an approved AI service')
  return endpoint
}

export async function createConnectionVersion(input: { endpointId: string; credential: string; actorId: string }) {
  const workspaceId = scopeWorkspaceId()
  const deployment = aiDeployment()
  if (!deployment.ready) throw new ConnectionInputError(AI_UNAVAILABLE_MESSAGES.deployment_not_configured)
  await approvedEndpoint(input.endpointId)
  // One version number at a time per workspace.
  await db().$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`classiflow:ai-connection:${workspaceId}`}))`
  const latest = await db().aIConnectionVersion.findFirst({ orderBy: { version: 'desc' }, select: { version: true } })
  const now = new Date()
  await db().aIConnectionVersion.updateMany({ where: { retiredAt: null }, data: { retiredAt: now } })
  const id = randomUUID()
  const created = await db().aIConnectionVersion.create({
    data: {
      id,
      workspaceId,
      version: (latest?.version ?? 0) + 1,
      endpointId: input.endpointId,
      namespace: aiSourceSlug(workspaceId),
      credential: encryptCredential(input.credential, credentialAad(workspaceId, id), keyring()),
      createdById: input.actorId
    },
    select: versionSelect
  })
  await eraseUnusedRetiredCredentials()
  return connectionSummary(created)
}

/** Turns AI on or off for new jobs. Turning it on needs a usable connection. */
export async function setWorkspaceAIEnabled(enabled: boolean): Promise<AIUnavailable | null> {
  const workspaceId = scopeWorkspaceId()
  if (enabled) {
    if (!aiDeployment().ready) return 'deployment_not_configured'
    const problem = await activeVersionProblem(await activeVersion(), workspaceId)
    if (problem) return problem
  }
  await db().workspace.update({ where: { id: workspaceId }, data: { aiEnabled: enabled } })
  return null
}

/** Retires the active version (and so turns AI off) without adding a new one. */
export async function removeActiveConnection(): Promise<boolean> {
  const workspaceId = scopeWorkspaceId()
  const result = await db().aIConnectionVersion.updateMany({
    where: { retiredAt: null },
    data: { retiredAt: new Date() }
  })
  await db().workspace.update({ where: { id: workspaceId }, data: { aiEnabled: false } })
  await eraseUnusedRetiredCredentials()
  return result.count > 0
}

const ACTIVE_STATUS = { in: ['pending' as const, 'processing' as const] }

/** Erases the credentials of retired versions that no pending or running job uses. */
export async function eraseUnusedRetiredCredentials(): Promise<number> {
  const result = await db().aIConnectionVersion.updateMany({
    where: {
      retiredAt: { not: null },
      credential: { not: null },
      labelingJobs: { none: { status: ACTIVE_STATUS } },
      learningJobs: { none: { status: ACTIVE_STATUS } },
      syncJobs: { none: { status: ACTIVE_STATUS } }
    },
    data: { credential: null }
  })
  return result.count
}

/**
 * The Taxomind client for one connection version, for the job monitor and
 * cancellation. `requestId` (the request that created the job) is sent as
 * `x-request-id`, so Taxomind's logs can be matched with ours. Opens its own short workspace transaction; the decrypted
 * credential stays in the returned client's memory.
 */
export async function connectionClient(
  workspaceId: string,
  connectionVersionId: string,
  requestId?: string | null
): Promise<{ client: TaxomindClient; namespace: string; endpointId: string }> {
  const row = await withWorkspace(workspaceId, () =>
    db().aIConnectionVersion.findUnique({
      where: { id: connectionVersionId },
      select: { id: true, namespace: true, credential: true, endpointId: true, endpoint: { select: { baseUrl: true } } }
    })
  )
  if (!row) throw new Error('The AI connection of this job no longer exists')
  if (!row.credential) throw new Error("The AI connection's credential was erased")
  const credential = decryptCredential(row.credential, credentialAad(workspaceId, row.id), keyring())
  return {
    client: taxomindClient({ baseUrl: row.endpoint.baseUrl, credential, requestId }),
    namespace: row.namespace,
    endpointId: row.endpointId
  }
}
