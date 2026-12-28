import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SecretBox } from '../notion/secretBox'

/**
 * Seals Notion credentials for a server, which has no OS keychain.
 *
 * AES-256-GCM under a 32-byte key kept in a file, created with owner-only
 * permissions on first use. Those credentials are not in the clear in the
 * database, but anything running as the same user can read the key, so this
 * is weaker than the keychain the desktop uses. A deployment should supply the
 * key from a secret store and keep it out of the data directory.
 */
export function fileSecretBox(keyPath: string): SecretBox {
  const key = loadOrCreateKey(keyPath)
  return {
    encrypt(value) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.')
    },
    decrypt(sealed) {
      const [version, iv, tag, body] = sealed.split('.')
      if (version !== 'v1' || !iv || !tag || !body) throw new Error('Stored credentials are not in a format Roster reads.')
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
      decipher.setAuthTag(Buffer.from(tag, 'base64'))
      return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8')
    },
  }
}

function loadOrCreateKey(path: string): Buffer {
  if (existsSync(path)) {
    const key = readFileSync(path)
    if (key.length !== 32) throw new Error(`The credential key at ${path} is not 32 bytes.`)
    return key
  }
  mkdirSync(dirname(path), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(path, key, { mode: 0o600 })
  return key
}
