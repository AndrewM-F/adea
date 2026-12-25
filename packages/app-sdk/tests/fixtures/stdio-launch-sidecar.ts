// A sidecar that runs `COMMAND` (a script) for each harness session. It says `preparing` for each
// session, and with `WAIT` starts the command only once its own stdin says so.
import { relayStdioLaunch, serveStdioLaunches } from '../../src/sidecar'

if (process.argv[2] === 'launch') process.exit(await relayStdioLaunch())

const go = Promise.withResolvers<void>()
if (!process.env.WAIT) go.resolve()
const { stdio } = await serveStdioLaunches(async () => {
  console.log('preparing')
  await go.promise
  return {
    command: process.execPath,
    args: ['-e', process.env.COMMAND ?? ''],
    env: { PATH: process.env.PATH ?? '', MARKER: process.env.MARKER ?? '' },
  }
})
console.log(JSON.stringify(stdio))
for await (const _ of process.stdin) go.resolve()
process.exit(0)
