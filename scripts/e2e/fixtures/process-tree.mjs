import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const [mode, started, late] = process.argv.slice(2)
if (mode === 'descendant') {
  setTimeout(() => writeFileSync(late, 'leaked'), 1000)
} else if (mode === 'parent') {
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'descendant', started, late], {
    stdio: 'ignore',
  })
  writeFileSync(started, 'ready')
  setInterval(() => {}, 1000)
} else {
  throw new Error('Unknown process tree fixture mode')
}
