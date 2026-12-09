'use client'
import { workspaceApi } from '@/lib/workspace/urls'

import { useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { parseAsInteger, parseAsStringLiteral, useQueryStates } from 'nuqs'
import PageHeader from '@/components/PageHeader'
import { useWorkspaceInfo } from '@/components/WorkspaceProvider'
import { fetchJson } from '@/lib/query/fetch'
import { queryKeys } from '@/lib/query/keys'
import { formatRelativeTime } from '@/lib/utils'
import { AlertCircle, CheckCircle2, Clock, Loader2, X, XCircle } from 'lucide-react'
import Modal from '@/components/Modal'
import { badgeClass, buttonClass, dialogPanelClass, panelClass, type BadgeTone } from '@/components/ui/styles'

export type AIJob = {
  id: string
  type: 'labeling' | 'learning' | 'taxonomy_sync'
  method?: 'engine' | 'llm'
  llmBackend?: string | null
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'
  taxonomy: string
  totalSentences?: number
  processedSentences?: number
  failedSentences?: number
  startedAt: string
  completedAt: string | null
  errorMessage: string | null
  createdBy: {
    id: string
    name: string | null
    email: string
  } | null
}

type Pagination = {
  page: number
  limit: number
  total: number
  pages: number
}

type Props = {
  initialJobs: AIJob[]
  initialPagination: Pagination
}

const PAGE_SIZE = 20
const isActiveJob = (job: AIJob) => job.status === 'pending' || job.status === 'processing'
const filters = {
  page: parseAsInteger.withDefault(1),
  status: parseAsStringLiteral(['all', 'pending', 'processing', 'completed', 'failed', 'cancelled']).withDefault('all')
}
const statusTones: Record<AIJob['status'], BadgeTone> = {
  completed: 'accent',
  failed: 'danger',
  processing: 'info',
  cancelled: 'neutral',
  pending: 'warn'
}

export default function AIJobsClient({ initialJobs, initialPagination }: Props) {
  const workspaceId = useWorkspaceInfo()?.id ?? ''
  const queryClient = useQueryClient()
  const [selectedJob, setSelectedJob] = useState<AIJob | null>(null)
  const [jobToCancel, setJobToCancel] = useState<AIJob | null>(null)
  const [{ status: statusFilter, page: requestedPage }, setFilters] = useQueryStates(filters, { history: 'push' })
  const page = Math.max(1, requestedPage)

  const params = new URLSearchParams({ page: page.toString(), limit: String(PAGE_SIZE) })
  if (statusFilter !== 'all') params.append('status', statusFilter)
  const paramString = params.toString()

  // The server rendered the first page of all jobs; other views load here.
  // While any listed job is active the page refreshes every 5 s (paused in
  // hidden tabs).
  const { data, isPending } = useQuery({
    queryKey: queryKeys.aiJobsHistory(workspaceId, paramString),
    queryFn: ({ signal }) =>
      fetchJson<{ jobs?: AIJob[]; pagination?: Pagination }>(workspaceApi(`/ai-jobs?${paramString}`), { signal }),
    initialData:
      page === 1 && statusFilter === 'all' ? { jobs: initialJobs, pagination: initialPagination } : undefined,
    placeholderData: keepPreviousData,
    refetchInterval: query => (query.state.data?.jobs?.some(isActiveJob) ? 5000 : false)
  })
  const jobs = data?.jobs ?? []
  const pagination = data?.pagination ?? initialPagination
  const loading = isPending

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'completed':
        return <CheckCircle2 className="w-4 h-4 text-green-500" />
      case 'failed':
        return <XCircle className="w-4 h-4 text-red-500" />
      case 'processing':
        return <Loader2 className="w-4 h-4 text-indigo-500 animate-spin" />
      case 'cancelled':
        return <AlertCircle className="w-4 h-4 text-gray-500" />
      default:
        return <Clock className="w-4 h-4 text-gray-500" />
    }
  }

  const getStatusBadge = (status: AIJob['status']) => badgeClass(statusTones[status], 'capitalize')

  const getProgress = (job: AIJob) => {
    if (job.type !== 'labeling') return null
    if (!job.totalSentences) return 0
    return Math.round(((job.processedSentences || 0) / job.totalSentences) * 100)
  }

  const getJobTypeLabel = (type: string) => {
    switch (type) {
      case 'labeling':
        return 'Labeling'
      case 'learning':
        return 'Learning'
      case 'taxonomy_sync':
        return 'Taxonomy sync'
      default:
        return 'AI job'
    }
  }

  const handleJobClick = (job: AIJob) => setSelectedJob(job)

  const cancelJob = useMutation({
    mutationFn: (job: AIJob) =>
      fetchJson(workspaceApi(`/ai-jobs/${job.id}/cancel`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: job.type })
      }),
    onSuccess: async () => {
      setJobToCancel(null)
      // This list, the header badge and the taxonomy statuses show the job.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.aiJobs(workspaceId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.taxonomies(workspaceId) })
      ])
    }
  })

  return (
    <div className="flex flex-col h-screen">
      <PageHeader title="AI jobs" />

      <div className="flex-1 overflow-y-auto px-8 py-6">
        {/* Filters */}
        <div className="mb-6 flex items-center gap-4">
          <div>
            <label htmlFor="ai-job-status" className="block text-sm font-medium text-gray-700 mb-1">
              Status
            </label>
            <select
              id="ai-job-status"
              value={statusFilter}
              onChange={e => void setFilters({ status: filters.status.parse(e.target.value), page: 1 })}
              className="px-3 py-2 border border-gray-500 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 text-gray-900"
            >
              <option value="all">All</option>
              <option value="pending">Pending</option>
              <option value="processing">Processing</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
        </div>

        {/* Jobs Table */}
        <div className={`${panelClass} overflow-hidden`}>
          {loading && jobs.length === 0 ? (
            <div className="p-8 text-center text-gray-500">Loading...</div>
          ) : jobs.length === 0 ? (
            <div className="p-8 text-center text-gray-500">No jobs found</div>
          ) : (
            <table className="w-full">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Status</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Type</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Taxonomy</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Progress</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Details</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Created by</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Started</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Completed</th>
                  <th className="px-4 py-3 text-left text-sm font-medium text-gray-700">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {jobs.map(job => {
                  const progress = getProgress(job)
                  return (
                    <tr key={job.id} className="hover:bg-gray-50 cursor-pointer" onClick={() => handleJobClick(job)}>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          {getStatusIcon(job.status)}
                          <span className={getStatusBadge(job.status)}>{job.status}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-900">
                        <span className="px-2 py-1 bg-gray-100 text-gray-700 rounded text-xs font-medium">
                          {getJobTypeLabel(job.type)}
                        </span>
                        {job.method === 'llm' && (
                          <span className="ml-1 text-xs text-gray-700">
                            LLM{job.llmBackend ? ` (${job.llmBackend})` : ''}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-900">{job.taxonomy}</td>
                      <td className="px-4 py-3">
                        {progress === null ? (
                          <span className="text-xs text-gray-600">{job.status === 'processing' ? 'Running' : '—'}</span>
                        ) : (
                          <div className="flex items-center gap-2 min-w-[120px]">
                            <div className="flex-1 bg-gray-200 h-2">
                              <div
                                className="bg-indigo-500 h-2 transition-all duration-300"
                                style={{ width: `${progress}%` }}
                              />
                            </div>
                            <span className="text-xs text-gray-600 whitespace-nowrap">{progress}%</span>
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600">
                        {job.type === 'learning' || job.type === 'taxonomy_sync' ? (
                          <span className="text-gray-500">-</span>
                        ) : (
                          <>
                            {job.processedSentences || 0} / {job.totalSentences || 0}
                            {(job.failedSentences || 0) > 0 && (
                              <span className="text-red-600 ml-1">({job.failedSentences} failed)</span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600">
                        {job.createdBy ? job.createdBy.name || job.createdBy.email : '-'}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600">{formatRelativeTime(job.startedAt)}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">
                        {job.completedAt ? formatRelativeTime(job.completedAt) : '-'}
                      </td>
                      <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                        {(job.status === 'pending' || job.status === 'processing') && (
                          <button
                            onClick={e => {
                              e.stopPropagation()
                              cancelJob.reset()
                              setJobToCancel(job)
                            }}
                            className="px-3 py-1 text-xs font-medium text-red-600 hover:bg-red-50 rounded-md transition-colors"
                          >
                            Cancel
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Pagination */}
        {pagination.pages > 1 && (
          <div className="mt-6 flex items-center justify-between">
            <div className="text-sm text-gray-600">
              Showing {(pagination.page - 1) * pagination.limit + 1} to{' '}
              {Math.min(pagination.page * pagination.limit, pagination.total)} of {pagination.total} jobs
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => void setFilters({ page: Math.max(1, page - 1) })}
                disabled={page === 1}
                className={buttonClass('secondary', 'sm')}
              >
                Previous
              </button>
              <span className="text-sm text-gray-600">
                Page {pagination.page} of {pagination.pages}
              </span>
              <button
                onClick={() => void setFilters({ page: Math.min(pagination.pages, page + 1) })}
                disabled={page === pagination.pages}
                className={buttonClass('secondary', 'sm')}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Job Detail Modal */}
      {jobToCancel && (
        <Modal
          label="Cancel AI job"
          onClose={() => {
            if (!cancelJob.isPending) setJobToCancel(null)
          }}
        >
          <div className={`${dialogPanelClass} max-w-md space-y-4 p-6`}>
            <h2 className="text-lg font-semibold">Cancel AI job?</h2>
            <p className="text-sm text-gray-700">
              Cancel the {getJobTypeLabel(jobToCancel.type).toLowerCase()} job for {jobToCancel.taxonomy}.
            </p>
            {cancelJob.error && (
              <p role="alert" className="text-sm text-red-800">
                {cancelJob.error.message}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                className={buttonClass('secondary')}
                disabled={cancelJob.isPending}
                onClick={() => setJobToCancel(null)}
              >
                Keep job
              </button>
              <button
                className={buttonClass('danger')}
                disabled={cancelJob.isPending}
                onClick={() => cancelJob.mutate(jobToCancel)}
              >
                Cancel job
              </button>
            </div>
          </div>
        </Modal>
      )}
      {selectedJob && (
        <Modal label="Job details" onClose={() => setSelectedJob(null)} closeOnOverlayClick>
          <div
            className={`${dialogPanelClass} p-6 max-w-2xl w-full mx-4 max-h-[80vh] overflow-y-auto`}
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xl font-semibold text-gray-900">Job details</h2>
              <button
                onClick={() => setSelectedJob(null)}
                className="text-gray-500 hover:text-gray-700"
                aria-label="Close"
              >
                <X className="w-6 h-6" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="text-sm font-medium text-gray-700">Job ID</label>
                <p className="text-sm text-gray-900 font-mono">{selectedJob.id}</p>
              </div>

              <div>
                <label className="text-sm font-medium text-gray-700">Status</label>
                <div className="flex items-center gap-2 mt-1">
                  {getStatusIcon(selectedJob.status)}
                  <span className={getStatusBadge(selectedJob.status)}>{selectedJob.status}</span>
                </div>
              </div>

              <div>
                <label className="text-sm font-medium text-gray-700">Type</label>
                <p className="text-sm text-gray-900">{getJobTypeLabel(selectedJob.type)}</p>
              </div>

              <div>
                <label className="text-sm font-medium text-gray-700">Taxonomy</label>
                <p className="text-sm text-gray-900">{selectedJob.taxonomy}</p>
              </div>

              {selectedJob.type === 'labeling' && (
                <>
                  <div>
                    <label className="text-sm font-medium text-gray-700">Progress</label>
                    <div className="mt-1">
                      <div className="flex items-center gap-2 mb-1">
                        <div className="flex-1 bg-gray-200 h-2">
                          <div
                            className="bg-indigo-500 h-2 transition-all duration-300"
                            style={{ width: `${getProgress(selectedJob)}%` }}
                          />
                        </div>
                        <span className="text-sm text-gray-600">{getProgress(selectedJob)}%</span>
                      </div>
                      <p className="text-sm text-gray-600">
                        {selectedJob.processedSentences || 0} / {selectedJob.totalSentences || 0} records processed
                        {(selectedJob.failedSentences || 0) > 0 && (
                          <span className="text-red-600 ml-1">({selectedJob.failedSentences} failed)</span>
                        )}
                      </p>
                    </div>
                  </div>
                </>
              )}

              <div>
                <label className="text-sm font-medium text-gray-700">Created by</label>
                <p className="text-sm text-gray-900">
                  {selectedJob.createdBy ? selectedJob.createdBy.name || selectedJob.createdBy.email : '-'}
                </p>
              </div>

              <div>
                <label className="text-sm font-medium text-gray-700">Started</label>
                <p className="text-sm text-gray-900">{new Date(selectedJob.startedAt).toLocaleString()}</p>
              </div>

              {selectedJob.completedAt && (
                <div>
                  <label className="text-sm font-medium text-gray-700">Completed</label>
                  <p className="text-sm text-gray-900">{new Date(selectedJob.completedAt).toLocaleString()}</p>
                </div>
              )}

              {selectedJob.errorMessage && (
                <div>
                  <label className="text-sm font-medium text-gray-700">Error</label>
                  <p className="text-sm text-red-600 bg-red-50 p-3 rounded mt-1">{selectedJob.errorMessage}</p>
                </div>
              )}
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
