import { NextResponse } from 'next/server'
import { z } from 'zod'
import { workspaceRoute } from '@/lib/api-auth'
import {
  AI_UNAVAILABLE_MESSAGES,
  ConnectionInputError,
  setWorkspaceAIEnabled,
  setWorkspaceJobSettings
} from '@/lib/ai-connections'
import { aiSettingsResponse, setWorkspaceMethodSettings } from '@/lib/ai-provider-keys'
import { audit } from '@/lib/audit'

// The workspace's AI settings (workspace admins): whether AI is on, its
// connection versions, the approved endpoints to choose from, the job
// settings (batch sizes, learning threshold) and the suggestion method (`llm`:
// default method, LLM model, which key is set). Credentials and LLM keys are
// write-only (./connection, ./llm-key) and never returned.

export const GET = workspaceRoute(['admin'], async () => {
  return NextResponse.json(await aiSettingsResponse())
})

// null: back to the deployment default.
const batchSize = z.number().int().min(1).max(100_000).nullable().optional()
const updateSchema = z
  .object({
    enabled: z.boolean().optional(),
    jobSettings: z
      .object({
        labelingBatchSize: batchSize,
        learningBatchSize: batchSize,
        learningMinNewAnnotations: z.number().int().min(0).max(1_000_000).nullable().optional()
      })
      .strict()
      .optional(),
    defaultMethod: z.enum(['engine', 'llm']).optional(),
    // null: the first model offered.
    llmBackend: z.string().min(1).max(50).nullable().optional()
  })
  .refine(
    body =>
      body.enabled !== undefined ||
      body.jobSettings !== undefined ||
      body.defaultMethod !== undefined ||
      body.llmBackend !== undefined,
    'Nothing to change'
  )

// PUT: turn AI on or off for new jobs, change the job settings and/or the
// default suggestion method and LLM model. Jobs already queued or running are
// not affected.
export const PUT = workspaceRoute(['admin'], async (req, { user: actor }) => {
  const parsed = updateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request data', details: parsed.error.issues }, { status: 400 })
  }
  const { enabled, jobSettings, defaultMethod, llmBackend } = parsed.data
  if (enabled !== undefined) {
    const unavailable = await setWorkspaceAIEnabled(enabled)
    if (unavailable) {
      return NextResponse.json({ error: AI_UNAVAILABLE_MESSAGES[unavailable], code: unavailable }, { status: 409 })
    }
    await audit({
      actorId: actor.id,
      action: enabled ? 'ai.enabled' : 'ai.disabled',
      entityType: 'workspace',
      entityId: actor.workspaceId,
      payload: { authority: actor.authority }
    })
  }
  if (jobSettings) {
    await setWorkspaceJobSettings(jobSettings)
    await audit({
      actorId: actor.id,
      action: 'ai.job_settings_changed',
      entityType: 'workspace',
      entityId: actor.workspaceId,
      payload: { ...jobSettings, authority: actor.authority }
    })
  }
  if (defaultMethod !== undefined || llmBackend !== undefined) {
    let unavailable
    try {
      unavailable = await setWorkspaceMethodSettings({ defaultMethod, llmBackend })
    } catch (caught) {
      if (caught instanceof ConnectionInputError) return NextResponse.json({ error: caught.message }, { status: 400 })
      throw caught
    }
    if (unavailable) {
      return NextResponse.json({ error: AI_UNAVAILABLE_MESSAGES[unavailable], code: unavailable }, { status: 409 })
    }
    await audit({
      actorId: actor.id,
      action: 'ai.method_settings_changed',
      entityType: 'workspace',
      entityId: actor.workspaceId,
      payload: { defaultMethod, llmBackend, authority: actor.authority }
    })
  }
  return NextResponse.json(await aiSettingsResponse())
})
