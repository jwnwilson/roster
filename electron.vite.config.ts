import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { parseDevPort } from './shared/devPort'

/**
 * ROSTER_DEV_PORT is set only when a second Roster runs beside the official
 * app. Unset, the renderer keeps Vite's default port exactly as before.
 */
const devPortSetting = process.env['ROSTER_DEV_PORT']

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        /**
         * Two entries, not one. `mcpStdio` is the MCP server `codex exec`
         * spawns to reach Roster's tools, so it has to exist as its own file
         * on disk beside the main bundle — the bridge points the child at
         * `mcpStdio.js` next to itself. Entry names are fixed so that path is
         * predictable in a dev run and inside a packaged app alike.
         */
        input: {
          index: resolve('electron/main/index.ts'),
          mcpStdio: resolve('electron/main/runners/mcpStdio.ts'),
          // The browser server: `npm run dev:web` runs this bundle under Electron's Node.
          server: resolve('electron/main/server/run.ts'),
        },
        output: { entryFileNames: '[name].js' },
      },
    },
    resolve: { alias: { '@main': resolve('electron/main'), '@shared': resolve('shared') } },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: resolve('electron/preload/index.ts') } },
    resolve: { alias: { '@shared': resolve('shared') } },
  },
  renderer: {
    root: '.',
    /**
     * The renderer's root is the whole project, so the dev server would
     * otherwise watch every nested git worktree under `.claude/worktrees/`.
     * Each of those is a full checkout — its own index.html, tsconfig.json and
     * src/ — so an agent working in one forces a cache-clearing full reload of
     * the app being used to test it, mid-turn, losing whatever the renderer
     * was holding. Build output and coverage churn for the same no reason.
     */
    server: {
      // strictPort when set: a run that asked for a port fails loudly instead of
      // quietly moving to one nothing else knows about.
      ...(devPortSetting ? { port: parseDevPort(devPortSetting), strictPort: true } : {}),
      watch: {
        ignored: [
          '**/.claude/**',
          '**/out/**',
          '**/release/**',
          '**/coverage/**',
        ],
      },
    },
    plugins: [react(), tailwindcss()],
    build: { rollupOptions: { input: resolve('index.html') } },
    resolve: { alias: { '@': resolve('src'), '@shared': resolve('shared') } },
  },
})
