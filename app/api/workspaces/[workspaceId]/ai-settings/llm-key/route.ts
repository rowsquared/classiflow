import { NextResponse } from 'next/server'
import { z } from 'zod'
import { workspaceRoute } from '@/lib/api-auth'
import { ConnectionInputError } from '@/lib/ai-connections'
import { LLM_PROVIDERS, aiSettingsResponse, createProviderKey, removeProviderKey } from '@/lib/ai-provider-keys'
import { audit } from '@/lib/audit'

// The workspace's LLM provider key (workspace admins), sent to Taxomind with
// LLM jobs. Write-only: it is encrypted on arrival, and no response, log or
// audit entry ever contains it (only its provider and last four characters).

const keySchema = z.object({
  provider: z.enum(LLM_PROVIDERS),
  key: z.string().min(1).max(4096)
})

// POST: a new key version. The previous key is retired; its running jobs
// finish with it.
export const POST = workspaceRoute(['admin'], async (req, { user: actor }) => {
  const parsed = keySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) {
    // Zod issues can echo input values; never return them for this body.
    return NextResponse.json({ error: 'Choose a provider and enter its API key' }, { status: 400 })
  }
  try {
    const key = await createProviderKey({ ...parsed.data, actorId: actor.id })
    await audit({
      actorId: actor.id,
      action: 'ai.llm_key_set',
      entityType: 'ai_provider_key',
      entityId: key.id,
      payload: { version: key.version, provider: key.provider, authority: actor.authority }
    })
  } catch (caught) {
    if (caught instanceof ConnectionInputError) return NextResponse.json({ error: caught.message }, { status: 400 })
    throw caught
  }
  return NextResponse.json(await aiSettingsResponse(), { status: 201 })
})

// DELETE: retire the active key. LLM jobs can no longer start, and the
// workspace default goes back to the trained model.
export const DELETE = workspaceRoute(['admin'], async (_req, { user: actor }) => {
  if (await removeProviderKey()) {
    await audit({
      actorId: actor.id,
      action: 'ai.llm_key_removed',
      entityType: 'workspace',
      entityId: actor.workspaceId,
      payload: { authority: actor.authority }
    })
  }
  return NextResponse.json(await aiSettingsResponse())
})
