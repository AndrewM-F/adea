import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'vite'

/**
 * Serves `src/service-worker/octy-sw.ts` as `/octy-sw.js`: one self-contained classic script at the
 * root, because a service worker only controls pages below its own path. The app's own bundle keeps
 * its modules apart from it. The dev server builds it on request.
 */
const ENTRY = fileURLToPath(new URL('../src/service-worker/octy-sw.ts', import.meta.url))
const FILE = 'octy-sw.js'

export async function buildServiceWorker(minify = true): Promise<string> {
  const result = await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    publicDir: false,
    build: {
      write: false,
      minify,
      target: 'es2023',
      rolldownOptions: { input: ENTRY, output: { format: 'iife', entryFileNames: FILE } },
    },
  })
  const [bundle] = Array.isArray(result) ? result : [result]
  const output = bundle && 'output' in bundle ? bundle.output : []
  const [script] = output
  if (output.length !== 1 || script?.type !== 'chunk')
    throw new Error('The service worker must build to one script')
  return script.code
}

export function serviceWorker(): Plugin {
  return {
    name: 'octy-service-worker',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split('?')[0] !== `/${FILE}`) return next()
        buildServiceWorker(false).then((code) => {
          response.setHeader('content-type', 'text/javascript; charset=utf-8')
          response.setHeader('cache-control', 'no-store')
          response.end(code)
        }, next)
      })
    },
    async generateBundle() {
      if (this.environment.name !== 'client') return
      this.emitFile({ type: 'asset', fileName: FILE, source: await buildServiceWorker() })
    },
  }
}
