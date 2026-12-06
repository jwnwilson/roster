import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import type { Agent, Project } from '@shared/types'
import { PROJECT_COLORS } from '@shared/tasks'
import { WorkingDirectory } from '@/components/AgentFields'
import { Field, Modal, Segmented, Select, TextInput } from '@/components/primitives'
import { messageFor } from '@/lib/errors'
import { relativeTime } from '@/state/format'
import { ALL_PROJECTS, activeProjects, archivedProjects, useRoster } from '@/state/store'
import { ProjectNotes } from './ProjectNotes'
import { ProjectRepos } from './ProjectRepos'

interface Draft {
  name: string
  color: string
  description: string
  /** The default agent's id, or '' for none. A select can only hold a string. */
  defaultAgentId: string
  /**
   * The folder the project's work happens in, or '' for none. It is the
   * project's primary repository, so it is saved there rather than on the
   * project row.
   */
  directory: string
}

const BLANK: Draft = {
  name: '',
  color: PROJECT_COLORS[0] as string,
  description: '',
  defaultAgentId: '',
  directory: '',
}

/** What the directory field says when no folder has been chosen. */
const NO_DIRECTORY = 'No folder chosen'

/**
 * Makes `directory` the project's primary repository, if it is not already.
 *
 * Adding a path that the project already has returns the existing row, so
 * the new row is found by elimination. An existing row that is not first is
 * then moved to the front. Nothing happens when the directory is blank or is
 * already primary, so saving an unchanged form writes no repository at all.
 */
async function syncPrimaryDirectory(projectId: string, directory: string): Promise<void> {
  if (directory === '') return

  const before = await window.roster.projects.repos.list(projectId)
  if (before[0]?.path === directory) return

  const after = await window.roster.projects.repos.add({ projectId, path: directory })
  const chosen =
    after.find((repo) => !before.some((prior) => prior.id === repo.id)) ??
    after.find((repo) => repo.path === directory)
  if (chosen === undefined || after[0]?.id === chosen.id) return

  await window.roster.projects.repos.reorder(projectId, [
    chosen.id,
    ...after.map((repo) => repo.id).filter((id) => id !== chosen.id),
  ])
}

/** What the draft means as a saved value: '' is no agent, which is null. */
function toFields(draft: Draft): Pick<Project, 'name' | 'color' | 'description' | 'defaultAgentId'> {
  return {
    name: draft.name,
    color: draft.color,
    description: draft.description,
    defaultAgentId: draft.defaultAgentId === '' ? null : draft.defaultAgentId,
  }
}

/**
 * Rows per page. Chosen so a full page still fits inside the card's floor
 * without scrolling: past this the list is long enough that paging through it
 * beats a scrollbar you have to drag past the projects you have finished with.
 */
const PAGE_SIZE = 5

/** How tall and wide the card sits, whatever the list is doing inside it. */
const MODAL_WIDTH = 640
const MODAL_MIN_HEIGHT = 520

/**
 * Active and Archived, as two views of one list.
 *
 * Archiving is the everyday way to finish with a project: it keeps the row,
 * its tasks and its sessions, and only stops the app offering it. Delete
 * lives on the Archived tab alone, so destroying a grouping always takes two
 * deliberate steps.
 */
type ProjectsTab = 'active' | 'archived'

const TABS: readonly { value: ProjectsTab; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'archived', label: 'Archived' },
]

export function ProjectsModal() {
  const active = useRoster(useShallow(activeProjects))
  const archived = useRoster(useShallow(archivedProjects))
  const tasks = useRoster(useShallow((s) => s.tasks))
  // Hidden agents are still assignable, but they are not offered as a
  // project's default: a default should be one people see and choose.
  const agents = useRoster(useShallow((s) => s.agents.filter((agent) => !agent.hidden)))
  const close = () => useRoster.getState().setProjectsOpen(false)

  const [tab, setTab] = useState<ProjectsTab>('active')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [editing, setEditing] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState<Draft>(BLANK)
  const [error, setError] = useState<string | null>(null)
  /** The project whose NOTES.md fills the card, in place of the list. */
  const [notesFor, setNotesFor] = useState<Project | null>(null)
  const [reposFor, setReposFor] = useState<Project | null>(null)

  const showing = tab === 'active' ? active : archived
  const matching = useMemo(() => matchingProjects(showing, query), [showing, query])

  const pageCount = Math.max(1, Math.ceil(matching.length / PAGE_SIZE))
  // Archiving or deleting the last row on the last page would otherwise leave
  // you staring at an empty one with no way to tell what happened.
  const current = Math.min(page, pageCount - 1)
  const visible = matching.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE)

  const filtering = query.trim() !== ''
  const summary = filtering
    ? `${matching.length} of ${showing.length} match`
    : `${showing.length} ${showing.length === 1 ? 'project' : 'projects'}`

  async function reload(): Promise<void> {
    useRoster.setState({ projects: await window.roster.projects.list() })
  }

  async function save(id: string): Promise<void> {
    setError(null)
    try {
      await window.roster.projects.update(id, toFields(draft))
      await syncPrimaryDirectory(id, draft.directory)
      await reload()
      setEditing(null)
    } catch (cause) {
      setError(messageFor(cause))
    }
  }

  async function create(): Promise<void> {
    setError(null)
    try {
      const project = await window.roster.projects.create(toFields(draft))
      await syncPrimaryDirectory(project.id, draft.directory)
      await reload()
      setCreating(false)
      setDraft(BLANK)
    } catch (cause) {
      setError(messageFor(cause))
    }
  }

  async function setArchived(project: Project, archive: boolean): Promise<void> {
    setError(null)
    try {
      await window.roster.projects.setArchived(project.id, archive)
      await reload()
      // The filter only offers active projects, so one pointing at a project
      // just put away would show an empty board with no way to tell why.
      if (archive) clearFilterOn(project.id)
    } catch (cause) {
      setError(messageFor(cause))
    }
  }

  async function remove(project: Project): Promise<void> {
    setError(null)
    try {
      // The confirmation lives in the main process; false means it was
      // dismissed, and nothing here should move.
      const deleted = await window.roster.projects.remove(project.id)
      if (!deleted) return

      // Tasks keep existing, so re-read them too — they have just lost
      // their project, and the board must stop claiming otherwise.
      useRoster.setState((s) => ({
        tasks: s.tasks.map((task) =>
          task.projectId === project.id ? { ...task, projectId: null } : task,
        ),
      }))
      clearFilterOn(project.id)
      await reload()
    } catch (cause) {
      setError(messageFor(cause))
    }
  }

  function beginEdit(project: Project): void {
    setDraft({
      name: project.name,
      color: project.color,
      description: project.description,
      defaultAgentId: project.defaultAgentId ?? '',
      directory: '',
    })
    setEditing(project.id)

    // The directory is the primary repository, read once the form opens. A
    // folder the user has already picked is not overwritten by the read.
    void window.roster.projects.repos
      .list(project.id)
      .then((repos) => {
        const primary = repos[0]
        if (primary === undefined) return
        setDraft((current) =>
          current.directory === '' ? { ...current, directory: primary.path } : current,
        )
      })
      .catch((cause: unknown) => setError(messageFor(cause)))
  }

  function changeQuery(next: string): void {
    setQuery(next)
    // The row being edited may not survive the new filter, and a page number
    // from the old list means nothing against the new one.
    setPage(0)
    setEditing(null)
  }

  return (
    <Modal
      label="Projects"
      onClose={close}
      maxWidth={MODAL_WIDTH}
      minHeight={MODAL_MIN_HEIGHT}
      header={
        notesFor ? (
          <h2 className="m-0 text-2xl font-semibold">Notes</h2>
        ) : reposFor ? (
          <h2 className="m-0 text-2xl font-semibold">Repositories</h2>
        ) : (
          <div className="flex items-center gap-[12px]">
            <h2 className="m-0 text-2xl font-semibold">Projects</h2>
            <Segmented
              ariaLabel="Projects view"
              options={TABS}
              value={tab}
              onChange={(next) => {
                setTab(next)
                setPage(0)
                // A form left open on the other tab would reopen against a
                // project this one does not show.
                setEditing(null)
                setCreating(false)
              }}
            />
          </div>
        )
      }
      footer={
        notesFor === null && reposFor === null && pageCount > 1 ? (
          <>
            <span className="text-md text-dim">
              Page {current + 1} of {pageCount}
            </span>
            <div className="ml-auto flex gap-[8px]">
              <SecondaryButton
                label="Previous"
                onClick={() => setPage(current - 1)}
                disabled={current === 0}
              />
              <SecondaryButton
                label="Next"
                onClick={() => setPage(current + 1)}
                disabled={current === pageCount - 1}
              />
            </div>
          </>
        ) : undefined
      }
    >
      {notesFor ? (
        <ProjectNotes project={notesFor} onBack={() => setNotesFor(null)} />
      ) : reposFor ? (
        <ProjectRepos project={reposFor} onBack={() => setReposFor(null)} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-none items-center gap-[10px] border-b border-line px-[18px] py-[10px]">
            <TextInput
              ariaLabel="Filter projects"
              placeholder="Filter projects"
              value={query}
              onChange={changeQuery}
              className="w-[220px]"
            />
            <span className="text-md text-dim">{summary}</span>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-[10px] overflow-y-auto px-[18px] py-[14px]">
            {visible.map((project) => (
              <div
                key={project.id}
                className="flex flex-col gap-[9px] rounded-[9px] border border-line px-[13px] py-[11px]"
              >
                {editing === project.id ? (
                  <Editor
                    draft={draft}
                    setDraft={setDraft}
                    agents={agents}
                    onCancel={() => setEditing(null)}
                    onSave={() => void save(project.id)}
                    saveLabel="Save"
                  />
                ) : (
                  <ProjectRow
                    project={project}
                    taskCount={tasks.filter((task) => task.projectId === project.id).length}
                    onNotes={() => setNotesFor(project)}
                    onRepos={() => setReposFor(project)}
                    onEdit={() => beginEdit(project)}
                    onArchive={() => void setArchived(project, true)}
                    onRestore={() => void setArchived(project, false)}
                    onDelete={() => void remove(project)}
                  />
                )}
              </div>
            ))}

            {matching.length === 0 ? (
              <p className="m-0 text-md text-dim">
                {emptyMessage(tab, filtering, archived.length)}
              </p>
            ) : null}

            {tab === 'archived' ? null : creating ? (
              <div className="flex flex-col gap-[9px] rounded-[9px] border border-line-card px-[13px] py-[12px]">
                <Editor
                  draft={draft}
                  setDraft={setDraft}
                  agents={agents}
                  onCancel={() => {
                    setCreating(false)
                    setDraft(BLANK)
                  }}
                  onSave={() => void create()}
                  saveLabel="Create"
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setDraft(BLANK)
                  setCreating(true)
                }}
                className="cursor-pointer rounded-[9px] border border-dashed border-line-dashed bg-transparent p-[9px] font-ui text-lg text-dim hover:border-line-hover-strong hover:text-ink"
                data-hoverable
              >
                + New project
              </button>
            )}

            {error ? <p className="m-0 text-md text-error">{error}</p> : null}
          </div>
        </div>
      )}
    </Modal>
  )
}

/** Name or description, case-insensitively — the two things a row shows. */
function matchingProjects(projects: readonly Project[], query: string): readonly Project[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return projects

  return projects.filter(
    (project) =>
      project.name.toLowerCase().includes(needle) ||
      project.description.toLowerCase().includes(needle),
  )
}

/** Nothing to show, said in the way that fits why. */
function emptyMessage(tab: ProjectsTab, filtering: boolean, archivedCount: number): string {
  // A filter that matched nothing is not an empty list, and saying so would
  // send someone looking for projects that are right there.
  if (filtering) return 'No projects match.'
  if (tab === 'archived') return 'No archived projects.'
  // "No projects yet" would be a lie when they are all simply put away.
  return archivedCount > 0 ? 'No active projects.' : 'No projects yet.'
}

/** A filter pointing at a project the dropdown no longer offers has to let go. */
function clearFilterOn(projectId: string): void {
  const { projectFilter, setProjectFilter } = useRoster.getState()
  if (projectFilter === projectId) setProjectFilter(ALL_PROJECTS)
}

interface ProjectRowProps {
  project: Project
  taskCount: number
  onNotes: () => void
  onRepos: () => void
  onEdit: () => void
  onArchive: () => void
  onRestore: () => void
  onDelete: () => void
}

function ProjectRow({
  project,
  taskCount,
  onNotes,
  onRepos,
  onEdit,
  onArchive,
  onRestore,
  onDelete,
}: ProjectRowProps) {
  const isArchived = project.archivedAt !== null

  return (
    <>
      <div className="flex items-center gap-[9px]">
        <span
          aria-hidden
          className="flex-none rounded-full"
          style={{
            width: 8,
            height: 8,
            background: project.color,
            // Dimmed rather than recoloured, so an archived project is still
            // recognisably the one you filed the work under.
            opacity: isArchived ? 0.5 : 1,
          }}
        />
        <span className={`text-xl font-semibold ${isArchived ? 'text-muted-2' : ''}`}>
          {project.name}
        </span>
        <span className="font-mono text-xs text-dim-2">{taskCount} tasks</span>

        {isArchived ? (
          <>
            <span className="text-sm text-dim-2">
              Archived {relativeTime(project.archivedAt as number)}
            </span>
            {/* Still readable: a project is archived, not forgotten. */}
            <SecondaryButton label="Notes" onClick={onNotes} className="ml-auto" />
            <SecondaryButton label="Restore" onClick={onRestore} />
            <SecondaryButton label="Delete" onClick={onDelete} destructive />
          </>
        ) : (
          <>
            <SecondaryButton label="Notes" onClick={onNotes} className="ml-auto" />
            {/* Where the work happens. Separate from Edit because the edit
                form stages its changes and these write through. */}
            <SecondaryButton label="Repos" onClick={onRepos} />
            <SecondaryButton label="Edit" onClick={onEdit} />
            {/* Not destructive: nothing is lost, and it can be taken back. */}
            <SecondaryButton label="Archive" onClick={onArchive} />
          </>
        )}
      </div>
      {project.description === '' ? null : (
        <p className="m-0 text-md leading-[1.5] text-muted-2">{project.description}</p>
      )}
    </>
  )
}

interface SecondaryButtonProps {
  label: string
  onClick: () => void
  destructive?: boolean
  disabled?: boolean
  className?: string
}

function SecondaryButton({
  label,
  onClick,
  destructive = false,
  disabled = false,
  className = '',
}: SecondaryButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`cursor-pointer rounded-sm border border-line-input bg-transparent px-[9px] py-[3px] font-ui text-sm disabled:cursor-default disabled:opacity-40 ${
        destructive ? 'text-error hover:border-error' : 'text-ink-3 hover:border-line-hover-strong'
      } ${className}`}
      data-hoverable
    >
      {label}
    </button>
  )
}

interface EditorProps {
  draft: Draft
  setDraft: (draft: Draft) => void
  agents: readonly Agent[]
  onCancel: () => void
  onSave: () => void
  saveLabel: string
}

function Editor({ draft, setDraft, agents, onCancel, onSave, saveLabel }: EditorProps) {
  return (
    <>
      <TextInput
        ariaLabel="Project name"
        placeholder="Project name"
        value={draft.name}
        onChange={(name) => setDraft({ ...draft, name })}
        className="w-full"
      />
      <textarea
        aria-label="Project description"
        placeholder="Description"
        value={draft.description}
        rows={2}
        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        className="w-full resize-y rounded-pill border border-line-card bg-card px-[10px] py-[8px] font-ui text-md leading-[1.5] text-ink-2 outline-none focus:border-accent-line focus:bg-accent-surface-2"
      />

      <WorkingDirectory
        label="Project directory"
        value={draft.directory === '' ? NO_DIRECTORY : draft.directory}
        {...(draft.directory !== '' ? { current: draft.directory } : {})}
        caption="Where this project’s agents work. Agents are shared across projects, so the project picks the folder."
        onChange={(directory) => setDraft({ ...draft, directory })}
      />

      <Field
        label="Default agent"
        caption="Takes this project’s tasks when they have no owner. The board sweep opens its session."
      >
        <Select<string>
          ariaLabel="Default agent"
          value={draft.defaultAgentId}
          onChange={(defaultAgentId) => setDraft({ ...draft, defaultAgentId })}
          options={[
            { value: '', label: 'No default agent' },
            ...agents.map((agent) => ({ value: agent.id, label: agent.name })),
          ]}
        />
      </Field>

      <div className="flex gap-[6px]">
        {PROJECT_COLORS.map((color) => (
          <button
            key={color}
            type="button"
            aria-label={`Colour ${color}`}
            aria-pressed={draft.color === color}
            onClick={() => setDraft({ ...draft, color })}
            className="cursor-pointer rounded-full p-0 hover:border-line-hover-strong"
            style={{
              width: 18,
              height: 18,
              background: color,
              // The chosen swatch keeps a ring, so the selection survives
              // being the same colour as the ring would have been.
              border: `2px solid ${draft.color === color ? 'var(--color-ink)' : 'transparent'}`,
            }}
            data-hoverable
          />
        ))}
      </div>

      <div className="flex justify-end gap-[8px]">
        <button
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-chip border border-line-card bg-transparent px-[11px] py-[5px] font-ui text-base text-ink-3 hover:border-line-hover-strong"
          data-hoverable
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onSave}
          disabled={draft.name.trim() === ''}
          className="cursor-pointer rounded-chip border-0 bg-accent px-[12px] py-[5px] font-ui text-base font-semibold text-white hover:bg-accent-hover disabled:cursor-default disabled:opacity-50"
        >
          {saveLabel}
        </button>
      </div>
    </>
  )
}
