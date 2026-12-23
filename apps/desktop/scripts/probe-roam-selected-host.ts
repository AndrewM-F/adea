// Disposable accountless qualification only. No real home, sign-in or UI.
// bun apps/desktop/scripts/probe-roam-selected-host.ts <verified-release> <manifest>
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Scope } from '../shell/src/dev-runtime/channel/identity'
import { createSelectedRoamHost } from '../shell/src/pi-device/roam-selected-host'
import { captureOutput } from '../shell/src/supervision/capture'
import { buildComponentEnv } from '../shell/src/supervision/process-adapter'

const [releaseArg, manifestArg, ...extra] = process.argv.slice(2)
if (!releaseArg || !manifestArg || extra.length) {
  throw new Error('usage: probe-roam-selected-host <verified release> <manifest>')
}
if (process.platform !== 'linux' && process.platform !== 'darwin') {
  throw new Error('selected-host qualification requires POSIX owner checks')
}
const releaseRoot = resolve(releaseArg)
const manifest: unknown = JSON.parse(readFileSync(manifestArg, 'utf8'))
const packageMetadata: unknown = JSON.parse(
  readFileSync(
    join(releaseRoot, 'node_modules', '@earendil-works', 'pi-roam', 'package.json'),
    'utf8'
  )
)
// Keep native Unix socket paths short and profile/home data completely separate.
const root = realpathSync(mkdtempSync('/tmp/rs.'))
const home = join(root, 'home')
const tmp = join(root, 'tmp')
const runtime = join(root, 'run')
const dataDir = join(root, 'data')
for (const dir of [home, tmp, runtime, dataDir]) mkdirSync(dir, { mode: 0o700 })
const env = buildComponentEnv(process.env, {
  HOME: home,
  USERPROFILE: home,
  TMPDIR: tmp,
  TEMP: tmp,
  TMP: tmp,
  XDG_RUNTIME_DIR: runtime,
})
const scope: Scope = {
  accountId: 'qualification',
  workspaceId: 'disposable',
  runtimeNodeId: 'local',
}
const identity = {
  currentScope: () => scope,
  assertCommandScope(expected: Scope) {
    if (
      expected.accountId !== scope.accountId ||
      expected.workspaceId !== scope.workspaceId ||
      expected.runtimeNodeId !== scope.runtimeNodeId
    )
      throw new Error('qualification scope changed')
  },
  assertLocalNodeEligible() {},
  onBindingChanged: () => () => {},
}
const options = {
  dataDir,
  releaseRoot,
  manifest,
  packageMetadata,
  identity,
  run: (argv: readonly string[]) =>
    captureOutput(argv, {
      timeoutMs: 120_000,
      maxBytes: 64 * 1024,
      env,
      windowsHide: true,
    }),
}
const makeOwner = (profile: string | null) => createSelectedRoamHost({ ...options, profile })
function check(condition: unknown, description: string): asserts condition {
  if (!condition) throw new Error(`selected-host qualification failed: ${description}`)
}
const first = makeOwner(null)
let second = makeOwner('other')
let cleanupConfirmed = false
try {
  check((await first.discover()).state === 'fresh', 'fresh profile')
  check((await second.discover()).state === 'fresh', 'fresh named profile')
  const a = await first.start()
  check(a, 'default start and native status')
  const b = await second.start()
  check(b, 'named start and native status')
  check(a.port !== b.port && a.instanceId !== b.instanceId, 'distinct profiles')
  check((await first.start())?.generation === a.generation, 'duplicate start')
  check((await first.refresh())?.generation === a.generation, 'stable generation')
  const restarted = await first.restart()
  check(
    restarted && restarted.instanceId === a.instanceId && restarted.generation !== a.generation,
    'restart rotation'
  )
  check(await first.stop(), 'default stopped')
  check((await second.refresh())?.generation === b.generation, 'other profile untouched')
  second.dispose()
  check(!second.currentHost(), 'background disconnect')
  second = makeOwner('other')
  const reopened = await second.refresh()
  check(
    reopened?.instanceId === b.instanceId && reopened.generation !== b.generation,
    'reopen same native instance'
  )
  check(await second.stop(), 'named stopped')
} finally {
  // Always attempt a scoped native cleanup. Never remove a data root if a
  // status check cannot confirm both supervisors stopped; disposable runner owns it.
  const cleanFirst = await first.stop()
  const cleanSecond = await second.stop()
  first.dispose()
  second.dispose()
  cleanupConfirmed = cleanFirst && cleanSecond
  if (cleanupConfirmed) rmSync(root, { recursive: true })
}
check(cleanupConfirmed, 'cleanup confirmed')
console.log(
  JSON.stringify({
    profiles: 2,
    duplicateStart: true,
    restart: true,
    background: true,
    stopped: true,
  })
)
