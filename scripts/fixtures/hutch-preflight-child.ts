import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, writeSync } from 'node:fs'

const [mode, statePath, readyPath] = process.argv.slice(2)
const previous = (() => {
  try {
    return Number(readFileSync(statePath, 'utf8')) || 0
  } catch {
    return 0
  }
})()
writeFileSync(statePath, String(previous + 1))

if (mode === 'resolve-failure') {
  process.stderr.write('paired artifact resolution fixture failure\n')
  process.exitCode = 37
} else if (mode === 'resolve-hang-once' && previous > 0) {
  process.stdout.write(`ADEA_HUTCH_BINARY=${process.execPath}\n`)
} else if (mode === 'success') {
  process.stdout.write(
    `args=${process.argv.slice(3).join(' ')} HUTCH_HOME=${process.env.HUTCH_HOME ?? ''}\n`
  )
} else if (mode === 'nonzero') {
  process.stderr.write('manifest integrity fixture failure\n')
  process.exitCode = 23
} else if (mode === 'hang-once' && previous > 0) {
  process.stdout.write('retry attempt completed\n')
} else if (
  mode === 'hang-once' ||
  mode === 'hang-always' ||
  mode === 'wait-for-signal' ||
  mode === 'resolve-hang-once' ||
  mode === 'resolve-hang-always'
) {
  const stubbornChild = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
    { stdio: 'ignore' }
  )
  // Handlers first: the test signals as soon as the ready file exists, and a SIGTERM that lands
  // before the handler is installed ends the process without the message the test waits for.
  process.on('SIGTERM', () => {
    // Synchronous: an async pipe write can be dropped by the exit right after it.
    writeSync(2, 'fixture received termination\n')
    process.exit(0)
  })
  process.on('SIGINT', () => process.exit(0))
  if (readyPath) writeFileSync(readyPath, String(stubbornChild.pid))
  setInterval(() => {}, 1000)
} else {
  process.stderr.write(`unknown fixture mode: ${mode}\n`)
  process.exitCode = 2
}
