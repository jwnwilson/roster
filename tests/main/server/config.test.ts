import { describe, expect, test } from 'vitest'
import { ConfigError, parseServerConfig } from '@main/server/config'

const HOME = '/data'

describe('parseServerConfig', () => {
  test('defaults to loopback on 7878 with the local origin, for a desktop-like run', () => {
    const config = parseServerConfig({ ROSTER_HOME: HOME })

    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 7878,
      publicOrigin: 'http://localhost:7878',
      rendererDir: 'out/renderer',
      secretKeyFile: '/data/secret.key',
      auth: null,
    })
  })

  test('reads the port, host, renderer and key file from the environment', () => {
    const config = parseServerConfig({
      ROSTER_HOME: HOME,
      ROSTER_WEB_HOST: '0.0.0.0',
      ROSTER_WEB_PORT: '8080',
      ROSTER_PUBLIC_URL: 'https://roster.example.com',
      ROSTER_RENDERER_DIR: '/app/out/renderer',
      ROSTER_SECRET_KEY_FILE: '/run/secrets/roster/key',
    })

    expect(config).toMatchObject({
      host: '0.0.0.0',
      port: 8080,
      publicOrigin: 'https://roster.example.com',
      rendererDir: '/app/out/renderer',
      secretKeyFile: '/run/secrets/roster/key',
    })
  })

  test('refuses a port that is not a usable number', () => {
    expect(() => parseServerConfig({ ROSTER_WEB_PORT: 'eighty' })).toThrow(ConfigError)
    expect(() => parseServerConfig({ ROSTER_WEB_PORT: '70000' })).toThrow(/port/)
  })

  test('refuses to listen beyond loopback without a public origin', () => {
    expect(() => parseServerConfig({ ROSTER_HOME: HOME, ROSTER_WEB_HOST: '0.0.0.0' })).toThrow(
      /ROSTER_PUBLIC_URL/,
    )
  })

  test('refuses a public origin that is not https once it is not loopback', () => {
    expect(() =>
      parseServerConfig({ ROSTER_HOME: HOME, ROSTER_WEB_HOST: '0.0.0.0', ROSTER_PUBLIC_URL: 'http://roster.example.com' }),
    ).toThrow(/https/)
  })

  test('accepts plain http only for a loopback origin', () => {
    expect(parseServerConfig({ ROSTER_HOME: HOME, ROSTER_PUBLIC_URL: 'http://localhost:7878' }).publicOrigin).toBe(
      'http://localhost:7878',
    )
  })

  test('refuses a public origin with a path or query, which the redirects cannot keep', () => {
    expect(() =>
      parseServerConfig({ ROSTER_HOME: HOME, ROSTER_WEB_HOST: '0.0.0.0', ROSTER_PUBLIC_URL: 'https://roster.example.com/app?x=1' }),
    ).toThrow(/origin/)
  })

  test('reads Auth0 settings when all three are given, with the allow-list they need', () => {
    const config = parseServerConfig({
      ROSTER_HOME: HOME,
      ROSTER_AUTH0_DOMAIN: 'tenant.eu.auth0.com',
      ROSTER_AUTH0_CLIENT_ID: 'abc',
      ROSTER_AUTH0_CLIENT_SECRET_FILE: '/run/secrets/auth0',
      ROSTER_ALLOWED_EMAILS: 'a@example.com',
    })

    expect(config.auth).toEqual({
      domain: 'tenant.eu.auth0.com',
      clientId: 'abc',
      clientSecretFile: '/run/secrets/auth0',
      allowedEmails: ['a@example.com'],
    })
  })

  test('refuses Auth0 settings with no allow-list, because nobody could be let in safely', () => {
    expect(() =>
      parseServerConfig({
        ROSTER_HOME: HOME,
        ROSTER_AUTH0_DOMAIN: 'tenant.eu.auth0.com',
        ROSTER_AUTH0_CLIENT_ID: 'abc',
        ROSTER_AUTH0_CLIENT_SECRET_FILE: '/run/secrets/auth0',
      }),
    ).toThrow(/ROSTER_ALLOWED_EMAILS/)
  })

  test('the email allow-list is read, trimmed and lower-cased, and empty entries dropped', () => {
    const config = parseServerConfig({ ROSTER_HOME: HOME, ROSTER_ALLOWED_EMAILS: ' Noel@Example.com , ,team@example.com ' })

    expect(config.allowedEmails).toEqual(['noel@example.com', 'team@example.com'])
  })

  test('a malformed allowed email is refused at boot, not at sign-in', () => {
    expect(() => parseServerConfig({ ROSTER_HOME: HOME, ROSTER_ALLOWED_EMAILS: 'not-an-email' })).toThrow(/not-an-email/)
  })
})

describe('the server entry', () => {
  test('a configuration the entry would refuse names every problem in one message', () => {
    try {
      parseServerConfig({ ROSTER_HOME: HOME, ROSTER_WEB_HOST: '0.0.0.0', ROSTER_ALLOWED_EMAILS: 'bad' })
      throw new Error('expected a ConfigError')
    } catch (cause) {
      expect(cause).toBeInstanceOf(ConfigError)
      expect((cause as ConfigError).problems).toHaveLength(2)
    }
  })
})
