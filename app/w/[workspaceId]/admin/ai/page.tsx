import LoadError from '@/components/LoadError'
import { aiSettingsResponse } from '@/lib/ai-provider-keys'
import { asJson } from '@/lib/server/json'
import { requirePageUser } from '@/lib/server/page-user'
import { withWorkspace } from '@/lib/workspace/db'
import AISettingsClient, { type AISettings } from './AISettingsClient'
import { logError } from '@/lib/logger'

export const metadata = { title: 'AI settings' }

export default async function AISettingsPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params
  const user = await requirePageUser(workspaceId, 'admin')

  let settings
  try {
    settings = asJson(await withWorkspace(workspaceId, () => aiSettingsResponse()))
  } catch (error) {
    await logError('AI settings page failed to load', error)
    return <LoadError title="AI settings" what="the AI settings" />
  }

  return <AISettingsClient initial={settings as AISettings} archived={user.archived} />
}
