'use client'

import { useState } from 'react'
import ConfirmDialog from '@/components/ConfirmDialog'
import { buttonClass } from '@/components/ui/styles'
import { formatRelativeTime } from '@/lib/utils'

export type LLMSettings = {
  offered: boolean
  available: boolean
  reason: string | null
  reasonMessage: string | null
  allowedByEndpoint: boolean
  key: { id: string; version: number; provider: string; last4: string; createdAt: string } | null
  defaultMethod: 'engine' | 'llm'
  backend: string
  backends: Array<{ name: string; label: string; provider: string }>
  providers: Array<{ name: string; label: string }>
}

type Call = (path: string, method: string, body?: unknown, success?: string) => Promise<boolean>

const inputClass =
  'px-3 py-2 border border-gray-500 rounded-lg text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500'

/**
 * How AI suggestions are made by default: Taxomind's trained model, or an LLM
 * on the workspace's own provider key (docs/taxomind-llm-methods.md). The key
 * is write-only: sent once, stored encrypted, shown only by its last four
 * characters. Hidden unless the deployment offers LLM methods.
 */
export default function SuggestionMethodPanel({
  llm,
  busy,
  readOnly,
  call
}: {
  llm: LLMSettings
  busy: boolean
  readOnly: boolean
  call: Call
}) {
  const [provider, setProvider] = useState(llm.providers[0]?.name ?? 'anthropic')
  const [key, setKey] = useState('')
  const [removing, setRemoving] = useState(false)
  if (!llm.offered) return null

  const providerLabel = (name: string) => llm.providers.find(p => p.name === name)?.label ?? name
  const saveKey = async (e: React.FormEvent) => {
    e.preventDefault()
    const saved = await call(
      '/ai-settings/llm-key',
      'POST',
      { provider, key },
      'LLM key saved. Running jobs finish with the previous one.'
    )
    if (saved) setKey('')
  }

  return (
    <section className="p-6 rounded-lg bg-white border border-gray-200">
      {removing && (
        <ConfirmDialog
          title="Remove the LLM key?"
          text="New LLM runs stop and the default method goes back to the trained model. The key cannot be shown again; to use LLM later you need to enter one."
          action="Remove key"
          onCancel={() => setRemoving(false)}
          onConfirm={() => {
            setRemoving(false)
            void call('/ai-settings/llm-key', 'DELETE', undefined, 'LLM key removed.')
          }}
        />
      )}
      <h2 className="text-lg font-semibold text-gray-900">Suggestion method</h2>
      <p className="mt-1 text-sm text-gray-600">
        The method new AI labeling runs use unless another is chosen for a run. Suggestions already made keep the method
        that made them.
      </p>
      {llm.reasonMessage && llm.reason !== 'llm_key_missing' && (
        <p role="status" className="mt-3 p-3 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-900">
          {llm.reasonMessage}
        </p>
      )}

      <fieldset className="mt-4 space-y-3" disabled={busy || readOnly}>
        <legend className="text-sm font-medium text-gray-700">Default method</legend>
        <label className="flex items-start gap-2 text-sm text-gray-900">
          <input
            type="radio"
            name="ai-default-method"
            className="mt-1"
            checked={llm.defaultMethod === 'engine'}
            onChange={() => void call('/ai-settings', 'PUT', { defaultMethod: 'engine' }, 'Default method saved.')}
          />
          <span>
            Trained model
            <span className="block text-gray-600">Learns from your labels. Runs on the AI service.</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm text-gray-900">
          <input
            type="radio"
            name="ai-default-method"
            className="mt-1"
            checked={llm.defaultMethod === 'llm'}
            disabled={!llm.available && llm.defaultMethod !== 'llm'}
            onChange={() => void call('/ai-settings', 'PUT', { defaultMethod: 'llm' }, 'Default method saved.')}
          />
          <span>
            LLM
            <span className="block text-gray-600">
              Chooses among the closest taxonomy paths; does not learn from labels. Uses your own provider key.
            </span>
          </span>
        </label>
      </fieldset>

      <div className="mt-4">
        <label htmlFor="ai-llm-backend" className="block text-sm font-medium text-gray-700 mb-1">
          LLM model
        </label>
        <select
          id="ai-llm-backend"
          value={llm.backend}
          disabled={busy || readOnly}
          onChange={e => void call('/ai-settings', 'PUT', { llmBackend: e.target.value }, 'LLM model saved.')}
          className={`w-64 ${inputClass}`}
        >
          {llm.backends.map(b => (
            <option key={b.name} value={b.name}>
              {b.label}
            </option>
          ))}
        </select>
      </div>

      <div className="mt-6">
        <h3 className="text-sm font-semibold text-gray-900">LLM provider key</h3>
        {llm.key ? (
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm text-gray-900">
            <span>
              {providerLabel(llm.key.provider)} key ending <code>{llm.key.last4}</code>, saved{' '}
              {formatRelativeTime(llm.key.createdAt)}
            </span>
            <button
              type="button"
              disabled={busy || readOnly}
              onClick={() => setRemoving(true)}
              className={buttonClass('secondary')}
            >
              Remove key
            </button>
          </div>
        ) : (
          <p className="mt-2 text-sm text-gray-600">No key yet. LLM runs need one.</p>
        )}
        <p className="mt-2 text-sm text-gray-600">
          With the LLM method, the text of each record is sent to the provider, and the calls are billed to this key.
        </p>

        <form onSubmit={saveKey} className="mt-4 flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="ai-llm-provider" className="block text-sm font-medium text-gray-700 mb-1">
              Provider
            </label>
            <select
              id="ai-llm-provider"
              value={provider}
              onChange={e => setProvider(e.target.value)}
              disabled={busy || readOnly}
              className={inputClass}
            >
              {llm.providers.map(p => (
                <option key={p.name} value={p.name}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex-1 min-w-64">
            <label htmlFor="ai-llm-key" className="block text-sm font-medium text-gray-700 mb-1">
              {llm.key ? 'Replace the key' : 'API key'}
            </label>
            <input
              id="ai-llm-key"
              type="password"
              autoComplete="off"
              required
              value={key}
              onChange={e => setKey(e.target.value)}
              disabled={busy || readOnly}
              className={`w-full ${inputClass}`}
            />
          </div>
          <button type="submit" disabled={busy || readOnly || !key} className={buttonClass('primary')}>
            Save key
          </button>
        </form>
      </div>
    </section>
  )
}
