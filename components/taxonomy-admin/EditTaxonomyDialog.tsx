'use client'

import { useState } from 'react'
import Modal from '@/components/Modal'
import { useLLMOffered } from '@/components/WorkspaceProvider'
import { formatImportErrors, type RowError } from '@/lib/taxonomy-admin'
import { fetchJson, HttpError } from '@/lib/query/fetch'
import { workspaceApi } from '@/lib/workspace/urls'
import FileChooser from './FileChooser'
import LevelNameInputs from './LevelNameInputs'
import type { Message, Taxonomy } from './types'
import { X } from 'lucide-react'
import { buttonClass, dialogPanelClass } from '@/components/ui/styles'

/**
 * Edits a taxonomy's description and level names, and optionally replaces
 * all its nodes from a CSV file. Replacing nodes that labels still use needs
 * a confirmation (409 ORPHANED_LABELS, then again with confirmOrphans).
 * Results go to the page's message line, as before the split.
 */
export default function EditTaxonomyDialog({
  taxonomy,
  onClose,
  onSaved,
  onMessage
}: {
  taxonomy: Taxonomy
  onClose: () => void
  onSaved: (message: string) => void
  onMessage: (message: Message | null) => void
}) {
  const llmOffered = useLLMOffered()
  const [description, setDescription] = useState(taxonomy.description || '')
  const [aiSubject, setAiSubject] = useState(taxonomy.aiSubject || '')
  const [maxDepth, setMaxDepth] = useState(taxonomy.maxDepth)
  const [levelNames, setLevelNames] = useState<Record<string, string>>(taxonomy.levelNames || {})
  const [file, setFile] = useState<File | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [orphanWarning, setOrphanWarning] = useState<string | null>(null)

  async function handleEdit(confirmOrphans = false) {
    setSubmitting(true)
    onMessage(null)
    try {
      const body = new FormData()
      body.append('description', description)
      body.append('aiSubject', aiSubject)
      body.append('levelNames', JSON.stringify(levelNames))
      if (file) body.append('file', file)
      if (confirmOrphans) body.append('confirmOrphans', 'true')

      const data = await fetchJson<{ nodesReplaced: number }>(workspaceApi(`/taxonomies/${taxonomy.key}`), {
        method: 'PUT',
        body
      })
      const nodesMsg = data.nodesReplaced > 0 ? ` and replaced ${data.nodesReplaced} nodes` : ''
      onSaved(`Successfully updated taxonomy "${taxonomy.key}"${nodesMsg}!`)
    } catch (caught) {
      const data = caught instanceof HttpError ? (caught.body as { code?: string; errors?: RowError[] } | null) : null
      const message = caught instanceof Error ? caught.message : 'Failed to update taxonomy'
      // The new file drops codes that existing labels use: replace only if the admin agrees.
      if (caught instanceof HttpError && caught.status === 409 && data?.code === 'ORPHANED_LABELS') {
        setOrphanWarning(message)
        return
      }
      onMessage({ type: 'error', text: formatImportErrors(message, data?.errors) })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal label={`Edit taxonomy ${taxonomy.key}`} onClose={onClose}>
      <div className={`${dialogPanelClass} max-w-2xl w-full max-h-[90vh] overflow-y-auto`}>
        <div className="sticky top-0 bg-white border-b border-gray-200 px-6 py-4 flex items-center justify-between">
          <h2 className="text-xl font-semibold text-gray-900">Edit taxonomy {taxonomy.key}</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-900" aria-label="Close">
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          <div>
            <label htmlFor="edit-taxonomy-key" className="block text-sm font-medium text-gray-600 mb-2">
              Key (cannot be changed)
            </label>
            <input
              id="edit-taxonomy-key"
              type="text"
              value={taxonomy.key}
              disabled
              className="w-full px-3 py-2 border border-gray-500 rounded-lg bg-gray-100 text-gray-600 cursor-not-allowed"
            />
          </div>

          <div>
            <label htmlFor="edit-taxonomy-description" className="block text-sm font-medium text-gray-700 mb-2">
              Description
            </label>
            <textarea
              id="edit-taxonomy-description"
              value={description}
              onChange={e => setDescription(e.target.value)}
              rows={3}
              className="w-full px-3 py-2 border border-gray-500 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 text-gray-900"
            />
          </div>

          {llmOffered && (
            <div>
              <label htmlFor="edit-taxonomy-ai-subject" className="block text-sm font-medium text-gray-700 mb-2">
                What is classified (optional)
              </label>
              <input
                id="edit-taxonomy-ai-subject"
                value={aiSubject}
                onChange={e => setAiSubject(e.target.value)}
                maxLength={300}
                placeholder="the occupation of the person described"
                aria-describedby="edit-taxonomy-ai-subject-help"
                className="w-full px-3 py-2 border border-gray-500 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 text-gray-900"
              />
              <p id="edit-taxonomy-ai-subject-help" className="text-xs text-gray-600 mt-1">
                Tells LLM suggestions what the records are classified by.
              </p>
            </div>
          )}

          <div>
            <label htmlFor="edit-taxonomy-depth" className="block text-sm font-medium text-gray-700 mb-2">
              Maximum Depth (current: {taxonomy.maxDepth})
            </label>
            <select
              id="edit-taxonomy-depth"
              value={maxDepth}
              onChange={e => setMaxDepth(parseInt(e.target.value))}
              className="w-full px-3 py-2 border border-gray-500 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 text-gray-900"
            >
              {[1, 2, 3, 4, 5].map(d => (
                <option key={d} value={d}>
                  {d} level{d > 1 ? 's' : ''}
                </option>
              ))}
            </select>
          </div>

          <div>
            <p className="block text-sm font-medium text-gray-700 mb-2">Level names</p>
            <LevelNameInputs depth={maxDepth} levelNames={levelNames} onChange={setLevelNames} />
          </div>

          <div className="bg-orange-50 border border-orange-200 rounded-lg p-4">
            <h3 className="text-sm font-semibold text-orange-800 mb-2">Update nodes (optional)</h3>
            <div className="mb-2">
              <FileChooser id="edit-file-input" file={file} onChange={setFile} />
            </div>
            <p className="text-xs text-orange-800">This replaces all existing nodes with the uploaded CSV.</p>
          </div>
        </div>

        <div className="sticky bottom-0 bg-gray-50 px-6 py-4 flex justify-end gap-3 border-t border-gray-200">
          <button onClick={onClose} disabled={submitting} className={buttonClass('secondary')}>
            Cancel
          </button>
          <button onClick={() => handleEdit()} disabled={submitting} className={buttonClass('primary')}>
            {submitting ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </div>
      {orphanWarning && (
        <Modal
          label="Replace taxonomy"
          onClose={() => {
            if (!submitting) setOrphanWarning(null)
          }}
        >
          <div className={`${dialogPanelClass} max-w-md space-y-4 p-6`}>
            <h2 className="text-lg font-semibold">Replace taxonomy?</h2>
            <p className="text-sm text-gray-700">{orphanWarning}</p>
            <div className="flex justify-end gap-2">
              <button className={buttonClass('secondary')} disabled={submitting} onClick={() => setOrphanWarning(null)}>
                Go back
              </button>
              <button
                className={buttonClass('danger')}
                disabled={submitting}
                onClick={() => {
                  setOrphanWarning(null)
                  void handleEdit(true)
                }}
              >
                Replace taxonomy
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  )
}
