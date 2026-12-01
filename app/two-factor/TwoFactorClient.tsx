'use client'

import { useState } from 'react'
import Link from 'next/link'
import { renderSVG } from 'uqr'
import AuthCard from '@/components/AuthCard'
import { buttonClass } from '@/components/ui/styles'
import { authClient, signOut } from '@/lib/auth-client'

type Props = {
  /** Two-factor sign-in is already on for this account. */
  enabled: boolean
  /** An admin who may not continue without it. */
  required: boolean
  email: string
}

type Step =
  | { kind: 'password' }
  | { kind: 'scan'; totpURI: string; backupCodes: string[] }
  | { kind: 'codes'; backupCodes: string[] }

const inputClass =
  'w-full px-3 py-2 border border-gray-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 text-gray-900'

/** The authenticator secret in an otpauth:// URI, for typing it in by hand. */
function secretOf(totpURI: string) {
  try {
    return new URL(totpURI).searchParams.get('secret') ?? ''
  } catch {
    return ''
  }
}

function errorMessage(error: { status?: number; message?: string }, fallback: string) {
  if (error.status === 429) return 'Too many attempts. Please wait a moment and try again.'
  return error.message || fallback
}

export default function TwoFactorClient({ enabled, required, email }: Props) {
  const [step, setStep] = useState<Step>({ kind: 'password' })
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const start = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setBusy(true)
    const { data, error: failed } = enabled
      ? await authClient.twoFactor.generateBackupCodes({ password })
      : await authClient.twoFactor.enable({ password })
    setBusy(false)
    setPassword('')
    if (failed || !data) {
      setError(errorMessage(failed ?? {}, 'Could not continue. Check your password.'))
      return
    }
    if ('totpURI' in data) {
      setStep({ kind: 'scan', totpURI: data.totpURI, backupCodes: data.backupCodes })
    } else if ('backupCodes' in data) {
      setStep({ kind: 'codes', backupCodes: data.backupCodes })
    }
  }

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (step.kind !== 'scan') return
    setError('')
    setBusy(true)
    const { error: failed } = await authClient.twoFactor.verifyTotp({ code: code.trim() })
    setBusy(false)
    if (failed) {
      setError(errorMessage(failed, 'That code is not valid. Try the current code from your app.'))
      return
    }
    setCode('')
    setStep({ kind: 'codes', backupCodes: step.backupCodes })
  }

  const leave = async () => {
    await signOut()
    window.location.replace('/login')
  }

  const feedback = error && (
    <p role="alert" className="mb-4 border-l-2 border-red-600 bg-red-50 px-3 py-2 text-sm text-red-800">
      {error}
    </p>
  )

  if (step.kind === 'codes') {
    return (
      <AuthCard title="Save your backup codes" subtitle="Each code signs you in once if you lose your authenticator">
        <ul
          aria-label="Backup codes"
          className="mb-4 grid grid-cols-2 gap-2 border border-gray-200 bg-gray-50 p-4 font-mono text-sm text-gray-900"
        >
          {step.backupCodes.map(backupCode => (
            <li key={backupCode}>{backupCode}</li>
          ))}
        </ul>
        <p className="mb-6 text-sm text-gray-600">
          Store them in your password manager or another safe place. They are shown only now; earlier codes no longer
          work.
        </p>
        <div className="flex flex-col gap-2">
          <button
            type="button"
            className={buttonClass('secondary', 'md', 'w-full')}
            onClick={() => void navigator.clipboard?.writeText(step.backupCodes.join('\n'))}
          >
            Copy codes
          </button>
          {/* A full load: the server now sees two-factor sign-in as on. */}
          <button
            type="button"
            className={buttonClass('primary', 'md', 'w-full')}
            onClick={() => window.location.replace('/')}
          >
            I have saved my codes
          </button>
        </div>
      </AuthCard>
    )
  }

  if (step.kind === 'scan') {
    const qr = `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(step.totpURI))}`
    return (
      <AuthCard
        title="Scan the code"
        subtitle="Use an authenticator app such as 1Password, Aegis or Google Authenticator"
      >
        {feedback}
        {/* eslint-disable-next-line @next/next/no-img-element -- a generated data URL */}
        <img src={qr} alt="QR code for your authenticator app" width={200} height={200} className="mx-auto mb-4" />
        <p className="mb-1 text-sm text-gray-700">Or enter this key in the app:</p>
        <p className="mb-6 break-all border border-gray-200 bg-gray-50 px-3 py-2 font-mono text-sm text-gray-900">
          {secretOf(step.totpURI)}
        </p>
        <form onSubmit={confirm} className="space-y-4">
          <div>
            <label htmlFor="code" className="mb-1 block text-sm font-medium text-gray-700">
              Code from the app
            </label>
            <input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]*"
              maxLength={7}
              required
              autoFocus
              value={code}
              onChange={e => setCode(e.target.value)}
              className={inputClass}
            />
          </div>
          <button type="submit" disabled={busy} className={buttonClass('primary', 'md', 'w-full')}>
            {busy ? 'Checking…' : 'Turn on two-factor sign-in'}
          </button>
        </form>
      </AuthCard>
    )
  }

  return (
    <AuthCard
      title={enabled ? 'Two-factor sign-in' : 'Set up two-factor sign-in'}
      subtitle={
        enabled
          ? `On for ${email}. You enter a code from your authenticator app at every sign-in.`
          : required
            ? 'Administrators enter a code from an authenticator app at every sign-in. Set it up to continue.'
            : 'Enter a code from an authenticator app at every sign-in.'
      }
    >
      {feedback}
      <form onSubmit={start} className="space-y-4">
        {enabled && (
          <p className="text-sm text-gray-600">
            Create new backup codes if you have used or lost yours. The old ones stop working.
          </p>
        )}
        <div>
          <label htmlFor="password" className="mb-1 block text-sm font-medium text-gray-700">
            Confirm your password
          </label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={e => setPassword(e.target.value)}
            className={inputClass}
          />
        </div>
        <button type="submit" disabled={busy} className={buttonClass('primary', 'md', 'w-full')}>
          {busy ? 'Checking…' : enabled ? 'Create new backup codes' : 'Continue'}
        </button>
      </form>
      <p className="mt-6 text-center text-sm">
        {enabled || !required ? (
          <Link href="/" className="text-indigo-700 hover:underline">
            Back to classiflow
          </Link>
        ) : (
          <button type="button" onClick={() => void leave()} className="text-indigo-700 hover:underline">
            Sign out
          </button>
        )}
      </p>
    </AuthCard>
  )
}
