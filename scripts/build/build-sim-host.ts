import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

export interface SimHostBuildOptions {
  build?: typeof Bun.build
  signal?: AbortSignal
}
// The bundler is a native port. It cannot acknowledge cancellation until its
// current build settles, so the next build never starts after interruption.
export function buildSimHostEffect(
  outdir: string | undefined,
  { build = Bun.build }: SimHostBuildOptions = {}
) {
  return Effect.gen(function* () {
    const output = yield* hostSync(() => {
      if (!outdir) throw new Error('Pass an output directory for the dedicated Sim Worker')
      return resolve(outdir)
    })
    const frame = yield* hostNative(() =>
      // Bun 1.5 resolves the workspace package's "import" export (dist/) instead of its
      // "development" source export when dist has not been built, so name the condition.
      build({
        entrypoints: ['apps/web/src/lib/sim-host-entry.ts'],
        target: 'browser',
        conditions: ['development'],
      })
    )
    const artifact = yield* hostSync(() => {
      if (!frame.success || frame.outputs.length !== 1)
        throw new Error('Sim bootstrap build failed')
      return frame.outputs[0]!
    })
    const bootstrap = yield* hostNative(() => artifact.text())
    const worker = yield* hostNative(() =>
      build({
        entrypoints: ['apps/web/src/server/sim-host-deployment.ts'],
        outdir: output,
        target: 'node',
        conditions: ['react-server', 'development'],
        plugins: [
          {
            name: 'sim-frame-bootstrap',
            setup(builder) {
              builder.onResolve({ filter: /^sim:frame-bootstrap$/ }, () => ({
                path: 'bootstrap',
                namespace: 'sim',
              }))
              builder.onLoad({ filter: /.*/, namespace: 'sim' }, () => ({
                contents: `export default ${JSON.stringify(bootstrap)}`,
                loader: 'js',
              }))
            },
          },
        ],
      })
    )
    yield* hostSync(() => {
      if (!worker.success) throw new AggregateError(worker.logs, 'Sim Worker build failed')
    })
  })
}
export const buildSimHost = (outdir: string | undefined, options: SimHostBuildOptions = {}) =>
  runHostEffect(buildSimHostEffect(outdir, options), options.signal)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await runHostMain(buildSimHostEffect(process.argv[2]))
