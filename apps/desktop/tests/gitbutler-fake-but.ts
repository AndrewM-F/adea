// A fake GitButler `but` for tests: a real executable that replays the `but` 0.23.2 JSON fixtures
// captured in shell/src/gitbutler/fixtures and logs its argv, so tests exercise the real spawn path.
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const fixtures = join(import.meta.dir, '..', 'shell', 'src', 'gitbutler', 'fixtures')

export function writeFakeBut(dir: string): { binary: string; log: string } {
  const binary = join(dir, 'but')
  const log = join(dir, 'argv.log')
  writeFileSync(
    binary,
    `#!/usr/bin/env bun
const { appendFileSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), args, doNotTrack: process.env.DO_NOT_TRACK }) + '\\n')
const fx = (n) => readFileSync(join(${JSON.stringify(fixtures)}, 'but-0.23.2-' + n), 'utf8')
const rest = args[0] === '--json' ? args.slice(1) : args
if (args[0] === '--version') { process.stdout.write(fx('version.txt')); process.exit(0) }
if (process.env.FAKE_BUT_NOT_REPO) { process.stderr.write(fx('status-not-repo.stderr')); process.exit(1) }
if (rest[0] === 'status') { process.stdout.write(fx(process.env.FAKE_BUT_STATUS ?? 'status-two-branches.json')); process.exit(0) }
if (rest[0] === 'branch' && rest[1] === 'list') { process.stdout.write(fx('branch-list.json')); process.exit(0) }
if (rest[0] === 'branch' && rest[1] === 'new') { process.stdout.write(JSON.stringify({ branch: rest[2] })); process.exit(0) }
if (rest[0] === 'commit') {
  const branch = rest[rest.indexOf('-b') + 1]
  const base = JSON.parse(fx('commit.json'))
  process.stdout.write(JSON.stringify({ ...base, branch })); process.exit(0)
}
if (rest[0] === 'gui') process.exit(0)
if (rest[0] === 'config' && rest[1] === 'metrics' && rest[2] === 'disable') process.exit(process.env.FAKE_BUT_METRICS_FAIL ? 1 : 0)
process.stderr.write('unknown command'); process.exit(2)
`
  )
  chmodSync(binary, 0o755)
  return { binary, log }
}
