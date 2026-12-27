import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import { TitleBar } from '@/components/TitleBar'
import { markBrowserPlatform, platformCapabilities } from '@/platform/capabilities'

/**
 * The capability module keeps a single flag for the page's life, so the
 * desktop assertions run first and the browser ones after the flag is set.
 */
describe('platform capabilities', () => {
  test('the desktop app has every capability', () => {
    expect(platformCapabilities()).toEqual({
      windowChrome: true,
      updates: true,
      systemPermissions: true,
      desktopTests: true,
      terminals: true,
    })
    render(<TitleBar />)
    expect(screen.getByRole('button', { name: 'Close window' })).toBeInTheDocument()
  })

  test('a browser has none of them, and the title bar drops the window controls', () => {
    markBrowserPlatform({ terminals: false })

    expect(platformCapabilities()).toEqual({
      windowChrome: false,
      updates: false,
      systemPermissions: false,
      desktopTests: false,
      terminals: false,
    })
    render(<TitleBar />)
    expect(screen.queryByRole('button', { name: 'Close window' })).not.toBeInTheDocument()
    expect(screen.getByText('Roster')).toBeInTheDocument()
  })
})
