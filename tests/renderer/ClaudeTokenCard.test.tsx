import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { RunnerStatus } from '@shared/types'
import { ClaudeTokenCard } from '@/components/ClaudeTokenCard'
import { useRoster } from '@/state/store'
import { installRosterApi } from './rosterApi'

const INITIAL = useRoster.getState()

function claude(overrides: Partial<RunnerStatus> = {}): RunnerStatus {
  return {
    id: 'claude',
    installed: true,
    ready: false,
    auth: 'none',
    detail: 'not signed in',
    ...overrides,
  } as RunnerStatus
}

beforeEach(() => {
  useRoster.setState(INITIAL, true)
})

describe('ClaudeTokenCard', () => {
  test('shows nothing when Claude is already signed in', () => {
    const api = installRosterApi()
    useRoster.setState({ runners: [claude({ ready: true, auth: 'subscription' })] })

    const { container } = render(<ClaudeTokenCard />)

    expect(container).toBeEmptyDOMElement()
    expect(api.claudeToken.save).not.toHaveBeenCalled()
  })

  test('shows nothing when Claude is not installed', () => {
    installRosterApi()
    useRoster.setState({ runners: [claude({ installed: false })] })

    const { container } = render(<ClaudeTokenCard />)

    expect(container).toBeEmptyDOMElement()
  })

  test('saves a pasted token and hides itself once Claude is ready', async () => {
    const api = installRosterApi()
    useRoster.setState({ runners: [claude()] })
    api.runners.list = vi.fn().mockResolvedValue([claude({ ready: true, auth: 'subscription' })])
    const user = userEvent.setup()

    render(<ClaudeTokenCard />)
    await user.type(screen.getByLabelText('Claude token'), '  sk-ant-oat-example  ')
    await user.click(screen.getByRole('button', { name: 'Save token' }))

    await waitFor(() => expect(api.claudeToken.save).toHaveBeenCalledWith('  sk-ant-oat-example  '))
    // Once Claude reports ready, the card has nothing left to ask for.
    await waitFor(() => expect(screen.queryByLabelText('Claude token')).not.toBeInTheDocument())
  })

  test('masks the token while it is typed', () => {
    installRosterApi()
    useRoster.setState({ runners: [claude()] })

    render(<ClaudeTokenCard />)

    expect(screen.getByLabelText('Claude token')).toHaveAttribute('type', 'password')
  })

  test('shows the reason when saving fails and keeps the token for a retry', async () => {
    const api = installRosterApi()
    api.claudeToken.save = vi.fn().mockRejectedValue(new Error('OS encryption is unavailable'))
    useRoster.setState({ runners: [claude()] })
    const user = userEvent.setup()

    render(<ClaudeTokenCard />)
    await user.type(screen.getByLabelText('Claude token'), 'sk-ant-oat-example')
    await user.click(screen.getByRole('button', { name: 'Save token' }))

    expect(await screen.findByText(/OS encryption is unavailable/)).toBeInTheDocument()
    expect(screen.getByLabelText('Claude token')).toHaveValue('sk-ant-oat-example')
  })
})
