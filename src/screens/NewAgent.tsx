import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import type { ModelInfo } from '@shared/types'
import { hasApprovalBanner } from '@shared/approvals'
import {
  AutoApproveField,
  ShellField,
  McpField,
  ChipField,
  DefaultProjectField,
  HarnessModelPicker,
  ModelPicker,
  NameField,
  ProviderPicker,
  SystemPromptField,
  WorkingDirectory,
} from '@/components/AgentFields'
import { projectPickerProjects, useRoster } from '@/state/store'
import { messageFor } from '@/lib/errors'

/**
 * Shown in place of a path when the user has not picked one.
 *
 * Not a real path: the folder is named for the agent's id, and the id is not
 * minted until the store creates it, so promising an exact one here would be
 * a guess the second agent named alike would break.
 */
const UNSET_WORKING_DIRECTORY = '~/roster/workspace/…'

const UNSET_WORKING_DIRECTORY_CAPTION =
  'This agent gets a folder of its own. Choose a project instead to have it work on those files.'

/**
 * Create-agent form. Reuses the Edit modal's fields, per the handoff, and
 * writes a real agent.toml on submit.
 */
export function NewAgent() {
  const go = useRoster((s) => s.go)
  const runners = useRoster((s) => s.runners)
  const skills = useRoster((s) => s.skills)
  const picked = useRoster((s) => s.picked)
  const togglePicked = useRoster((s) => s.togglePicked)
  const pickAll = useRoster((s) => s.pickAll)
  const newRunner = useRoster((s) => s.newRunner)
  const setNewRunner = useRoster((s) => s.setNewRunner)
  const newModel = useRoster((s) => s.newModel)
  const setNewModel = useRoster((s) => s.setNewModel)
  const newPrompt = useRoster((s) => s.newPrompt)
  const setNewPrompt = useRoster((s) => s.setNewPrompt)

  const mcpServers = useRoster((s) => s.mcpServers)
  // Null current: nothing archived can be selected on a form that has not
  // created the agent yet, so the picker offers the active projects.
  const projectOptions = useRoster(useShallow((s) => projectPickerProjects(s, null)))

  const [name, setName] = useState('')
  const [cwd, setCwd] = useState<string | null>(null)
  const [defaultProjectId, setDefaultProjectId] = useState<string | null>(null)
  const [autoApprove, setAutoApprove] = useState(true)
  const [allowShell, setAllowShell] = useState(false)
  const [allowMcp, setAllowMcp] = useState(false)
  // Every configured server starts on, and each can be switched off before the
  // agent is created. Skills are reset to all-on each time the form opens, so
  // picks left over from an earlier form do not carry over.
  const [mcp, setMcp] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(mcpServers.map((server) => [server.name, true])),
  )

  useEffect(() => {
    pickAll(skills.map((skill) => skill.name))
    // Once, on open: a skill list that reloads mid-form must not undo the user's picks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [models, setModels] = useState<ModelInfo[]>([])
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    let cancelled = false
    void window.roster.runners.models(newRunner).then((loaded) => {
      if (cancelled) return
      setModels(loaded)
      // Default to the provider's first model so the form is submittable.
      const first = loaded.find((m) => m.unavailable === undefined) ?? loaded[0]
      if (first && !loaded.some((m) => m.id === newModel)) setNewModel(first.id)
    })
    return () => {
      cancelled = true
    }
  }, [newRunner, newModel, setNewModel])

  const canCreate = name.trim() !== '' && newModel !== '' && !creating

  async function create(): Promise<void> {
    setCreating(true)
    setError(null)

    try {
      await window.roster.agents.create({
        name: name.trim(),
        runner: newRunner,
        model: newModel,
        systemPrompt: newPrompt,
        skills: Object.entries(picked)
          .filter(([, on]) => on)
          .map(([skill]) => skill),
        mcpServers: Object.entries(mcp)
          .filter(([, on]) => on)
          .map(([server]) => server),
        // Sent even when null: "no default" is an answer, and the agent.toml
        // writer omits the key rather than writing an empty one.
        defaultProjectId,
        // The switches are only shown for Claude, so only Claude may save them:
        // a value saved for another runner would apply if the runner changed later.
        autoApprove: hasApprovalBanner(newRunner) && autoApprove,
        allowShell: hasApprovalBanner(newRunner) && allowShell,
        allowMcp: hasApprovalBanner(newRunner) && allowMcp,
        // Omitted means the default workspace, which the main process fills in.
        ...(cwd !== null ? { cwd } : {}),
      })
      go('grid')
    } catch (cause) {
      setError(messageFor(cause))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="flex h-full justify-center overflow-y-auto px-[24px] pt-[56px] pb-[80px]">
      <div className="flex w-full max-w-[560px] flex-col gap-[28px]">
        <header className="flex flex-col gap-[10px]">
          <h1 className="m-0 text-title font-semibold tracking-[-0.02em]">Roster</h1>
          <p className="m-0 max-w-[460px] text-3xl leading-[1.6] text-muted">
            Manage your agent roster: create agents, give them skills and MCP servers, then
            hand them work.
          </p>
        </header>

        <div className="h-[1px] bg-line" />

        <NameField value={name} onChange={setName} />

        <SystemPromptField value={newPrompt} onChange={setNewPrompt} />

        <ProviderPicker runners={runners} value={newRunner} onChange={setNewRunner} />

        {newRunner === 'pi' ? (
          <ModelPicker models={models} value={newModel} onChange={setNewModel} onModelsChanged={setModels} />
        ) : (
          <HarnessModelPicker models={models} value={newModel} onChange={setNewModel} />
        )}

        <WorkingDirectory
          value={cwd ?? UNSET_WORKING_DIRECTORY}
          {...(cwd !== null ? { current: cwd } : {})}
          {...(cwd === null ? { caption: UNSET_WORKING_DIRECTORY_CAPTION } : {})}
          onChange={setCwd}
        />

        <DefaultProjectField
          projects={projectOptions}
          value={defaultProjectId}
          onChange={setDefaultProjectId}
        />

        <AutoApproveField
          on={autoApprove}
          onToggle={() => setAutoApprove((on) => !on)}
          supported={hasApprovalBanner(newRunner)}
        />

        <ShellField
          on={allowShell}
          onToggle={() => setAllowShell((on) => !on)}
          supported={hasApprovalBanner(newRunner)}
          autoApproveOn={autoApprove}
        />

        <McpField
          on={allowMcp}
          onToggle={() => setAllowMcp((on) => !on)}
          supported={hasApprovalBanner(newRunner)}
          autoApproveOn={autoApprove}
        />

        <ChipField
          label="Skills"
          names={skills.map((s) => s.name)}
          enabled={picked}
          onToggle={togglePicked}
          emptyText="No skills in the library yet."
        />

        {/* No "Manage servers" link here, unlike the Edit modal: leaving for
            the MCP screen mid-create would throw the half-filled form away. */}
        <ChipField
          label="MCP servers"
          names={mcpServers.map((s) => s.name)}
          enabled={mcp}
          onToggle={(server) => setMcp((current) => ({ ...current, [server]: !current[server] }))}
          emptyText="No MCP servers configured."
          mono
          dotShape="circle"
        />

        {error ? <p className="m-0 text-md text-error">{error}</p> : null}

        <div className="flex items-center gap-[10px] pt-[4px]">
          <button
            type="button"
            onClick={() => go('grid')}
            className="cursor-pointer border-0 bg-transparent p-0 font-ui text-lg text-dim hover:text-ink"
            data-hoverable
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void create()}
            disabled={!canCreate}
            className="ml-auto cursor-pointer rounded-pill border-0 bg-accent px-[16px] py-[8px] font-ui text-lg font-semibold text-white hover:bg-accent-hover disabled:cursor-default disabled:opacity-50"
          >
            {creating ? 'Creating…' : 'Create agent'}
          </button>
        </div>
      </div>
    </div>
  )
}
