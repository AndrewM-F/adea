import { resolve } from 'node:path'

// Build locally only. This writes a Worker module to the caller-selected output directory; it does
// not choose bindings, credentials, an account, a route, or deploy anything.
const outdir = process.argv[2]
if (!outdir) throw new Error('Pass an output directory for the dedicated Sim Worker')
const frame = await Bun.build({
  entrypoints: ['apps/web/src/lib/sim-host-entry.ts'],
  target: 'browser',
})
if (!frame.success || frame.outputs.length !== 1) throw new Error('Sim bootstrap build failed')
const bootstrap = await frame.outputs[0]!.text()
const worker = await Bun.build({
  entrypoints: ['apps/web/src/server/sim-host-deployment.ts'],
  outdir: resolve(outdir),
  target: 'node',
  conditions: ['react-server'],
  plugins: [
    {
      name: 'sim-frame-bootstrap',
      setup(build) {
        build.onResolve({ filter: /^sim:frame-bootstrap$/ }, () => ({
          path: 'bootstrap',
          namespace: 'sim',
        }))
        build.onLoad({ filter: /.*/, namespace: 'sim' }, () => ({
          contents: `export default ${JSON.stringify(bootstrap)}`,
          loader: 'js',
        }))
      },
    },
  ],
})
if (!worker.success) throw new AggregateError(worker.logs, 'Sim Worker build failed')
