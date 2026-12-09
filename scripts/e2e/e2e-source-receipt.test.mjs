import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deepStrictEqual, equal, match, notEqual } from 'node:assert/strict'
import { test } from 'node:test'

const script = fileURLToPath(new URL('./e2e-source-receipt.mjs', import.meta.url))
const tree = 'apps/web/e2e'
const output = 'receipt.json'

function run(t, setup, env = {}) {
  const root = mkdtempSync(join(tmpdir(), 'adea-e2e-receipt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'seed'
  )
  setup(root)
  const environment = { ...process.env }
  for (const name of [
    'CI_COMMIT_SHA',
    'CI_NODE_INDEX',
    'CI_NODE_TOTAL',
    'E2E_SHARD_INDEX',
    'E2E_TOTAL_SHARDS',
  ]) {
    delete environment[name]
  }
  const result = spawnSync(process.execPath, [script, output], {
    cwd: root,
    encoding: 'utf8',
    env: { ...environment, ...env },
  })
  if (result.error) throw result.error
  const file = join(root, output)
  return { result, file, revision: git('rev-parse', 'HEAD') }
}

test('records the bytes in the native checkout for the intended shard', (t) => {
  const path = `${tree}/workspace.spec.ts-snapshots/sample-linux.png`
  const { result, file, revision } = run(
    t,
    (root) => {
      mkdirSync(join(root, tree, 'workspace.spec.ts-snapshots'), { recursive: true })
      writeFileSync(join(root, path), 'snapshot fixture')
    },
    { E2E_SHARD_INDEX: '2', E2E_TOTAL_SHARDS: '4' }
  )
  equal(result.status, 0, result.stderr)
  const receipt = JSON.parse(readFileSync(file, 'utf8'))
  equal(receipt.revision, revision)
  equal(receipt.snapshot_count, 1)
  deepStrictEqual(receipt.shard, { index: 2, total: 4 })
  equal(receipt.snapshots[path], createHash('sha256').update('snapshot fixture').digest('hex'))
})

test('refuses a missing or empty spec tree without writing a receipt', (t) => {
  for (const empty of [false, true]) {
    const { result, file } = run(t, (root) => {
      if (empty) mkdirSync(join(root, tree), { recursive: true })
    })
    notEqual(result.status, 0)
    match(result.stderr, empty ? /No snapshot PNGs/ : /ENOENT/)
    equal(existsSync(file), false)
  }
})
