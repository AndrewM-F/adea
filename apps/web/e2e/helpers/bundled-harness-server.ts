// Serves module-only Playwright harnesses from one development build.
//
// A Vite dev server sends a harness page as its unbundled module graph: the
// ChatView harness is about 3,000 requests per page load, and every Playwright
// test opens a fresh browser context with an empty HTTP cache, so each test
// paid several seconds (about 8s on the CI runners) before its first
// assertion. Building the harness entries once per spec file and serving the
// output cuts a page load to a handful of requests.
//
// The build keeps what the dev server gave these harnesses: development mode,
// the same `solid`/`browser`/`development` resolve conditions, a deduplicated
// solid-js and no minification. Each harness path answers with a small HTML
// page that loads its entry; any other path is a 404, as it was before.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { build, type Manifest } from 'vite'
import solid from 'vite-plugin-solid'

export interface BundledHarnessServer {
  /** The server origin, such as http://127.0.0.1:41234 */
  readonly origin: string
  close(): Promise<void>
}

const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/**
 * Builds each harness entry and serves it at its path.
 *
 * @param harnesses maps a page path (such as `/__lead-roles`) to its entry module, relative to apps/web.
 */
export async function startBundledHarnessServer(
  harnesses: Readonly<Record<string, string>>
): Promise<BundledHarnessServer> {
  const root = resolve(process.cwd(), 'apps/web')
  const outDir = mkdtempSync(join(tmpdir(), 'adea-harness-build-'))
  // A private cache directory, so this build never touches node_modules/.vite that the managed
  // dev server owns.
  const cacheDir = mkdtempSync(join(tmpdir(), 'adea-harness-cache-'))
  const entries = Object.entries(harnesses).map(([path, entry], index) => ({
    path,
    name: `harness-${index}`,
    source: resolve(root, entry),
  }))
  try {
    await build({
      configFile: false,
      root,
      cacheDir,
      mode: 'development',
      // These module-only fixtures serve no public assets.
      publicDir: false,
      logLevel: 'error',
      plugins: [solid()],
      resolve: { dedupe: ['solid-js'], conditions: ['solid', 'browser', 'development'] },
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
    rmSync(cacheDir, { recursive: true, force: true })
    throw error
  }
  rmSync(cacheDir, { recursive: true, force: true })

  const manifest = JSON.parse(
    readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')
  ) as Manifest
  const pages = new Map<string, string>()
  for (const { path, name } of entries) {
    const chunk = Object.values(manifest).find((item) => item.isEntry && item.name === name)
    if (!chunk) throw new Error(`The harness build has no entry for ${path}`)
    const styles = (chunk.css ?? []).map((file) => `<link rel="stylesheet" href="/${file}">`)
    // The page has no icon of its own; without one the browser asks for /favicon.ico, this server
    // answers 404, and Chromium reports that as a console error.
    pages.set(
      path,
      `<html><head><link rel="icon" href="data:,">${styles.join('')}</head><body><div id="harness-root"></div><script type="module" src="/${chunk.file}"></script></body></html>`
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
    const file = normalize(join(outDir, pathname))
    if (file.startsWith(outDir + sep) && !file.includes(`${sep}.vite${sep}`)) {
      try {
        const body = readFileSync(file)
        response.writeHead(200, {
          'Content-Type': contentTypes[extname(file)] ?? 'application/octet-stream',
        })
        response.end(body)
        return
      } catch {
        // Fall through to the 404 below.
      }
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
    rmSync(outDir, { recursive: true, force: true })
    throw new Error('The harness server did not bind')
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      rmSync(outDir, { recursive: true, force: true })
    },
  }
}
