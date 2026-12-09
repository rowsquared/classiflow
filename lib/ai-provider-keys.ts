import 'server-only'
import { randomUUID } from 'node:crypto'
import type { AIMethod } from '@/lib/generated/prisma/client'
import { db, scopeWorkspaceId, withWorkspace } from '@/lib/workspace/db'
import { aiLLMMethodsEnabled } from '@/lib/constants'
import { decryptCredential, encryptCredential, providerKeyAad } from '@/lib/ai-credentials'
import {
  AI_UNAVAILABLE_MESSAGES,
  ConnectionInputError,
  activeVersion,
  activeVersionProblem,
  aiDeployment,
  keyring,
  workspaceAISettings,
  type AIUnavailable
} from '@/lib/ai-connections'

/**
 * LLM suggestions (docs/taxomind-llm-methods.md): Taxomind's `llm_path_choice`
 * method, run on the workspace's own LLM provider key.
 *
 * - The key is an immutable version (AIProviderKey), encrypted like connection
 *   credentials (lib/ai-credentials.ts) but with its own additional data, so a
 *   ciphertext cannot be moved between the two tables. A new key retires the
 *   previous one; LLM jobs keep the version they started with; a retired key's
 *   ciphertext is erased once no pending or running job uses it.
 * - LLM jobs need the deployment flag (AI_LLM_METHODS), a usable connection
 *   whose endpoint a platform admin opened to LLM methods (`llmAllowed`), and
 *   an active key.
 * - Plaintext keys exist only in memory: never returned, logged or audited.
 */

/**
 * The LLM backends offered (Taxomind `choice_backends` of `type: llm`). Fixed
 * until Taxomind lists its backends; the first is the default.
 */
export const LLM_BACKENDS = [
  { name: 'haiku', label: 'Claude Haiku', provider: 'anthropic' },
  { name: 'sonnet', label: 'Claude Sonnet', provider: 'anthropic' }
] as const

export type LLMBackend = (typeof LLM_BACKENDS)[number]['name']
export const LLM_PROVIDERS = ['anthropic'] as const
export type LLMProvider = (typeof LLM_PROVIDERS)[number]
export const LLM_PROVIDER_LABELS: Record<LLMProvider, string> = { anthropic: 'Anthropic' }

export function isLLMBackend(value: string | null | undefined): value is LLMBackend {
  return LLM_BACKENDS.some(b => b.name === value)
}

const ACTIVE_STATUS = { in: ['pending' as const, 'processing' as const] }

const keySelect = { id: true, version: true, provider: true, last4: true, createdAt: true } as const

type KeyRow = { id: string; version: number; provider: string; last4: string; createdAt: Date }

/** What the API shows of a key: never the key, only its provider and last four characters. */
function keySummary(row: KeyRow) {
  return { id: row.id, version: row.version, provider: row.provider, last4: row.last4, createdAt: row.createdAt }
}
export type ProviderKeySummary = ReturnType<typeof keySummary>

async function activeKeyRow() {
  return db().aIProviderKey.findFirst({
    where: { retiredAt: null, credential: { not: null } },
    orderBy: { version: 'desc' },
    select: keySelect
  })
}

/** Normalizes a pasted key; throws ConnectionInputError (never echoing it) when it cannot be one. */
function cleanKey(raw: string): string {
  const key = raw.trim()
  if (key.length < 20 || key.length > 4096 || /\s/.test(key)) {
    throw new ConnectionInputError('This does not look like an API key')
  }
  return key
}

/**
 * Stores a new key version for the current workspace (write transaction) and
 * retires the previous one.
 */
export async function createProviderKey(input: { provider: LLMProvider; key: string; actorId: string }) {
  const workspaceId = scopeWorkspaceId()
  if (!aiDeployment().keysConfigured) {
    throw new ConnectionInputError('Keys cannot be stored on this deployment (AI_CREDENTIALS_KEYS).')
  }
  const key = cleanKey(input.key)
  // One version number at a time per workspace.
  await db().$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`classiflow:ai-provider-key:${workspaceId}`}))`
  const latest = await db().aIProviderKey.findFirst({ orderBy: { version: 'desc' }, select: { version: true } })
  await db().aIProviderKey.updateMany({ where: { retiredAt: null }, data: { retiredAt: new Date() } })
  const id = randomUUID()
  const created = await db().aIProviderKey.create({
    data: {
      id,
      workspaceId,
      version: (latest?.version ?? 0) + 1,
      provider: input.provider,
      credential: encryptCredential(key, providerKeyAad(workspaceId, id), keyring()),
      last4: key.slice(-4),
      createdById: input.actorId
    },
    select: keySelect
  })
  await eraseUnusedRetiredProviderKeys()
  return keySummary(created)
}

/**
 * Retires the active key (write transaction). LLM can no longer be the
 * workspace default, so the default goes back to the trained engine.
 */
export async function removeProviderKey(): Promise<boolean> {
  const workspaceId = scopeWorkspaceId()
  const result = await db().aIProviderKey.updateMany({ where: { retiredAt: null }, data: { retiredAt: new Date() } })
  await db().workspace.update({ where: { id: workspaceId }, data: { aiDefaultMethod: 'engine' } })
  await eraseUnusedRetiredProviderKeys()
  return result.count > 0
}

/** Erases the ciphertext of retired keys that no pending or running job uses. */
export async function eraseUnusedRetiredProviderKeys(): Promise<number> {
  const result = await db().aIProviderKey.updateMany({
    where: { retiredAt: { not: null }, credential: { not: null }, labelingJobs: { none: { status: ACTIVE_STATUS } } },
    data: { credential: null }
  })
  return result.count
}

/**
 * Why the current workspace cannot start LLM jobs now, or null when it can,
 * with the key new jobs would use.
 */
async function llmState(): Promise<{
  problem: AIUnavailable | null
  allowedByEndpoint: boolean
  key: KeyRow | null
}> {
  const key = await activeKeyRow()
  const active = await activeVersion()
  const allowedByEndpoint = active?.endpoint.llmAllowed ?? false
  if (!aiLLMMethodsEnabled()) return { problem: 'llm_disabled', allowedByEndpoint, key }
  if (!aiDeployment().ready) return { problem: 'deployment_not_configured', allowedByEndpoint, key }
  const connectionProblem = await activeVersionProblem(active, scopeWorkspaceId())
  if (connectionProblem) return { problem: connectionProblem, allowedByEndpoint, key }
  if (!allowedByEndpoint) return { problem: 'llm_not_allowed', allowedByEndpoint, key }
  if (!key) return { problem: 'llm_key_missing', allowedByEndpoint, key }
  return { problem: null, allowedByEndpoint, key }
}

/** The `llm` block of the workspace AI settings (inside withWorkspace). */
export async function workspaceLLMSettings() {
  const workspace = await db().workspace.findUniqueOrThrow({
    where: { id: scopeWorkspaceId() },
    select: { aiDefaultMethod: true, aiLLMBackend: true }
  })
  const { problem, allowedByEndpoint, key } = await llmState()
  return {
    /** The deployment offers LLM methods at all (AI_LLM_METHODS). */
    offered: aiLLMMethodsEnabled(),
    /** New LLM jobs can start now. */
    available: problem === null,
    reason: problem,
    reasonMessage: problem ? AI_UNAVAILABLE_MESSAGES[problem] : null,
    allowedByEndpoint,
    key: key ? keySummary(key) : null,
    defaultMethod: workspace.aiDefaultMethod,
    backend: isLLMBackend(workspace.aiLLMBackend) ? workspace.aiLLMBackend : LLM_BACKENDS[0].name,
    backends: LLM_BACKENDS.map(b => ({ name: b.name, label: b.label, provider: b.provider })),
    providers: LLM_PROVIDERS.map(p => ({ name: p, label: LLM_PROVIDER_LABELS[p] }))
  }
}
export type WorkspaceLLMSettings = Awaited<ReturnType<typeof workspaceLLMSettings>>

/** The AI settings page's data: the connection settings plus the `llm` block. */
export async function aiSettingsResponse() {
  return { ...(await workspaceAISettings()), llm: await workspaceLLMSettings() }
}

/**
 * Sets the workspace's default method and LLM backend (write transaction).
 * LLM can only become the default while LLM jobs can start.
 */
export async function setWorkspaceMethodSettings(input: {
  defaultMethod?: AIMethod
  llmBackend?: string | null
}): Promise<AIUnavailable | null> {
  if (input.llmBackend !== undefined && input.llmBackend !== null && !isLLMBackend(input.llmBackend)) {
    throw new ConnectionInputError('Choose one of the offered LLM models')
  }
  if (input.defaultMethod === 'llm') {
    const { problem } = await llmState()
    if (problem) return problem
  }
  await db().workspace.update({
    where: { id: scopeWorkspaceId() },
    data: {
      ...(input.defaultMethod !== undefined && { aiDefaultMethod: input.defaultMethod }),
      ...(input.llmBackend !== undefined && { aiLLMBackend: input.llmBackend })
    }
  })
  return null
}

export type JobMethod = { method: AIMethod; llmBackend: string | null; providerKeyId: string | null }

/**
 * The method a new labeling job runs with: the requested one, else the
 * workspace default; for LLM also the backend and the key version it keeps.
 * Call inside the transaction that creates the jobs, after connectionForNewJobs().
 */
export async function methodForNewJobs(requested?: AIMethod): Promise<JobMethod | { unavailable: AIUnavailable }> {
  const workspace = await db().workspace.findUniqueOrThrow({
    where: { id: scopeWorkspaceId() },
    select: { aiDefaultMethod: true, aiLLMBackend: true }
  })
  const method = requested ?? workspace.aiDefaultMethod
  if (method === 'engine') return { method, llmBackend: null, providerKeyId: null }
  const { problem, key } = await llmState()
  if (problem || !key) return { unavailable: problem ?? 'llm_key_missing' }
  return {
    method,
    llmBackend: isLLMBackend(workspace.aiLLMBackend) ? workspace.aiLLMBackend : LLM_BACKENDS[0].name,
    providerKeyId: key.id
  }
}

/**
 * The plaintext key of one LLM job, for the job monitor. Opens its own short
 * workspace transaction; the key stays in the caller's memory.
 */
export async function providerKeyForJob(workspaceId: string, providerKeyId: string): Promise<string> {
  const row = await withWorkspace(workspaceId, () =>
    db().aIProviderKey.findUnique({ where: { id: providerKeyId }, select: { id: true, credential: true } })
  )
  if (!row) throw new Error('The LLM key of this job no longer exists')
  if (!row.credential) throw new Error('The LLM key of this job was erased')
  return decryptCredential(row.credential, providerKeyAad(workspaceId, row.id), keyring())
}
