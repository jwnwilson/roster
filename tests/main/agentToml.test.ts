import { describe, expect, test } from 'vitest'
import { parseAgentToml, serializeAgentToml, AgentConfigError } from '@main/store/agentToml'

const VALID = `
name = "Debugging Agent"
runner = "claude"
model = "claude-opus-5"
cwd = "~/work/api"
system_prompt = "Reproduce before you fix."
skills = ["repro-harness", "stack-triage"]
mcp_servers = ["filesystem", "postgres"]
`

describe('parseAgentToml', () => {
  test('reads a complete config', () => {
    const cfg = parseAgentToml('debug', VALID)

    expect(cfg.id).toBe('debug')
    expect(cfg.name).toBe('Debugging Agent')
    expect(cfg.runner).toBe('claude')
    expect(cfg.model).toBe('claude-opus-5')
    expect(cfg.systemPrompt).toBe('Reproduce before you fix.')
    expect(cfg.skills).toEqual(['repro-harness', 'stack-triage'])
    expect(cfg.mcpServers).toEqual(['filesystem', 'postgres'])
  })

  test('expands a leading ~ in cwd to the home directory', () => {
    const cfg = parseAgentToml('debug', VALID)
    expect(cfg.cwd.startsWith('~')).toBe(false)
    expect(cfg.cwd.endsWith('/work/api')).toBe(true)
  })

  test('defaults the optional list fields to empty', () => {
    const cfg = parseAgentToml('x', 'name = "A"\nrunner = "claude"\nmodel = "m"\ncwd = "/tmp"\n')
    expect(cfg.skills).toEqual([])
    expect(cfg.mcpServers).toEqual([])
    expect(cfg.systemPrompt).toBe('')
  })

  test('rejects a config missing a required field', () => {
    // A hand-edited file that lost its model line.
    const bad = 'name = "A"\nrunner = "claude"\ncwd = "/tmp"\n'
    expect(() => parseAgentToml('x', bad)).toThrow(AgentConfigError)
    expect(() => parseAgentToml('x', bad)).toThrow(/model/)
  })

  test('accepts a blank model, which means the runner picks its default', () => {
    // First-run seeding writes `model = ""` when no provider is signed in yet.
    // The row must still load, or the starter roster is broken on relaunch.
    const cfg = parseAgentToml('tech-lead', 'name = "Tech Lead"\nrunner = "pi"\nmodel = ""\ncwd = "/tmp"\n')
    expect(cfg.model).toBe('')
  })

  test('rejects malformed TOML with the agent id in the message', () => {
    expect(() => parseAgentToml('debug', 'name = = "A"')).toThrow(/debug/)
  })

  test('rejects a non-string entry inside skills', () => {
    const bad = 'name = "A"\nrunner = "claude"\nmodel = "m"\ncwd = "/tmp"\nskills = ["ok", 3]\n'
    expect(() => parseAgentToml('x', bad)).toThrow(/skills/)
  })

  test('requires a [custom] block when the runner is not builtin', () => {
    const bad = 'name = "A"\nrunner = "my-cli"\nmodel = "m"\ncwd = "/tmp"\n'
    expect(() => parseAgentToml('x', bad)).toThrow(/custom/)
  })

  test('accepts a custom runner that supplies a command', () => {
    const cfg = parseAgentToml(
      'x',
      'name = "A"\nrunner = "my-cli"\nmodel = "m"\ncwd = "/tmp"\n' +
        '[custom]\ncommand = "gemini"\nargs = ["-p", "{prompt}"]\n',
    )
    expect(cfg.custom).toEqual({ command: 'gemini', args: ['-p', '{prompt}'] })
  })

  test('defaults hidden to false when agent.toml does not mention it', () => {
    expect(parseAgentToml('debug', VALID).hidden).toBe(false)
  })

  test('reads hidden = true', () => {
    expect(parseAgentToml('debug', `${VALID}hidden = true\n`).hidden).toBe(true)
  })

  test('rejects a hidden that is not a boolean', () => {
    const bad = `${VALID}hidden = "yes"\n`
    expect(() => parseAgentToml('debug', bad)).toThrow(AgentConfigError)
    expect(() => parseAgentToml('debug', bad)).toThrow(/hidden/)
  })
})

describe('serializeAgentToml', () => {
  test('round-trips a config without losing fields', () => {
    const original = parseAgentToml('debug', VALID)
    const reparsed = parseAgentToml('debug', serializeAgentToml(original))

    expect(reparsed).toEqual(original)
  })

  test('writes cwd back with the home directory re-collapsed to ~', () => {
    const cfg = parseAgentToml('debug', VALID)
    expect(serializeAgentToml(cfg)).toContain('cwd = "~/work/api"')
  })

  test('round-trips a multi-line system prompt', () => {
    const cfg = parseAgentToml('debug', VALID)
    const withNewlines = { ...cfg, systemPrompt: 'Line one.\nLine two.\n\nLine four.' }

    const reparsed = parseAgentToml('debug', serializeAgentToml(withNewlines))
    expect(reparsed.systemPrompt).toBe('Line one.\nLine two.\n\nLine four.')
  })

  test('round-trips hidden through serialize and parse', () => {
    const cfg = parseAgentToml('debug', `${VALID}hidden = true\n`)
    expect(parseAgentToml('debug', serializeAgentToml(cfg)).hidden).toBe(true)
  })

  test('round-trips a custom runner block', () => {
    const cfg = parseAgentToml(
      'x',
      'name = "A"\nrunner = "my-cli"\nmodel = "m"\ncwd = "/tmp"\n' +
        '[custom]\ncommand = "gemini"\nargs = ["-p"]\n',
    )
    expect(parseAgentToml('x', serializeAgentToml(cfg))).toEqual(cfg)
  })
})

describe('agent.toml — default project', () => {
  test('defaults to null when the file does not name one', () => {
    expect(parseAgentToml('debug', VALID).defaultProjectId).toBeNull()
  })

  test('reads default_project', () => {
    const cfg = parseAgentToml('debug', `${VALID}default_project = "proj-reliability"\n`)
    expect(cfg.defaultProjectId).toBe('proj-reliability')
  })

  test('reads an empty default_project as no default', () => {
    // Emptying the line by hand is how a person clears it in the file.
    expect(parseAgentToml('debug', `${VALID}default_project = ""\n`).defaultProjectId).toBeNull()
  })

  test('trims a hand-edited default_project', () => {
    // agent.toml is edited by hand. Padding survives into the id otherwise,
    // matches no project, and is then ignored in silence at session time —
    // a setting that quietly does nothing with no error to explain it.
    const cfg = parseAgentToml('debug', `${VALID}default_project = "  proj-reliability  "\n`)

    expect(cfg.defaultProjectId).toBe('proj-reliability')
  })

  test('reads a whitespace-only default_project as no default', () => {
    expect(parseAgentToml('debug', `${VALID}default_project = "   "\n`).defaultProjectId).toBeNull()
  })

  test('rejects a default_project that is not a string', () => {
    const bad = `${VALID}default_project = 3\n`
    expect(() => parseAgentToml('debug', bad)).toThrow(AgentConfigError)
    expect(() => parseAgentToml('debug', bad)).toThrow(/default_project/)
  })

  test('round-trips through serialize and parse', () => {
    const cfg = parseAgentToml('debug', `${VALID}default_project = "proj-reliability"\n`)
    expect(parseAgentToml('debug', serializeAgentToml(cfg))).toEqual(cfg)
  })

  test('omits the key entirely when there is no default', () => {
    const cfg = parseAgentToml('debug', VALID)
    expect(serializeAgentToml(cfg)).not.toContain('default_project')
  })
})

describe('auto_approve', () => {
  test('defaults to true when agent.toml does not mention it', () => {
    expect(parseAgentToml('debug', VALID).autoApprove).toBe(true)
  })

  test('reads auto_approve = false as an explicit opt-out', () => {
    expect(parseAgentToml('debug', `${VALID}auto_approve = false\n`).autoApprove).toBe(false)
  })

  test('reads auto_approve = true', () => {
    expect(parseAgentToml('debug', `${VALID}auto_approve = true\n`).autoApprove).toBe(true)
  })

  test('rejects an auto_approve that is not a boolean', () => {
    expect(() => parseAgentToml('debug', `${VALID}auto_approve = "yes"\n`)).toThrow(
      /auto_approve/,
    )
  })

  test('writes auto_approve back so the setting survives a rewrite', () => {
    const cfg = parseAgentToml('debug', VALID)
    const text = serializeAgentToml({ ...cfg, autoApprove: true })
    expect(text).toContain('auto_approve = true')
    expect(parseAgentToml('debug', text).autoApprove).toBe(true)
  })
})

describe('allow_shell', () => {
  test('defaults to false when agent.toml does not mention it', () => {
    expect(parseAgentToml('debug', VALID).allowShell).toBe(false)
  })

  test('reads allow_shell = true', () => {
    expect(parseAgentToml('debug', `${VALID}allow_shell = true\n`).allowShell).toBe(true)
  })

  test('rejects an allow_shell that is not a boolean', () => {
    expect(() => parseAgentToml('debug', `${VALID}allow_shell = "yes"\n`)).toThrow(/allow_shell/)
  })

  test('writes allow_shell back so the setting survives a rewrite', () => {
    const cfg = parseAgentToml('debug', VALID)
    const text = serializeAgentToml({ ...cfg, allowShell: true })
    expect(text).toContain('allow_shell = true')
    expect(parseAgentToml('debug', text).allowShell).toBe(true)
  })
})

describe('allow_mcp', () => {
  test('defaults to false when agent.toml does not mention it', () => {
    expect(parseAgentToml('debug', VALID).allowMcp).toBe(false)
  })

  test('reads allow_mcp = true and writes it back', () => {
    const cfg = parseAgentToml('debug', `${VALID}allow_mcp = true\n`)
    expect(cfg.allowMcp).toBe(true)
    expect(serializeAgentToml(cfg)).toContain('allow_mcp = true')
  })

  test('rejects an allow_mcp that is not a boolean', () => {
    expect(() => parseAgentToml('debug', `${VALID}allow_mcp = "yes"\n`)).toThrow(/allow_mcp/)
  })
})
