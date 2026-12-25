import { fileURLToPath } from 'node:url'
import { defineConfig, type ConfigEnv, type UserConfig } from 'vite'
import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/solid-start/plugin/vite'
import tailwindcss from '@tailwindcss/postcss'
import {
  betterAuthBrowserEnv,
  clientCodeSplitting,
  protectClientGraph,
  trimZodLocales,
} from './start/client-bundle.ts'
import { PUBLIC_ENV_NAMES } from './start/client-policy.ts'
import { publicFontAssetDirectories } from './start/public-font-assets.ts'
import { serviceWorker } from './start/service-worker.ts'
import { solidPlugins } from './start/solid-compile.ts'
import { lucideDevShimCheck } from './start/lucide-dev-shim-check.ts'
import { lucideIconData } from './start/lucide-icon-data.ts'
import { adeaTailwindSources } from './start/tailwind-sources.ts'
import { themeStylesheets } from './start/theme-stylesheets.ts'

const root = fileURLToPath(new URL('.', import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')

/**
 * Dev-only alias for the bare `@lucide/solid` specifier. The package's barrel
 * statically imports the whole icon catalogue, so the default resolution
 * (through the `solid` condition to the source tree) floods dev: ~2,100 icon
 * requests per fresh browser context (7-10s hydration minimum, 30-120s cold
 * server transforms) and a ~1,900-module SSR graph compiled on first render.
 * Pre-bundling is not an option: vite's optimizer cannot compile Solid JSX,
 * and a client-compiled artifact cannot be mixed with the SSR render anyway
 * (hydration then throws "Failed attempt to create new DOM elements during
 * hydration").
 *
 * `start/lucide-solid-dev-shim.tsx` re-exports the icon names required by the
 * statically linked app and shared-UI modules, as deep imports. Vite serves the
 * package as ESM, so a root-barrel import links all static re-exports even when
 * the app selects one public name. Literal dynamic imports are preflighted but
 * never loaded or executed by the check. Both dev environments use the same
 * shim, so they compile the same source modules (hydration matches). The `.jsx` extension keeps the shim outside vite's
 * optimizable-entry set, so no optimizeDeps include or discovery can pre-bundle
 * it. The production build never sees the alias: it keeps resolving the `solid`
 * condition directly and tree-shakes the barrel as before. The shim is held in
 * lock-step with the sources by `scripts/checks/lucide-dev-shim.test.ts`.
 */
function lucideDevShimAlias() {
  return {
    find: /^@lucide\/solid$/,
    replacement: fileURLToPath(new URL('./start/lucide-solid-dev-shim.tsx', import.meta.url)),
  }
}

/**
 * What the browser suite's build (vite.e2e.config.ts) changes in the Worker the plugin writes: a
 * local-only name with no route or account, and its own local state. The app build passes none.
 */
export type WebConfigOptions = {
  /** Renames the Worker and removes its route, account and public URLs. */
  localWorkerName?: string
  persistState?: string
}

const LOCAL_REQUESTS_PER_MINUTE = 10_000

type LocalWorkerConfig = Record<string, unknown> & {
  ratelimits?: { simple: { limit: number } }[]
}

export const webConfig = ({ command }: ConfigEnv, options: WebConfigOptions = {}): UserConfig => ({
  root,
  // No automatic environment-variable prefixes: public values are enumerated below.
  envPrefix: [],
  environments: {
    ssr: {
      // Published Solid source must pass through viteSolid's SSR transform.
      // The dependency optimizer otherwise lowers JSX with React's runtime.
      optimizeDeps: { exclude: ['@adea-ai/ui'] },
    },
    client: {
      // The signed-in app and the Dev terminal import these packages only from
      // lazily loaded modules. Left to discovery, a cold dev server finds each
      // one after the page is already interactive, re-optimizes, and
      // full-reloads the page. That destroys the execution context of a test
      // in its first signed-in session, or wipes a mounted terminal harness.
      // Pre-bundling them at server start gives the first page load one stable
      // dependency graph.
      optimizeDeps: {
        include: [
          '@adea-ai/contracts',
          '@adea-ai/runtime-gateway-protocol/content-key',
          '@adea-ai/runtime-gateway-protocol/device-relay',
          '@adea-ai/runtime-gateway-protocol/device-sync',
          '@tanstack/solid-query',
          // Resolve terminal dependencies from their owning workspace, not the web app.
          '@adea-ai/dev-view > @xterm/addon-fit',
          // The pane imports search and WebGL only once a terminal is open. Discovered then, they
          // re-optimize every xterm module under a mounted pane, which stays on "connecting".
          '@adea-ai/dev-view > @xterm/addon-search',
          '@adea-ai/dev-view > @xterm/addon-webgl',
          '@adea-ai/dev-view > @xterm/addon-web-links',
          '@adea-ai/dev-view > @xterm/xterm',
          'solid-js',
          '@solidjs/web',
        ],
        // Home's WebP encoder loads its wasm beside its own module
        // (`new URL('*.wasm', import.meta.url)`); pre-bundling would move the
        // module away from the wasm file.
        exclude: ['@jsquash/webp'],
      },
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: clientCodeSplitting,
          },
        },
      },
    },
  },
  publicDir: 'public',
  server: {
    host: '127.0.0.1',
    port: Number(process.env.PORT ?? 3000),
    strictPort: false,
    // Linked dependency assets may live outside the workspace. Grant only the
    // four public font asset directories, never the package manager cache.
    fs: {
      strict: true,
      allow: [repositoryRoot, ...(command === 'serve' ? publicFontAssetDirectories() : [])],
    },
  },
  resolve: {
    dedupe: ['solid-js'],
    // `server-only` throws from its default entry; only Next's react-server
    // condition resolves it to an empty module, so the Workers SSR build would
    // crash at startup. Import specifiers stay in place as documentation, and
    // the real protection is the build-time client boundary check, which
    // rejects server modules from browser bundles outright.
    alias: [
      {
        find: /^server-only$/,
        replacement: fileURLToPath(new URL('./src/start/server-only-shim.ts', import.meta.url)),
      },
      // Dev-only: route @lucide/solid through the curated dev shim (see
      // lucideDevShimAlias above). The production build keeps the `solid`
      // condition so build output is unchanged.
      ...(command === 'serve' ? [lucideDevShimAlias()] : []),
    ],
  },
  // Never stringify process.env or expose server credentials through VITE_*.
  // Read only explicitly allowlisted, already-public variables supplied by CI.
  // The desktop cloud origin is deliberately empty here: the deployed web app
  // must never read it (the desktop runtime is the only consumer, and the
  // desktop build lane injects the approved value in vite.desktop.config.ts).
  define: {
    ...Object.fromEntries(
      PUBLIC_ENV_NAMES.map((key) => [
        `process.env.${key}`,
        JSON.stringify(process.env[key]) ?? 'undefined',
      ])
    ),
    __ADEA_DESKTOP_CLOUD_ORIGIN__: JSON.stringify(''),
    __ADEA_DESKTOP_COMPONENTS__: JSON.stringify(command === 'serve'),
    // Only the browser suite's server build (vite.e2e.config.ts) sets it (src/lib/workspace-lane.ts).
    __ADEA_E2E_WORKSPACE_LANE__: 'false',
  },
  css: { postcss: { plugins: [tailwindcss()] } },
  build: { assetsDir: 'start-assets', sourcemap: false },
  plugins: [
    // The plugin reads the deployment config so the manifest it generates and
    // the `.wrangler/deploy/config.json` redirect it writes both carry the
    // production Worker name, bindings, and asset settings. `main` is ignored
    // during dev; the plugin supplies the Start entry itself.
    cloudflare({
      configPath: fileURLToPath(new URL('./wrangler.jsonc', import.meta.url)),
      viteEnvironment: { name: 'ssr' },
      persistState: {
        path: options.persistState ?? fileURLToPath(new URL('./.wrangler/state', import.meta.url)),
      },
      remoteBindings: false,
      ...(options.localWorkerName || command === 'serve'
        ? {
            config: (worker: LocalWorkerConfig) => {
              // Every browser test calls from one local address and many start as a new guest, so a
              // local Worker counts far more calls a minute. A deployed build keeps wrangler.jsonc.
              for (const limiter of worker.ratelimits ?? [])
                limiter.simple.limit = LOCAL_REQUESTS_PER_MINUTE
              if (!options.localWorkerName) return
              worker.name = options.localWorkerName
              for (const key of ['routes', 'route', 'account_id'] as const) delete worker[key]
              worker.workers_dev = false
              worker.preview_urls = false
            },
          }
        : {}),
    }),
    tanstackStart({ srcDirectory: './src/start' }),
    // Lucide icons as data drawn by one shared component (start/lucide-icon-data.ts).
    lucideIconData(),
    ...solidPlugins(),
    trimZodLocales(),
    betterAuthBrowserEnv(),
    // The same reachable source graph checks the curated dev shim before the
    // web server starts, and again when source or shim files change.
    adeaTailwindSources(root, {
      watch: ['start/lucide-solid-dev-shim.tsx'],
      check: lucideDevShimCheck(root),
    }),
    themeStylesheets(),
    serviceWorker(),
    protectClientGraph(),
  ],
})

export default defineConfig((environment) => webConfig(environment))
