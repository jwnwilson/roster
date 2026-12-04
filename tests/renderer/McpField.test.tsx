import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { McpField } from '@/components/AgentFields'

describe('McpField', () => {
  test('is off by default and says built-in tools still ask', () => {
    render(<McpField on={false} onToggle={() => {}} supported autoApproveOn={false} />)

    expect(screen.getByRole('button', { name: 'Run MCP tools without asking' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText(/built-in tools such as edits still ask/i)).toBeInTheDocument()
  })

  test('reports a click so the form can flip the flag', async () => {
    const onToggle = vi.fn()
    render(<McpField on={false} onToggle={onToggle} supported autoApproveOn={false} />)

    await userEvent.click(screen.getByRole('button', { name: 'Run MCP tools without asking' }))

    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  test('is locked on and says so when run-tools-without-asking already covers it', async () => {
    const onToggle = vi.fn()
    render(<McpField on={false} onToggle={onToggle} supported autoApproveOn />)

    expect(screen.getByRole('button', { name: 'Run MCP tools without asking' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Run MCP tools without asking' }))
    expect(onToggle).not.toHaveBeenCalled()
    expect(screen.getByText(/already on/i)).toBeInTheDocument()
  })

  test('is not offered for a harness with no approval banner', () => {
    render(<McpField on={false} onToggle={() => {}} supported={false} autoApproveOn={false} />)

    expect(screen.queryByRole('button', { name: 'Run MCP tools without asking' })).toBeNull()
  })
})
