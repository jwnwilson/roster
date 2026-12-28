import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SecretBox } from '../notion/secretBox'
import { rosterHome } from '../core/store/paths'

/**
 * Roster's own copy of the Claude subscription token, from `claude setup-token`.
 *
 * Roster used to leave the token in the Keychain item the Claude CLI owns and
 * read it back to detect a login. Every read of that item by another app is a
 * prompt for the admin password on macOS. Now the token lives here instead:
 * encrypted with the OS key (Electron safeStorage), and handed to the CLI as
 * CLAUDE_CODE_OAUTH_TOKEN on each run, so the CLI never touches its own item.
 */
export class ClaudeTokenStore {
  constructor(
    private readonly path: string,
    private readonly box: SecretBox,
  ) {}

  /** Whether a token has been saved. Checks the file only, so no decryption. */
  async has(): Promise<boolean> {
    try {
      await stat(this.path)
      return true
    } catch {
      return false
    }
  }

  /** The saved token, or null when none is stored or it cannot be decrypted. */
  async load(): Promise<string | null> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch {
      return null
    }
    try {
      const token = this.box.decrypt(raw.trim()).trim()
      return token === '' ? null : token
    } catch {
      // Encrypted on another machine or by another OS account: treat as absent.
      return null
    }
  }

  async save(token: string): Promise<void> {
    const value = token.trim()
    if (value === '') throw new Error('The Claude token is empty.')
    await mkdir(dirname(this.path), { recursive: true })
    // Written owner-only; the value is encrypted, the mode is a second layer.
    await writeFile(this.path, this.box.encrypt(value), { mode: 0o600 })
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true })
  }
}

export function claudeTokenPath(): string {
  return join(rosterHome(), 'credentials', 'claude-token.enc')
}

/**
 * The store the running app uses. Set once at startup, after the OS encryption
 * is available. Read by the Claude runner and by runner detection, so both see
 * the same token without either importing Electron.
 */
let active: ClaudeTokenStore | null = null

export function setClaudeTokenStore(store: ClaudeTokenStore): void {
  active = store
}

export function claudeTokenStore(): ClaudeTokenStore {
  if (!active) throw new Error('Claude token store is not initialised')
  return active
}

/** The stored token, or null. Safe before the store exists (returns null). */
export async function storedClaudeToken(): Promise<string | null> {
  return active ? active.load() : null
}

export async function hasStoredClaudeToken(): Promise<boolean> {
  return active ? active.has() : false
}
