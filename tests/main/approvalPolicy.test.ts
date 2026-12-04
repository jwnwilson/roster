import { describe, expect, test } from 'vitest'
import { decideAutoApprove, isMcpTool } from '@main/runners/approvalPolicy'
import { piRunsWithoutAsking } from '@main/runners/pi/runner'
import { hasApprovalBanner } from '@shared/approvals'

const none = {}
const rosterTools = new Set<string>(['tasks_list'])

describe('decideAutoApprove', () => {
  test('recognises MCP tools by their mcp__ prefix', () => {
    expect(isMcpTool('mcp__github__create_issue')).toBe(true)
    expect(isMcpTool('bash')).toBe(false)
  })

  test('allMCP grant runs every MCP tool and nothing built-in', () => {
    const grants = { allowMcp: true }
    expect(decideAutoApprove('mcp__github__create_issue', {}, grants, 'bash')).toBe(true)
    expect(decideAutoApprove('mcp__notion__search', {}, grants, 'bash')).toBe(true)
    expect(decideAutoApprove('edit', { path: 'a.ts' }, grants, 'bash')).toBe(false)
    expect(decideAutoApprove('bash', { command: 'ls' }, grants, 'bash')).toBe(false)
  })

  test('MCP grant does not cover shell, and shell grant does not cover MCP', () => {
    expect(decideAutoApprove('bash', { command: 'ls' }, { allowShell: true }, 'bash')).toBe(true)
    expect(decideAutoApprove('mcp__github__x', {}, { allowShell: true }, 'bash')).toBe(false)
  })

  test('uses the harness shell name: Bash on Claude, bash on Pi', () => {
    expect(decideAutoApprove('Bash', { command: 'ls' }, { allowShell: true }, 'Bash')).toBe(true)
    expect(decideAutoApprove('bash', { command: 'ls' }, { allowShell: true }, 'Bash')).toBe(false)
  })

  test('auto approve runs everything except questions and plan review', () => {
    const grants = { autoApprove: true }
    expect(decideAutoApprove('edit', { path: 'a.ts' }, grants, 'bash')).toBe(true)
    expect(decideAutoApprove('mcp__x__y', {}, grants, 'bash')).toBe(true)
    expect(decideAutoApprove('ExitPlanMode', { plan: '# p' }, grants, 'bash')).toBe(false)
    expect(decideAutoApprove('ask', { questions: [] }, grants, 'bash')).toBe(false)
  })

  test('a malformed question is never answered blank by a grant', () => {
    expect(decideAutoApprove('ask', { questions: 'nope' }, { autoApprove: true, allowMcp: true }, 'bash')).toBe(false)
  })

  test('with no grants everything asks', () => {
    expect(decideAutoApprove('bash', { command: 'ls' }, none, 'bash')).toBe(false)
    expect(decideAutoApprove('mcp__x__y', {}, none, 'bash')).toBe(false)
  })
})

describe('piRunsWithoutAsking', () => {
  test('lets looking tools, Roster tools and the browser through with no grants', () => {
    expect(piRunsWithoutAsking('read', {}, none, rosterTools)).toBe(true)
    expect(piRunsWithoutAsking('tasks_list', {}, none, rosterTools)).toBe(true)
    expect(piRunsWithoutAsking('mcp__chrome_devtools__click', {}, none, rosterTools)).toBe(true)
  })

  test('asks for a write or a shell command with no grants', () => {
    expect(piRunsWithoutAsking('edit', { path: 'a.ts' }, none, rosterTools)).toBe(false)
    expect(piRunsWithoutAsking('bash', { command: 'rm -rf x' }, none, rosterTools)).toBe(false)
  })

  test('auto approve lets a Pi write and shell command run', () => {
    expect(piRunsWithoutAsking('edit', { path: 'a.ts' }, { autoApprove: true }, rosterTools)).toBe(true)
    expect(piRunsWithoutAsking('bash', { command: 'ls' }, { autoApprove: true }, rosterTools)).toBe(true)
  })

  test('allow MCP lets a Pi MCP tool run but not a Pi write', () => {
    expect(piRunsWithoutAsking('mcp__github__create_issue', {}, { allowMcp: true }, rosterTools)).toBe(true)
    expect(piRunsWithoutAsking('edit', { path: 'a.ts' }, { allowMcp: true }, rosterTools)).toBe(false)
  })

  test('questions still ask on Pi even with every grant', () => {
    expect(piRunsWithoutAsking('ask', { questions: [] }, { autoApprove: true }, rosterTools)).toBe(false)
  })
})

describe('hasApprovalBanner', () => {
  test('Claude and Pi have the banner; Codex and others do not', () => {
    expect(hasApprovalBanner('claude')).toBe(true)
    expect(hasApprovalBanner('pi')).toBe(true)
    expect(hasApprovalBanner('codex')).toBe(false)
    expect(hasApprovalBanner('ollama-codex')).toBe(false)
  })
})
