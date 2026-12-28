import { join } from 'node:path'
import { canCreate, nextStatus, type NewCustomisationInput } from '../../../shared/customise'
import type { Customisation } from '../../../shared/types'
import type { CustomisationStore } from '../store/customisations'
import { provisionCustomisation, type ProvisionDeps } from './provision'

export interface CustomiseServiceOptions {
  store: CustomisationStore
  /** ~/roster/customisations. Each copy is a directory under it, named by id. */
  root: string
  /** Everything provisioning needs from the machine, minus the port list. */
  deps: Omit<ProvisionDeps, 'takenPorts'>
  /** Told the whole list whenever any copy changes, including each step. */
  emit: (copies: Customisation[]) => void
  now?: () => number
  newId?: () => string
}

const INTERRUPTED = 'Roster closed before provisioning finished. Try again to finish it.'

/**
 * Creates, provisions and retries customised copies.
 *
 * Provisioning runs in the background: `create` records the copy and returns
 * at once, and progress reaches the Customise screen through `emit`.
 */
export class CustomiseService {
  private readonly progress = new Map<string, string>()
  private readonly running = new Map<string, Promise<void>>()

  constructor(private readonly options: CustomiseServiceOptions) {}

  list(): Customisation[] {
    return this.options.store.findAll().map((copy) => ({
      ...copy,
      step: this.progress.get(copy.id) ?? null,
    }))
  }

  /**
   * Records a new copy and starts provisioning it. Refuses, recording
   * nothing, when the consent gate or the name check fails.
   */
  create(input: NewCustomisationInput): Customisation {
    const refusal = canCreate(input)
    if (refusal) throw new Error(refusal)

    const name = input.name.trim()
    if (this.options.store.findAll().some((copy) => copy.name === name)) {
      throw new Error(`a copy named "${name}" already exists`)
    }

    const id = this.newId()
    const path = join(this.options.root, id)
    const now = this.now()
    this.options.store.insert({
      id,
      name,
      path,
      forkUrl: input.forkUrl?.trim() || null,
      home: join(path, 'home'),
      acknowledgedAt: now,
      createdAt: now,
    })
    this.start(id)
    return this.find(id)
  }

  /** Runs provisioning again for a failed copy. Finished work is not redone. */
  retry(id: string): Customisation {
    const copy = this.find(id)
    nextStatus(copy.status, 'start')
    this.options.store.update(id, { status: 'provisioning', lastError: null })
    this.start(id)
    return this.find(id)
  }

  /**
   * Called once at launch. A copy still provisioning then was cut off by a
   * quit, so it is marked failed with a message, and the user retries it.
   */
  recoverInterrupted(): void {
    for (const copy of this.options.store.findAll()) {
      if (copy.status !== 'provisioning' || this.running.has(copy.id)) continue
      this.options.store.update(copy.id, {
        status: nextStatus('provisioning', 'fail'),
        lastError: INTERRUPTED,
      })
    }
    this.emit()
  }

  /** Resolves when the copy's provisioning, if any, has finished. For tests. */
  async settle(id: string): Promise<void> {
    await this.running.get(id)
  }

  private start(id: string): void {
    this.emit()
    const run = this.run(id).finally(() => {
      this.running.delete(id)
      this.emit()
    })
    this.running.set(id, run)
  }

  private async run(id: string): Promise<void> {
    const copy = this.find(id)
    const takenPorts = (): number[] =>
      this.options.store
        .findAll()
        .filter((other) => other.id !== id && other.devPort !== null)
        .map((other) => other.devPort as number)
    try {
      const result = await provisionCustomisation(
        {
          name: copy.name,
          path: copy.path,
          home: copy.home,
          forkUrl: copy.forkUrl,
          baseSha: copy.baseSha,
          devPort: copy.devPort,
        },
        { ...this.options.deps, takenPorts },
        (step) => {
          this.progress.set(id, step)
          this.emit()
        },
      )
      this.options.store.update(id, {
        status: nextStatus('provisioning', 'succeed'),
        baseSha: result.baseSha,
        devPort: result.devPort,
        lastError: null,
      })
    } catch (error) {
      this.options.store.update(id, {
        status: nextStatus('provisioning', 'fail'),
        lastError: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.progress.delete(id)
    }
  }

  private find(id: string): Customisation {
    const copy = this.options.store.findById(id)
    if (!copy) throw new Error(`no copy with id "${id}"`)
    return copy
  }

  private emit(): void {
    this.options.emit(this.list())
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private newId(): string {
    return this.options.newId?.() ?? crypto.randomUUID()
  }
}
