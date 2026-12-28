import type { Db } from '../db'
import type { Customisation } from '../../../shared/types'

interface CustomisationRow {
  id: string
  name: string
  path: string
  fork_remote: string | null
  base_sha: string | null
  roster_home: string
  dev_port: number | null
  status: Customisation['status']
  last_error: string | null
  acknowledged_at: number
  created_at: number
}

export interface NewCustomisation {
  id: string
  name: string
  path: string
  forkUrl: string | null
  home: string
  acknowledgedAt: number
  createdAt: number
}

export type CustomisationPatch = Partial<
  Pick<Customisation, 'status' | 'lastError' | 'baseSha' | 'devPort'>
>

/**
 * SQLite-backed record of each customised copy. A new copy always starts as
 * provisioning; the status moves on through the service, not from here.
 */
export class CustomisationStore {
  constructor(private readonly db: Db) {}

  findAll(): Customisation[] {
    const rows = this.db
      .prepare('SELECT * FROM customisations ORDER BY created_at, id')
      .all() as CustomisationRow[]
    return rows.map(toCustomisation)
  }

  findById(id: string): Customisation | null {
    const row = this.db.prepare('SELECT * FROM customisations WHERE id = ?').get(id) as
      | CustomisationRow
      | undefined
    return row ? toCustomisation(row) : null
  }

  insert(input: NewCustomisation): void {
    this.db
      .prepare(
        `INSERT INTO customisations
           (id, name, path, fork_remote, base_sha, roster_home, dev_port, status, last_error,
            acknowledged_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, NULL, 'provisioning', NULL, ?, ?)`,
      )
      .run(input.id, input.name, input.path, input.forkUrl, input.home, input.acknowledgedAt, input.createdAt)
  }

  update(id: string, patch: CustomisationPatch): void {
    const columns: Record<string, string> = {
      status: 'status',
      lastError: 'last_error',
      baseSha: 'base_sha',
      devPort: 'dev_port',
    }
    const sets: string[] = []
    const values: (string | number | null)[] = []
    for (const [key, column] of Object.entries(columns)) {
      if (!(key in patch)) continue
      sets.push(`${column} = ?`)
      values.push((patch as Record<string, string | number | null>)[key] ?? null)
    }
    if (sets.length === 0) return
    this.db.prepare(`UPDATE customisations SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
  }
}

function toCustomisation(row: CustomisationRow): Customisation {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    forkUrl: row.fork_remote,
    baseSha: row.base_sha,
    home: row.roster_home,
    devPort: row.dev_port,
    status: row.status,
    lastError: row.last_error,
    step: null,
    acknowledgedAt: row.acknowledged_at,
    createdAt: row.created_at,
  }
}
