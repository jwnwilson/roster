import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'
import { requestConfirmation, requestFolder } from '@/platform/ask'

// Each question unmounts itself on the next tick; wait for it so one test's dialog
// is never found by the next.
afterEach(async () => {
  await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
})

const prompt = { message: 'Delete "Alpha"?', detail: 'Its tasks stay.', confirmLabel: 'Delete' }

describe('the confirmation question', () => {
  test('resolves true only for the affirmative button, and shows its wording', async () => {
    const answer = requestConfirmation(prompt)

    expect(await screen.findByRole('dialog', { name: 'Delete "Alpha"?' })).toBeInTheDocument()
    expect(screen.getByText('Its tasks stay.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await expect(answer).resolves.toBe(true)
  })

  test('resolves false on Cancel and leaves nothing mounted', async () => {
    const answer = requestConfirmation(prompt)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    await expect(answer).resolves.toBe(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  test('Escape is a dismissal, which changes nothing', async () => {
    const answer = requestConfirmation(prompt)
    await screen.findByRole('dialog')

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })

    await expect(answer).resolves.toBe(false)
  })
})

describe('the folder question', () => {
  test('resolves the typed path, trimmed', async () => {
    const answer = requestFolder('/work')
    const field = await screen.findByLabelText('Folder path')
    expect(field).toHaveValue('/work')

    fireEvent.change(field, { target: { value: '  /work/api  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use this folder' }))

    await expect(answer).resolves.toBe('/work/api')
  })

  test('a blank path is not a folder, and Cancel gives none', async () => {
    const answer = requestFolder()
    fireEvent.change(await screen.findByLabelText('Folder path'), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use this folder' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await expect(answer).resolves.toBeNull()
  })
})
