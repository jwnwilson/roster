import { useRef, useState, type KeyboardEvent } from 'react'
import { SESSION_NAME_MAX_LENGTH, normalizeSessionName } from '@shared/sessions'
import type { Session } from '@shared/types'
import { messageFor } from '@/lib/errors'
import { useRoster } from '@/state/store'

interface SessionNameInputProps {
  session: Session
}

/**
 * The inline name box that replaces a session's tab label while it is open.
 *
 * It lives in the tab strip, not the rail: a session is named where it is
 * shown. The tab opens it on a second click (the first selects the tab), and
 * the nudge opens it on a session that has just been created.
 *
 * Enter saves, Escape abandons the edit, and clicking away saves what was
 * typed. An empty name is never written; the session stays unnamed and
 * labelled by its title. A failed write leaves the box open with the reason.
 *
 * Mount it with `key={session.id}` so each session starts a fresh draft.
 */
export function SessionNameInput({ session }: SessionNameInputProps) {
  const focusOnOpen = useRoster((s) => s.namingFocus)
  const setNamingSession = useRoster((s) => s.setNamingSession)
  const replaceSession = useRoster((s) => s.replaceSession)

  const [draft, setDraft] = useState(session.name ?? '')
  const [error, setError] = useState<string | null>(null)
  // Enter saves and closes, which pulls the focused input out of the tree —
  // and that fires blur, which would save the same name a second time.
  const saving = useRef(false)

  function close(): void {
    setError(null)
    setNamingSession(null)
  }

  async function save(): Promise<void> {
    if (saving.current) return

    const next = normalizeSessionName(draft)
    // Nothing to write when the name has not changed — and a box closed
    // empty on an unnamed session is exactly that case, so walking away
    // costs nothing.
    if (next === normalizeSessionName(session.name)) {
      close()
      return
    }

    saving.current = true
    try {
      const updated = await window.roster.sessions.setName(session.id, next)
      replaceSession(updated)
      close()
    } catch (cause) {
      // Left open, showing why: closing would leave the tab claiming a name
      // the database never took.
      saving.current = false
      setError(messageFor(cause))
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      void save()
    }
    if (event.key === 'Escape') {
      // The edit is abandoned, not saved: Escape here must not also reach
      // anything behind the tab strip.
      event.stopPropagation()
      setDraft(session.name ?? '')
      close()
    }
  }

  return (
    <span className="flex items-center gap-[6px] py-[2px] pl-[11px]">
      <input
        type="text"
        autoFocus={focusOnOpen}
        aria-label="Session name"
        placeholder="Name this session"
        title="Enter to save, Escape to leave it as it was"
        maxLength={SESSION_NAME_MAX_LENGTH}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => void save()}
        className="w-[180px] rounded-chip border border-accent-line bg-accent-surface-2 px-[7px] py-[2px] font-ui text-md text-ink outline-none placeholder:text-faint"
      />
      {error === null ? null : <span className="text-xs text-error">{error}</span>}
    </span>
  )
}
