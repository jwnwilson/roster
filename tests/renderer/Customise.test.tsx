import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { App } from '@/App'
import { Customise } from '@/screens/Customise'
import { Sidebar } from '@/components/Sidebar'
import { useRoster } from '@/state/store'
import { aCopy } from './factories'
import { installRosterApi } from './rosterApi'

vi.mock('@/terminal/TerminalPane', () => ({
  TerminalPane: () => <div data-testid="terminal-pane" />,
}))

const INITIAL = useRoster.getState()

beforeEach(() => {
  useRoster.setState(INITIAL, true)
  installRosterApi()
})

function nameBox() {
  return screen.getByRole('textbox', { name: 'Copy name' })
}

function createButton() {
  return screen.getByRole('button', { name: 'Create copy' })
}

function acknowledge() {
  return screen.getByRole('checkbox', { name: /will not receive official updates/i })
}

describe('Customise — warning panel', () => {
  test('says what a copy is and what it gives up, before the form', () => {
    render(<Customise />)

    const panel = screen.getByRole('region', { name: 'Before you create a copy' })
    expect(within(panel).getByText(/separate copy of Roster/i)).toBeInTheDocument()
    expect(within(panel).getByText(/will not receive updates/i)).toBeInTheDocument()
    expect(within(panel).getByText(/responsible for maintaining your changes/i)).toBeInTheDocument()
    expect(within(panel).getByText(/broken change can stop the copy from starting/i)).toBeInTheDocument()
    expect(within(panel).getByText(/official app is not affected/i)).toBeInTheDocument()
  })
})

describe('Customise — consent gate', () => {
  test('Create copy stays disabled until the name is filled in and the box is ticked', async () => {
    render(<Customise />)
    const user = userEvent.setup()

    expect(createButton()).toBeDisabled()

    await user.type(nameBox(), 'my-roster')
    expect(createButton()).toBeDisabled()

    await user.click(acknowledge())
    expect(createButton()).toBeEnabled()
  })

  test('the box alone, with no name, keeps it disabled', async () => {
    render(<Customise />)
    await userEvent.setup().click(acknowledge())

    expect(createButton()).toBeDisabled()
  })

  test('a fork URL that is not a git address keeps it disabled and says why', async () => {
    render(<Customise />)
    const user = userEvent.setup()
    await user.type(nameBox(), 'my-roster')
    await user.click(acknowledge())

    await user.type(screen.getByRole('textbox', { name: 'Fork URL (optional)' }), 'nope')

    expect(createButton()).toBeDisabled()
    expect(screen.getByText(/fork URL must be/i)).toBeInTheDocument()
  })

  test('a name that will not make a branch says why, and keeps it disabled', async () => {
    render(<Customise />)
    const user = userEvent.setup()
    await user.type(nameBox(), 'My Copy')
    await user.click(acknowledge())

    expect(createButton()).toBeDisabled()
    expect(screen.getByText(/lowercase letters, numbers and hyphens/i)).toBeInTheDocument()
  })
})

describe('Customise — creating a copy', () => {
  test('sends the name, the fork and the acknowledgement, then clears the form', async () => {
    const create = vi.fn().mockResolvedValue(aCopy({ status: 'provisioning' }))
    installRosterApi({ customisations: { create, list: vi.fn().mockResolvedValue([]) } })
    render(<Customise />)
    const user = userEvent.setup()

    await user.type(nameBox(), 'my-roster')
    await user.type(screen.getByRole('textbox', { name: 'Fork URL (optional)' }), 'https://github.com/me/roster.git')
    await user.click(acknowledge())
    await user.click(createButton())

    expect(create).toHaveBeenCalledWith({
      name: 'my-roster',
      forkUrl: 'https://github.com/me/roster.git',
      acknowledged: true,
    })
    await waitFor(() => expect(nameBox()).toHaveValue(''))
  })

  test('a refusal from main is shown, not swallowed', async () => {
    const create = vi.fn().mockRejectedValue(new Error('Error invoking remote method: a copy named "my-roster" already exists'))
    installRosterApi({ customisations: { create, list: vi.fn().mockResolvedValue([]) } })
    render(<Customise />)
    const user = userEvent.setup()
    await user.type(nameBox(), 'my-roster')
    await user.click(acknowledge())

    await user.click(createButton())

    expect(await screen.findByRole('alert')).toHaveTextContent('a copy named "my-roster" already exists')
  })
})

describe('Customise — your copies', () => {
  test('says so when there are none', () => {
    render(<Customise />)
    expect(screen.getByText('No copies yet.')).toBeInTheDocument()
  })

  test('lists each copy with its status, dev port and fork', () => {
    useRoster.setState({
      customisations: [
        aCopy({ id: 'a', name: 'alpha', devPort: 5180, forkUrl: 'https://github.com/me/roster.git' }),
        aCopy({ id: 'b', name: 'beta', devPort: null, status: 'provisioning', step: 'Installing dependencies' }),
      ],
    })
    render(<Customise />)

    const alpha = screen.getByRole('listitem', { name: /alpha/ })
    expect(within(alpha).getByText('Ready')).toBeInTheDocument()
    expect(within(alpha).getByText(':5180')).toBeInTheDocument()
    expect(within(alpha).getByText('https://github.com/me/roster.git')).toBeInTheDocument()

    const beta = screen.getByRole('listitem', { name: /beta/ })
    expect(within(beta).getByText(/Installing dependencies/)).toBeInTheDocument()
  })

  test('a failed copy shows its error and can be tried again', async () => {
    const retry = vi.fn().mockResolvedValue(aCopy({ status: 'provisioning' }))
    installRosterApi({ customisations: { retry, list: vi.fn().mockResolvedValue([]) } })
    useRoster.setState({
      customisations: [aCopy({ id: 'f', name: 'broken', status: 'failed', lastError: 'npm ERR! offline' })],
    })
    render(<Customise />)

    const row = screen.getByRole('listitem', { name: /broken/ })
    expect(within(row).getByText('npm ERR! offline')).toBeInTheDocument()
    await userEvent.setup().click(within(row).getByRole('button', { name: 'Try again' }))

    expect(retry).toHaveBeenCalledWith('f')
  })
})

describe('Customise — navigation', () => {
  test('the Customise row sits directly below Spend, and shows the number of copies', () => {
    useRoster.setState({ customisations: [aCopy(), aCopy({ id: 'x', name: 'other' })] })
    render(<Sidebar />)

    const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '')
    const spend = labels.findIndex((t) => t.startsWith('Spend'))
    expect(labels[spend + 1]).toMatch(/^Customise/)
    expect(screen.getByRole('button', { name: /Customise/ })).toHaveTextContent('2')
  })

  test('clicking the row opens the Customise screen from any other screen', async () => {
    useRoster.setState({ screen: 'skills' })
    render(<App />)

    await userEvent.setup().click(await screen.findByRole('button', { name: /Customise/ }))

    expect(useRoster.getState().screen).toBe('customise')
    expect(await screen.findByRole('heading', { name: 'Customise' })).toBeInTheDocument()
  })

  test('the copies are loaded at startup and kept up to date', async () => {
    const onChanged = vi.fn().mockReturnValue(() => {})
    installRosterApi({
      customisations: { list: vi.fn().mockResolvedValue([aCopy()]), onChanged },
    })
    render(<App />)

    await waitFor(() => expect(useRoster.getState().customisations).toHaveLength(1))
    expect(onChanged).toHaveBeenCalled()
  })
})
