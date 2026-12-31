import LoadError from '@/components/LoadError'
import { listAIJobs } from '@/lib/server/ai-jobs'
import { asJson } from '@/lib/server/json'
import { requirePageUser } from '@/lib/server/page-user'
import { withWorkspace } from '@/lib/workspace/db'
import AIJobsClient, { type AIJob } from './AIJobsClient'
import { logError } from '@/lib/logger'

export const metadata = { title: 'AI jobs' }

export default async function AIJobsPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params
  await requirePageUser(workspaceId, 'admin')

  let data
  try {
    data = asJson(
      await withWorkspace(workspaceId, () => listAIJobs(workspaceId, { statusParams: [], page: 1, limit: 20 }))
    )
  } catch (error) {
    await logError('AI jobs page failed to load', error)
    return <LoadError title="AI jobs" what="the AI jobs" />
  }

  return <AIJobsClient initialJobs={data.jobs as AIJob[]} initialPagination={data.pagination} />
}
