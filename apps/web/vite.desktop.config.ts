import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { defineConfig, normalizePath, type Plugin } from 'vite'
import { tanstackStart } from '@tanstack/solid-start/plugin/vite'
import tailwindcss from '@tailwindcss/postcss'
import {
  CLIENT_ASSET_ASSET_PATTERN,
  CLIENT_ASSET_CHUNK_PATTERN,
  CLIENT_ASSET_MANIFEST_FILE,
  clientAssetAssetEvidenceKey,
  clientAssetChunkEvidenceKey,
} from '@adea-ai/app-framework/client-asset-manifest'
import {
  createDesktopClientAssetManifest,
  desktopClientAssetSourceEvidenceKey,
} from './start/desktop-client-manifest.ts'
import {
  betterAuthBrowserEnv,
  clientCodeSplitting,
  protectClientGraph,
  trimZodLocales,
} from './start/client-bundle.ts'
import { PUBLIC_ENV_NAMES } from './start/client-policy.ts'
import { lucideIconData } from './start/lucide-icon-data.ts'
import { solidPlugins } from './start/solid-compile.ts'
import { compressDesktopDevChunks } from './start/compress-desktop-dev-chunks.ts'
import { desktopPreloadDependencies } from './start/desktop-preload-dependencies.ts'
import { holdUpdatesDuringPull } from './start/hold-updates-during-pull.ts'
import { adeaTailwindSources } from './start/tailwind-sources.ts'
import { themeStylesheets } from './start/theme-stylesheets.ts'

const root = fileURLToPath(new URL('.', import.meta.url))
type ChunkNaming = {
  name: string
  isEntry: boolean
  facadeModuleId?: string | null
  moduleIds?: readonly string[]
}

/**
 * Hashed client output names plus the generated `client-assets-manifest.json`
 * (`{ path, sha256 }` per hashed file) that lets the desktop shell serve them
 * with `immutable` caching after verifying each digest. The framework's
 * manifest only admits `/assets/<name>-<hash>` files produced through these
 * exact naming callbacks, which is why the desktop client emits to `assets/`.
 */
function clientAssetManifest() {
  // Vite evaluates this config module more than once per build, and the
  // resolved output callbacks and the plugin can come from different copies,
  // so the evidence lives on one process-wide map, cleared at each client build.
  const evidenceKey = Symbol.for('adea.desktop.client-asset-naming-evidence')
  const sourceEvidenceKey = Symbol.for('adea.desktop.client-asset-source-evidence')
  const shared = globalThis as typeof globalThis & { [key: symbol]: Map<string, number> }
  const namingEvidence = (shared[evidenceKey] ??= new Map<string, number>())
  const sourceEvidence = (shared[sourceEvidenceKey] ??= new Map<string, number>())
  const record = (key: string) => namingEvidence.set(key, (namingEvidence.get(key) ?? 0) + 1)
  const output = {
    assetFileNames(asset: { name?: string | null; source: string | Uint8Array }) {
      record(clientAssetAssetEvidenceKey(asset))
      const sourceKey = desktopClientAssetSourceEvidenceKey(asset)
      if (sourceKey) sourceEvidence.set(sourceKey, (sourceEvidence.get(sourceKey) ?? 0) + 1)
      return CLIENT_ASSET_ASSET_PATTERN
    },
    chunkFileNames(chunk: ChunkNaming) {
      record(clientAssetChunkEvidenceKey(chunk))
      return CLIENT_ASSET_CHUNK_PATTERN
    },
    entryFileNames(chunk: ChunkNaming) {
      record(clientAssetChunkEvidenceKey(chunk))
      return CLIENT_ASSET_CHUNK_PATTERN
    },
  }
  let outputDirectory: string | undefined
  const plugin: Plugin = {
    name: 'adea-desktop-client-asset-manifest',
    apply: 'build',
    enforce: 'post',
    applyToEnvironment: (environment) => environment.name === 'client',
    configResolved(config) {
      if (config.publicDir && existsSync(join(config.publicDir, CLIENT_ASSET_MANIFEST_FILE)))
        throw new Error('The client asset manifest path is reserved for generated build output')
    },
    buildStart() {
      namingEvidence.clear()
      sourceEvidence.clear()
      const config = this.environment.config
      outputDirectory = resolve(config.root, config.build.outDir)
    },
    async writeBundle(options, bundle) {
      const candidate = createDesktopClientAssetManifest(bundle, namingEvidence, sourceEvidence)
      const directory = options.dir ? resolve(options.dir) : outputDirectory
      if (!directory) throw new Error('The client asset output directory is unavailable')
      // Hash what was written, after every plugin's final transform.
      const assets = await Promise.all(
        candidate.assets.map(async ({ path }) => ({
          path,
          sha256: createHash('sha256')
            .update(await readFile(join(directory, path.slice(1))))
            .digest('hex'),
        }))
      )
      await writeFile(
        join(directory, CLIENT_ASSET_MANIFEST_FILE),
        JSON.stringify({ ...candidate, assets })
      )
    },
  }
  return { output, plugin }
}

/** Packages that ship Solid source and must pass through Vite in dev SSR. */
const LIVE_SSR_INLINE = [
  /^@adea-ai\//,
  /^solid-js/,
  /^@solidjs\//,
  /^@tanstack\/solid/,
  /^@lucide\/solid/,
  /^@kobalte\//,
  /^@solid-primitives\//,
]
const clientAssets = clientAssetManifest()

/**
 * The desktop client's own route tree: every route but the `_remote` pages, Octy's phone and browser
 * app. The shell serves only `/` to its window and nothing in the workspace links to those pages, so
 * here they would be dead weight, and their route entries would load at startup. The tree is
 * generated outside `src`, so the committed one (and the route types) stay whole for the web build.
 */
const DESKTOP_ROUTE_TREE = normalizePath(
  fileURLToPath(new URL('./.checks/routeTree.desktop.gen.ts', import.meta.url))
)
const DESKTOP_ROUTES = {
  generatedRouteTree: DESKTOP_ROUTE_TREE,
  routeFileIgnorePattern: '^_remote(?:\\.tsx)?$',
}

/** Points the router at that tree. The live dev server (`desktop:live`) keeps the committed one. */
function desktopRouteTree(): Plugin {
  return {
    name: 'adea-desktop-route-tree',
    apply: 'build',
    enforce: 'pre',
    resolveId(source, importer) {
      return source === './routeTree.gen' && importer?.endsWith('/src/start/router.tsx')
        ? DESKTOP_ROUTE_TREE
        : null
    },
  }
}

const livePort = Number(process.env.ADEA_LIVE_VITE_PORT ?? 5179)

/**
 * Desktop build of the single UI. The shell serves this static TanStack Start
 * SPA output from loopback (`http://127.0.0.1:4789`), which is the trusted
 * desktop origin. It is the same source, styles, and router as the deployed web
 * app. The desktop build retains native workspace components and supplies the
 * cloud origin constant used for its API base and session broker.
 *
 * `ADEA_DESKTOP_CLOUD_ORIGIN` is required: `apps/desktop/scripts/client.ts`
 * validates it from the canonical `cloud-config.mjs` before invoking this
 * config, so no build can silently bake an unapproved origin.
 */
export default defineConfig(({ command, mode }) => {
  const cloudOrigin = process.env.ADEA_DESKTOP_CLOUD_ORIGIN ?? ''
  if (mode === 'production' && !cloudOrigin) {
    throw new Error(
      'ADEA_DESKTOP_CLOUD_ORIGIN is required for the desktop client build (run it through apps/desktop)'
    )
  }
  return {
    root,
    // No automatic environment-variable prefixes: public values are enumerated below.
    envPrefix: [],
    publicDir: 'public',
    // The Cloudflare plugin externalizes `ssr` dependencies; without it the
    // prerender environment has to bundle them itself (the same `noExternal`
    // setting that plugin applies), or CSS `@import` resolution fails.
    //
    // Live development (`bun run desktop:live`) serves the same config from Vite's
    // dev server. There, inlining every dependency breaks CommonJS server packages
    // (pg), so only the Solid source packages are inlined.
    ssr: { noExternal: command === 'serve' ? LIVE_SSR_INLINE : true },
    server: {
      host: '127.0.0.1',
      port: livePort,
      strictPort: true,
      // The window loads the shell origin, which proxies every request here; the
      // HMR socket connects to this server directly.
      hmr: { host: '127.0.0.1', port: livePort, clientPort: livePort },
      // Compile the app shell while the desktop starts, so the first window loads sooner.
      warmup: {
        clientFiles: [
          './src/start/client.tsx',
          './src/start/router.tsx',
          './src/start/routes/index.tsx',
        ],
      },
    },
    resolve: {
      dedupe: ['solid-js'],
      alias: [
        {
          find: /^server-only$/,
          replacement: fileURLToPath(new URL('./src/start/server-only-shim.ts', import.meta.url)),
        },
      ],
    },
    define: {
      ...Object.fromEntries(
        PUBLIC_ENV_NAMES.map((key) => [
          `process.env.${key}`,
          JSON.stringify(process.env[key]) ?? 'undefined',
        ])
      ),
      __ADEA_DESKTOP_CLOUD_ORIGIN__: JSON.stringify(cloudOrigin),
      __ADEA_DESKTOP_COMPONENTS__: true,
      // Served by the Vite dev server only for the developer app, Adea (Dev) (`bun run desktop:live`).
      __ADEA_DEVELOPER_APP__: command === 'serve',
      __ADEA_E2E_WORKSPACE_LANE__: false,
    },
    css: { postcss: { plugins: [tailwindcss()] } },
    build: {
      outDir: 'dist-desktop',
      // `assets/`, not the web build's `start-assets/`: the shell serves these
      // hashed files `immutable` from the manifest, which only admits `/assets/`,
      // and answers a missing `/assets/*` path 404 rather than with index.html.
      assetsDir: 'assets',
      sourcemap: false,
      emptyOutDir: true,
      // A font subset inlined as a data URL is parsed with the render-blocking
      // stylesheet on every launch; as a file it loads only when the face is used.
      assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
    },
    environments: {
      // The web build's chunk groups: the same client graph, so the same startup split.
      client: {
        build: {
          rolldownOptions: {
            output: { ...clientAssets.output, codeSplitting: clientCodeSplitting },
          },
        },
      },
    },
    plugins: [
      holdUpdatesDuringPull(),
      desktopPreloadDependencies(),
      desktopRouteTree(),
      // SPA mode prerenders the static shell the shell's local server serves;
      // the router hydrates it client-side with no server runtime.
      tanstackStart({
        srcDirectory: './src/start',
        ...(command === 'build' ? { router: DESKTOP_ROUTES } : {}),
        spa: { enabled: true, maskPath: '/', prerender: { enabled: true, outputPath: '/index' } },
      }),
      // The workspace route mounts inside `ClientOnly`, so its modules compile without
      // the hydration helpers, as in the web build (start/solid-compile.ts).
      // Lucide icons as data drawn by one shared component (start/lucide-icon-data.ts).
      lucideIconData(),
      ...solidPlugins(),
      trimZodLocales(),
      betterAuthBrowserEnv(),
      adeaTailwindSources(root),
      themeStylesheets(),
      protectClientGraph(),
      compressDesktopDevChunks(),
      clientAssets.plugin,
    ],
  }
})
