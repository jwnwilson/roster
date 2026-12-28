import { useState, type ReactNode } from 'react'
import { canCreate, validateCopyName, validateForkUrl } from '@shared/customise'
import type { Customisation } from '@shared/types'
import { Field, ScreenHeader, SectionLabel, TextInput } from '@/components/primitives'
import { messageFor } from '@/lib/errors'
import { useRoster } from '@/state/store'

/**
 * Copies of Roster the user can change (plan 1f098a).
 *
 * Three parts, in this order: the warning, which is always in view; the form
 * that creates a copy; and the copies already made. Nothing is cloned until
 * the user confirms here, and the main process refuses to clone without the
 * acknowledgement too.
 */
export function Customise() {
  const copies = useRoster((s) => s.customisations)
  const setCustomisations = useRoster((s) => s.setCustomisations)

  return (
    <div className="flex h-full flex-col">
      <ScreenHeader title="Customise">
        <span className="text-md text-dim">Copies of Roster you can change</span>
      </ScreenHeader>

      <div className="flex min-h-0 max-w-[640px] flex-1 flex-col gap-[28px] overflow-y-auto px-[18px] py-[20px]">
        <WarningPanel />
        <NewCopyForm
          onCreated={() => {
            void window.roster.customisations.list().then(setCustomisations)
          }}
        />
        <section className="flex flex-col gap-[12px]">
          <SectionLabel>Your copies</SectionLabel>
          {copies.length === 0 ? (
            <p className="m-0 text-md text-dim">No copies yet.</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-[10px] p-0">
              {copies.map((copy) => (
                <CopyRow key={copy.id} copy={copy} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}

function WarningPanel() {
  return (
    <section
      role="region"
      aria-labelledby="customise-warning-heading"
      className="flex flex-col gap-[10px] rounded-chip border border-amber-line bg-amber-surface px-[16px] py-[14px] text-md text-ink-3"
    >
      <h2 id="customise-warning-heading" className="m-0 text-lg font-semibold text-amber-text">
        Before you create a copy
      </h2>
      <p className="m-0">
        This creates a separate copy of Roster that you can change. It is not the official app.
      </p>
      <ul className="m-0 flex list-disc flex-col gap-[6px] pl-[18px]">
        <li>
          Your copy will not receive updates from official releases. Updates are turned off for it,
          and that cannot be undone for that copy. You can bring in upstream changes only through
          Sync from upstream, which you start yourself.
        </li>
        <li>
          You are responsible for maintaining your changes. Roster does not support modified copies.
        </li>
        <li>
          Agents can change the main process and the runners, so a broken change can stop the copy
          from starting. The official app is not affected.
        </li>
      </ul>
    </section>
  )
}

interface NewCopyFormProps {
  onCreated: () => void
}

function NewCopyForm({ onCreated }: NewCopyFormProps) {
  const [name, setName] = useState('')
  const [forkUrl, setForkUrl] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const nameHint = name.trim() === '' ? null : validateCopyName(name)
  const forkHint = validateForkUrl(forkUrl)
  const refusal = canCreate({ name, forkUrl: forkUrl.trim() || null, acknowledged })
  const disabled = refusal !== null || busy

  async function create() {
    setError(null)
    setBusy(true)
    try {
      await window.roster.customisations.create({
        name: name.trim(),
        forkUrl: forkUrl.trim() || null,
        acknowledged: true,
      })
      setName('')
      setForkUrl('')
      setAcknowledged(false)
      onCreated()
    } catch (cause) {
      setError(messageFor(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-[16px]">
      <SectionLabel>New copy</SectionLabel>

      <Field label="Name" caption={nameHint ?? 'Used for the folder and the branch customise/<name>.'}>
        <TextInput
          value={name}
          onChange={setName}
          placeholder="my-roster"
          ariaLabel="Copy name"
          className="w-full"
        />
      </Field>

      <Field label="Fork URL (optional)" caption={forkHint ?? 'Your fork on GitHub or elsewhere. You can add it later.'}>
        <TextInput
          value={forkUrl}
          onChange={setForkUrl}
          placeholder="https://github.com/you/roster.git"
          ariaLabel="Fork URL (optional)"
          className="w-full"
        />
      </Field>

      <label className="flex items-start gap-[10px] text-md text-ink-3">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          aria-label="I understand this copy will not receive official updates, and that I maintain my changes"
          className="mt-[3px]"
        />
        <span>
          I understand this copy will not receive official updates, and that I maintain my changes.
        </span>
      </label>

      <div className="flex items-center gap-[12px]">
        <button
          type="button"
          disabled={disabled}
          onClick={() => void create()}
          className={`rounded-chip border-0 px-[11px] py-[5px] font-ui text-md font-semibold text-white ${
            disabled ? 'cursor-not-allowed bg-card text-faint' : 'cursor-pointer bg-accent hover:bg-accent-hover'
          }`}
        >
          Create copy
        </button>
        {error ? (
          <span role="alert" className="text-md text-error">
            {error}
          </span>
        ) : null}
      </div>
    </section>
  )
}

interface CopyRowProps {
  copy: Customisation
}

function CopyRow({ copy }: CopyRowProps) {
  const [error, setError] = useState<string | null>(null)

  async function retry() {
    setError(null)
    try {
      await window.roster.customisations.retry(copy.id)
    } catch (cause) {
      setError(messageFor(cause))
    }
  }

  return (
    <li
      aria-label={copy.name}
      className="flex flex-col gap-[8px] rounded-chip border border-line bg-card px-[14px] py-[12px]"
    >
      <div className="flex items-center gap-[10px]">
        <span className="font-mono text-md font-semibold text-ink">{copy.name}</span>
        <StatusLabel copy={copy} />
        {copy.devPort !== null ? (
          <span className="ml-auto font-mono text-sm text-muted-2">:{copy.devPort}</span>
        ) : null}
      </div>

      <Detail label="Fork">{copy.forkUrl ?? 'None yet'}</Detail>
      <Detail label="Folder">{copy.path}</Detail>

      {copy.status === 'failed' && copy.lastError ? (
        <p className="m-0 whitespace-pre-wrap font-mono text-sm text-error">{copy.lastError}</p>
      ) : null}

      {copy.status === 'failed' ? (
        <div className="flex items-center gap-[10px]">
          <button
            type="button"
            onClick={() => void retry()}
            className="cursor-pointer rounded-chip border border-line-input bg-transparent px-[11px] py-[5px] font-ui text-md text-muted hover:border-line-hover"
          >
            Try again
          </button>
          {error ? (
            <span role="alert" className="text-md text-error">
              {error}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function StatusLabel({ copy }: { copy: Customisation }) {
  if (copy.status === 'provisioning') {
    return (
      <span className="text-sm text-amber-text">
        Provisioning{copy.step ? ` · ${copy.step}` : '…'}
      </span>
    )
  }
  if (copy.status === 'failed') return <span className="text-sm text-error">Failed</span>
  return <span className="text-sm text-done">Ready</span>
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-[10px] text-sm text-muted-2">
      <span className="w-[52px] flex-none">{label}</span>
      <span className="truncate font-mono">{children}</span>
    </div>
  )
}
