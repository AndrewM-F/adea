import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { tanstackStart } from '@tanstack/solid-start/plugin/vite'
import viteSolid from 'vite-plugin-solid'
import tailwindcss from '@tailwindcss/postcss'
import {
  CLIENT_ASSET_ASSET_PATTERN,
  CLIENT_ASSET_CHUNK_PATTERN,
  CLIENT_ASSET_MANIFEST_FILE,
  clientAssetAssetEvidenceKey,
  clientAssetChunkEvidenceKey,
  createClientAssetManifest,
} from '@adea-ai/app-framework/client-asset-manifest'
import { forbiddenClientModule, PUBLIC_ENV_NAMES } from './start/client-policy.mjs'
import { adeaTailwindSources } from './start/tailwind-sources.ts'

const root = fileURLToPath(new URL('.', import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')

function protectClientGraph(): Plugin {
  return {
    name: 'adea-start-client-boundary',
    apply: 'build',
    configResolved() {
      rmSync(new URL('./dist-desktop/.checks/client-modules.json', import.meta.url), {
        force: true,
      })
      rmSync(new URL('./dist-desktop/.checks/client-rendered-modules.json', import.meta.url), {
        force: true,
      })
    },
    generateBundle(_options, bundle) {
      if (this.environment.name !== 'client') return
      const modules = new Set<string>()
      const renderedModules = new Set<string>()
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        for (const [id, module] of Object.entries(output.modules)) {
          if (forbiddenClientModule(id))
            this.error(`Server-only or framework-server module in client: ${id}`)
          // Keep portable evidence, not absolute build-machine paths.
          const portableId = id
            .replaceAll('\\', '/')
            .replace(repositoryRoot, '<repository>/')
            .replace(/^.*\/node_modules\//, '<dependencies>/')
          modules.add(portableId)
          // Rolldown also records wholly tree-shaken modules with zero bytes.
          if (module.renderedLength > 0) renderedModules.add(portableId)
        }
      }
      mkdirSync(new URL('./dist-desktop/.checks/', import.meta.url), { recursive: true })
      writeFileSync(
        new URL('./dist-desktop/.checks/client-modules.json', import.meta.url),
        JSON.stringify([...modules].toSorted())
      )
      writeFileSync(
        new URL('./dist-desktop/.checks/client-rendered-modules.json', import.meta.url),
        JSON.stringify([...renderedModules].toSorted())
      )
    },
  }
}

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
  const shared = globalThis as typeof globalThis & { [key: symbol]: Map<string, number> }
  const namingEvidence = (shared[evidenceKey] ??= new Map<string, number>())
  const record = (key: string) => namingEvidence.set(key, (namingEvidence.get(key) ?? 0) + 1)
  const output = {
    assetFileNames(asset: { name?: string | null }) {
      record(clientAssetAssetEvidenceKey(asset))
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
      const config = this.environment.config
      outputDirectory = resolve(config.root, config.build.outDir)
    },
    async writeBundle(options, bundle) {
      const candidate = createClientAssetManifest(
        bundle,
        {
          assetFileNames: CLIENT_ASSET_ASSET_PATTERN,
          chunkFileNames: CLIENT_ASSET_CHUNK_PATTERN,
          entryFileNames: CLIENT_ASSET_CHUNK_PATTERN,
        },
        namingEvidence
      )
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
  /^@tanstack\/solid/,
  /^lucide-solid/,
  /^@kobalte\//,
  /^@solid-primitives\//,
]
const clientAssets = clientAssetManifest()

const livePort = Number(process.env.ADEA_LIVE_VITE_PORT ?? 5179)

/**
 * Desktop build of the single UI. The shell serves this static TanStack Start
 * SPA output from loopback (`http://127.0.0.1:4789`), which is the trusted
 * desktop origin. It is the same source, styles, and router as the deployed web
 * app. The desktop build retains native workspace components and supplies the
 * cloud origin constant used for its API base and session broker.
 *
 * `ADEA_DESKTOP_CLOUD_ORIGIN` is required: `apps/desktop/scripts/client.mjs`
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
          replacement: fileURLToPath(new URL('./src/start/server-only-shim.mjs', import.meta.url)),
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
      client: { build: { rolldownOptions: { output: clientAssets.output } } },
    },
    plugins: [
      // SPA mode prerenders the static shell the shell's local server serves;
      // the router hydrates it client-side with no server runtime.
      tanstackStart({
        srcDirectory: './src/start',
        spa: { enabled: true, maskPath: '/', prerender: { enabled: true, outputPath: '/index' } },
      }),
      viteSolid({ ssr: true }),
      adeaTailwindSources(root),
      protectClientGraph(),
      clientAssets.plugin,
    ],
  }
})
