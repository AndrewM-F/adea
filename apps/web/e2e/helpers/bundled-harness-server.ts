// Builds module-only Playwright harnesses once instead of serving them from a Vite dev server.
//
// A Vite dev server sends a harness page as its unbundled module graph: the
// ChatView harness is about 3,000 requests per page load, and every Playwright
// test opens a fresh browser context with an empty HTTP cache, so each test
// paid several seconds (about 8s on the CI runners) before its first
// assertion. Building the harness entries once and serving the output cuts a
// page load to a handful of requests.
//
// Two compiles exist, matching the two ways the harnesses were served:
// - A spec's own fixture server (`startBundledHarnessServer`): development
//   mode, the `solid`/`browser`/`development` resolve conditions, a
//   deduplicated solid-js and no minification.
// - The app's dev server (`app: true`, used by app-harness-test.ts): the app's
//   client compile, meaning its Solid plugins, Tailwind PostCSS, aliases and
//   public defines.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve, sep } from 'node:path'
import tailwindcss from '@tailwindcss/postcss'
import { build, type InlineConfig, type Manifest, type Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'

import { PUBLIC_ENV_NAMES } from '../../start/client-policy.ts'
import { solidPlugins } from '../../start/solid-compile'
import { adeaTailwindSources } from '../../start/tailwind-sources'

export interface BundledHarnessServer {
  /** The server origin, such as http://127.0.0.1:41234 */
  readonly origin: string
  close(): Promise<void>
}

/** One built harness entry: its script and the stylesheets it imports, relative to the base. */
export interface BuiltHarnessModule {
  readonly file: string
  readonly css: readonly string[]
}

export interface BuiltHarnesses {
  /** The built entry for each requested key. */
  readonly modules: ReadonlyMap<string, BuiltHarnessModule>
  /** A built file by its path from the output root; never a file outside it or the manifest. */
  file(pathname: string): { body: Buffer; contentType: string } | undefined
  dispose(): void
}

export interface BuildHarnessOptions {
  /** Build with the app's client compile, as the app's dev server served the harness. */
  readonly app?: boolean
  /** The public path the built files are served under. Defaults to `/`. */
  readonly base?: string
}

const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

// Tailwind caches compilers per process by input path and the literal base option. Give each build
// a distinct spelling of the same directory so its scanner emits the complete stylesheet again.
let buildCount = 0

// The app's client compile, as apps/web/vite.config.ts applies it to the browser environment.
function appConfig(root: string, tailwindBase: string): InlineConfig {
  const betterAuthBrowserEnv: Plugin = {
    name: 'adea-better-auth-browser-env',
    enforce: 'pre',
    resolveId(source) {
      if (source === '@better-auth/core/env')
        return resolve(root, 'start/better-auth-browser-env.ts')
      return null
    },
  }
  return {
    envPrefix: [],
    // A clean CI shard has no stylesheet left by the app build in another job.
    plugins: [...solidPlugins(), betterAuthBrowserEnv, adeaTailwindSources(root)],
    css: { postcss: { plugins: [tailwindcss({ base: tailwindBase, optimize: false })] } },
    resolve: {
      dedupe: ['solid-js'],
      alias: [
        { find: /^server-only$/, replacement: resolve(root, 'src/start/server-only-shim.ts') },
      ],
    },
    define: {
      ...Object.fromEntries(
        PUBLIC_ENV_NAMES.map((key: string) => [
          `process.env.${key}`,
          JSON.stringify(process.env[key]) ?? 'undefined',
        ])
      ),
      __ADEA_DESKTOP_CLOUD_ORIGIN__: JSON.stringify(''),
      // The dev server sets this, and the dev server served these harnesses.
      __ADEA_DESKTOP_COMPONENTS__: JSON.stringify(true),
    },
  }
}

/**
 * Builds harness entries in development mode.
 *
 * @param harnesses maps a key (such as a page path) to its entry module, absolute or relative to apps/web.
 */
export async function buildHarnesses(
  harnesses: Readonly<Record<string, string>>,
  options: BuildHarnessOptions = {}
): Promise<BuiltHarnesses> {
  const root = resolve(process.cwd(), 'apps/web')
  const outDir = mkdtempSync(join(tmpdir(), 'adea-harness-build-'))
  // A private cache directory, so this build never touches node_modules/.vite that the managed
  // dev server owns.
  const cacheDir = mkdtempSync(join(tmpdir(), 'adea-harness-cache-'))
  const entries = Object.entries(harnesses).map(([key, entry], index) => ({
    key,
    name: `harness-${index}`,
    source: resolve(root, entry),
  }))
  try {
    const compile: InlineConfig = options.app
      ? appConfig(root, process.cwd() + '/.'.repeat(++buildCount))
      : {
          plugins: [solid()],
          resolve: { dedupe: ['solid-js'], conditions: ['solid', 'browser', 'development'] },
        }
    await build({
      ...compile,
      plugins: compile.plugins,
      configFile: false,
      root,
      cacheDir,
      mode: 'development',
      base: options.base ?? '/',
      // These module-only fixtures serve no public assets.
      publicDir: false,
      logLevel: 'error',
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        sourcemap: false,
        manifest: true,
        reportCompressedSize: false,
        rollupOptions: {
          input: Object.fromEntries(entries.map(({ name, source }) => [name, source])),
        },
      },
    })
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true })
    throw error
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }

  const manifest = JSON.parse(
    readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')
  ) as Manifest
  // With several entries in one build, modules they share move to shared chunks, and a shared
  // chunk's stylesheet is listed on that chunk, not on the entry. An entry's stylesheets are its
  // own plus those of every chunk it imports, imported chunks first, as the page would apply them.
  const stylesheets = (chunkKey: string, seen = new Set<string>()): string[] => {
    if (seen.has(chunkKey)) return []
    seen.add(chunkKey)
    const chunk = manifest[chunkKey]!
    return [
      ...(chunk.imports ?? []).flatMap((imported) => stylesheets(imported, seen)),
      ...(chunk.css ?? []),
    ]
  }
  const modules = new Map<string, BuiltHarnessModule>()
  for (const { key, name } of entries) {
    const chunkKey = Object.keys(manifest).find(
      (item) => manifest[item]!.isEntry && manifest[item]!.name === name
    )
    if (!chunkKey) throw new Error(`The harness build has no entry for ${key}`)
    modules.set(key, {
      file: manifest[chunkKey]!.file,
      css: [...new Set(stylesheets(chunkKey))],
    })
  }
  return {
    modules,
    file(pathname) {
      const file = normalize(join(outDir, pathname))
      if (!file.startsWith(outDir + sep) || file.includes(`${sep}.vite${sep}`)) return undefined
      try {
        return {
          body: readFileSync(file),
          contentType: contentTypes[extname(file)] ?? 'application/octet-stream',
        }
      } catch {
        return undefined
      }
    },
    dispose() {
      rmSync(outDir, { recursive: true, force: true })
    },
  }
}

/** The app's public directory: the Octy face and brand marks its components load by path. */
const APP_PUBLIC_DIR = resolve(process.cwd(), 'apps/web/public')

/** A file from the app's public directory, as the app's own servers answer it. */
function appPublicFile(pathname: string): { body: Buffer; contentType: string } | undefined {
  const path = normalize(join(APP_PUBLIC_DIR, pathname))
  if (!path.startsWith(APP_PUBLIC_DIR + sep) || !existsSync(path) || !statSync(path).isFile())
    return undefined
  return {
    body: readFileSync(path),
    contentType: contentTypes[extname(path)] ?? 'application/octet-stream',
  }
}

/**
 * Builds each harness entry and serves it at its path on an ephemeral loopback port. Each harness
 * path answers with a small HTML page that loads its entry, the app's public files are served as
 * the app serves them, and any other unknown path is a 404.
 *
 * @param harnesses maps a page path (such as `/__lead-roles`) to its entry module, relative to apps/web.
 * @param options `app` builds with the app's client compile, so the harness has the app's styles.
 */
export async function startBundledHarnessServer(
  harnesses: Readonly<Record<string, string>>,
  options: Pick<BuildHarnessOptions, 'app'> = {}
): Promise<BundledHarnessServer> {
  const built = await buildHarnesses(harnesses, options)
  const pages = new Map<string, string>()
  for (const [path, module] of built.modules) {
    const styles = module.css.map((file) => `<link rel="stylesheet" href="/${file}">`)
    // The page has no icon of its own; without one the browser asks for /favicon.ico, this server
    // answers 404, and Chromium reports that as a console error.
    pages.set(
      path,
      // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- `styles` and `module.file` are file names from this build's own Vite manifest, never request input.
      `<html><head><link rel="icon" href="data:,">${styles.join('')}</head><body><div id="harness-root"></div><script type="module" src="/${module.file}"></script></body></html>`
    )
  }

  const server: Server = createHttpServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://harness').pathname)
    const page = [...pages].find(
      ([path]) => pathname === path || pathname.startsWith(`${path}/`)
    )?.[1]
    if (page) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(page)
      return
    }
    const file = built.file(pathname) ?? appPublicFile(pathname)
    if (file) {
      response.writeHead(200, { 'Content-Type': file.contentType })
      response.end(file.body)
      return
    }
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Not found')
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    built.dispose()
    throw new Error('The harness server did not bind')
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      built.dispose()
    },
  }
}
