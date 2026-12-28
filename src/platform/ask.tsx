import { useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { GhostButton, Modal, PrimaryButton } from '@/components/primitives'
import type { ConfirmationPrompt } from './webApi'

/**
 * Mounts one question on its own root above the app and resolves with the
 * person's answer. Each question has its own root, so two can be open at once
 * and neither disturbs the app's tree. Escape answers with the fallback.
 */
function ask<T>(render: (done: (value: T) => void) => ReactNode): Promise<T> {
  return new Promise<T>((resolve) => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    let answered = false
    const done = (value: T): void => {
      if (answered) return
      answered = true
      resolve(value)
      // Unmounted after the click that answered it has finished.
      setTimeout(() => {
        root.unmount()
        container.remove()
      }, 0)
    }
    root.render(render(done))
  })
}

/** The browser's stand-in for a native confirmation sheet. Cancel is the default. */
export function requestConfirmation(prompt: ConfirmationPrompt): Promise<boolean> {
  return ask<boolean>((done) => (
    <Modal
      label={prompt.message}
      onClose={() => done(false)}
      maxWidth={440}
      header={<h2 className="m-0 text-xl font-semibold tracking-[-0.01em]">{prompt.message}</h2>}
      footer={
        <>
          <GhostButton onClick={() => done(false)}>Cancel</GhostButton>
          <PrimaryButton onClick={() => done(true)}>{prompt.confirmLabel}</PrimaryButton>
        </>
      }
    >
      <p className="m-0 text-md leading-[1.55] text-muted">{prompt.detail}</p>
    </Modal>
  ))
}

/**
 * The browser's stand-in for the native folder picker. It asks for the path
 * on the machine Roster runs on, since a browser cannot pick one. Resolves
 * null when cancelled or left blank, as the picker does.
 */
export function requestFolder(current?: string): Promise<string | null> {
  return ask<string | null>((done) => <FolderQuestion initial={current ?? ''} done={done} />)
}

function FolderQuestion({ initial, done }: { initial: string; done: (value: string | null) => void }) {
  const [path, setPath] = useState(initial)
  const trimmed = path.trim()
  const submit = (): void => {
    if (trimmed !== '') done(trimmed)
  }
  return (
    <Modal
      label="Choose a folder"
      onClose={() => done(null)}
      maxWidth={520}
      header={<h2 className="m-0 text-xl font-semibold tracking-[-0.01em]">Choose a folder</h2>}
      footer={
        <>
          <GhostButton onClick={() => done(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={submit}>Use this folder</PrimaryButton>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        className="flex flex-col gap-[10px]"
      >
        <p className="m-0 text-md leading-[1.55] text-muted">
          The path is on the machine that runs Roster, not on this computer.
        </p>
        <input
          aria-label="Folder path"
          autoFocus
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="/path/to/folder"
          className="rounded-field border border-line-card bg-card px-[12px] py-[9px] font-mono text-lg text-ink"
        />
      </form>
    </Modal>
  )
}
