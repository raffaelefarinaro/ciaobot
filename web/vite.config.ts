/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'
import { createHash } from 'node:crypto'

const backendUrl = process.env.VITE_BACKEND_URL || 'http://127.0.0.1:8543'
const backendWsUrl = backendUrl.replace(/^http/, 'ws')

export default defineConfig(({ mode }) => {
  // The e2e build is the terminal renderer's browser harness: a test-only
  // page that mounts the real renderer on a bare div. It has its own root
  // and its own output tree, so the production build can never carry it and
  // the harness tree carries nothing of the app's.
  const e2e = mode === 'e2e'
  const root = e2e ? resolve(__dirname, 'e2e/fixture/harness') : __dirname
  return {
    root,
    // The harness is served from the fixture's own prefix, so its assets are
    // asked for there too.
    base: e2e ? '/__fixture__/harness/' : '/',
    plugins: [
      !e2e && {
        name: 'ciaobot-frontend-build',
        apply: 'build',
        enforce: 'post',
        generateBundle(_, bundle) {
          const index = bundle['index.html']
          if (index?.type !== 'asset') this.error('Missing app shell')
          // The final HTML references content-hashed JS and CSS, including
          // the entry chunk's graph. Identical rebuilds keep the same ID.
          const html = String(index.source)
          const id = createHash('sha256').update(html).digest('hex')
          index.source = html.replace('</head>', `<meta name="ciao-build" content="${id}"></head>`)
          this.emitFile({ type: 'asset', fileName: 'frontend-build.txt', source: id })
        },
      },
      vue({
        // Leave root-absolute template URLs (`src="/brand/ciaobot-wordmark.png"`, all in `public/`) as plain URLs
        // instead of compiling them into imports; the build serves them from `public/` either way.
        template: { transformAssetUrls: { includeAbsolute: false } },
      }),
    ],
    resolve: {
      alias: { '@': resolve(__dirname, 'src') },
    },
    build: {
      outDir: e2e
        ? resolve(__dirname, 'e2e/fixture/harness-dist')
        : resolve(__dirname, '../ciao/web/static'),
      emptyOutDir: true,
      // The app is ES2022 (tsconfig `target`, and it calls `Object.hasOwn`), so
      // the bundle is too. Vite 6's default target is ES2020, which makes
      // esbuild lower `x ||= y` in dependencies, and esbuild 0.25 miscompiles
      // that lowering under minification when `x` is an uninitialised `let`:
      // it drops the declaration and assigns an undeclared name. xterm 6's
      // DECRQM handler is written that way, so every `CSI ? Ps $ p` query a
      // TUI sends threw a ReferenceError mid-parse and wedged the screen.
      // `src/lib/__tests__/terminalBundle.test.ts` replays that transform.
      target: 'es2022',
      rollupOptions: e2e ? { input: { harness: resolve(root, 'index.html') } } : {
        output: {
          // Direct chat imports these controls synchronously. Compress them
          // together while keeping the chunk lazy on Home.
          onlyExplicitManualChunks: true,
          manualChunks(id) {
            if (/\/components\/(Composer(AttachmentChip|ImageChip|DropOverlay|UploadProgress)\.vue|SlashCommandPicker\.vue|slashCommands\.css)/.test(id)) return 'composer-tools'
          },
        },
      },
    },
    test: {
      // `e2e/` holds Playwright specs. They share vitest's default `*.spec.ts`
      // naming but import `@playwright/test`, which throws the moment vitest
      // loads it — and a suite that reports "4 files failed, 1168 tests passed"
      // is the kind of green-with-red that people learn to scroll past.
      exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**', '**/*.stories.*', '.storybook/**'],
      // A ceiling, not a target. Many component tests `await import()` a view
      // whose first import compiles it and its whole import tree inside the
      // test's own budget. Under the full parallel suite that ran past vitest's
      // 5 s default on slow runners (ChatLayout,
      // ChatPanel*, PaneHeaderBrand), and a timed-out test left its mounted
      // layout's key handlers behind for the tests after it. A test that is
      // genuinely slow is still caught; one that hangs still fails.
      testTimeout: 20_000,
      setupFiles: ['./src/testSetup.ts'],
    },
    server: {
      allowedHosts: true,
      proxy: {
        // Object form keeps changeOrigin off so the browser's Host header
        // reaches the backend; its same-origin check compares Origin against
        // Host, and the string shorthand rewrites Host to the target, turning
        // every dev-server write request into a 403.
        '/api': { target: backendUrl },
        '/ws': { target: backendWsUrl, ws: true },
      },
    },
  }
})
