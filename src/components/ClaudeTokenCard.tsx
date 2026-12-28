import { useState } from 'react'
import { messageFor } from '@/lib/errors'
import { useRoster } from '@/state/store'
import { Field, PrimaryButton } from './primitives'

/**
 * Paste box for the Claude token from `claude setup-token`. Shown only when
 * Claude is installed but not signed in to Roster. The token is saved encrypted
 * by the OS and never shown again; the runners are re-read so the agent picker
 * updates straight away.
 */
export function ClaudeTokenCard() {
  const runners = useRoster((s) => s.runners)
  const claude = runners.find((runner) => runner.id === 'claude')
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  if (claude === undefined || !claude.installed || claude.ready) return null

  async function save() {
    if (token.trim() === '' || saving) return
    setSaving(true)
    setError(null)
    try {
      await window.roster.claudeToken.save(token)
      useRoster.setState({ runners: await window.roster.runners.list() })
      setToken('')
    } catch (err) {
      setError(messageFor(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Field
      label="Claude sign-in"
      caption="Run `claude setup-token` in a terminal and paste the token here. Roster keeps it encrypted and passes it to Claude Code on each run."
    >
      <div className="flex items-center gap-[8px]">
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Paste token"
          aria-label="Claude token"
          autoComplete="off"
          className="flex-1 rounded-chip border border-line-input bg-card px-[10px] py-[5px] font-mono text-md text-ink outline-none placeholder:text-faint focus:border-accent-line focus:bg-accent-surface-2"
        />
        <PrimaryButton onClick={() => void save()}>{saving ? 'Saving…' : 'Save token'}</PrimaryButton>
      </div>
      {error === null ? null : <p className="m-0 text-sm text-error">{error}</p>}
    </Field>
  )
}
