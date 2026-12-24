// Disposable Linux qualification only. The official released CLI starts the named Pi;
// the Adea adapter can observe and select it but never owns its lifecycle.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createNamedRoamHostSelection } from '../shell/src/pi-device/roam-named-host'
import { roamReleaseCommand } from '../shell/src/pi-device/roam-release'
import { captureOutput } from '../shell/src/supervision/capture'
import { buildComponentEnv } from '../shell/src/supervision/process-adapter'

const [releaseArg, manifestArg, childAction, ...extra] = process.argv.slice(2)
if (!releaseArg || !manifestArg || extra.length || process.platform !== 'linux') {
  throw new Error('usage: probe-roam-named-host <verified release> <manifest> (Linux only)')
}
const releaseRoot = resolve(releaseArg)
const manifestFile = resolve(manifestArg)
const name = 'named-read-pilot'
function check(condition: unknown, description: string): asserts condition {
  if (!condition) throw new Error(`named-host qualification failed: ${description}`)
}

async function child(action: string) {
  const root = process.env.ADEA_NAMED_PROBE_ROOT
  check(
    root && dirname(root) === realpathSync('/tmp') && /^rn\.[A-Za-z0-9]+$/.test(basename(root)),
    'isolated test child'
  )
  const home = join(root, 'home')
  const tmp = join(root, 'tmp')
  const runtime = join(root, 'run')
  const profile = join(root, 'profile')
  check(
    process.env.HOME === home &&
      process.env.TMPDIR === tmp &&
      process.env.XDG_RUNTIME_DIR === runtime &&
      !process.env.XDG_DATA_HOME &&
      !process.env.XDG_CONFIG_HOME &&
      !process.env.XDG_CACHE_HOME &&
      !process.env.XDG_STATE_HOME,
    'isolated named Pi paths'
  )
  for (const path of [root, home, tmp, runtime, profile]) {
    const stat = lstatSync(path)
    check(
      stat.isDirectory() &&
        realpathSync(path) === path &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o077) === 0,
      'private scratch paths'
    )
  }
  const release = {
    releaseRoot,
    manifest: JSON.parse(readFileSync(manifestFile, 'utf8')) as unknown,
    packageMetadata: JSON.parse(
      readFileSync(
        join(releaseRoot, 'node_modules', '@earendil-works', 'pi-roam', 'package.json'),
        'utf8'
      )
    ) as unknown,
  }
  const command = roamReleaseCommand('linux', releaseRoot)
  // Fixture owner only; no command output (including an owner link) is logged.
  const native = (...args: string[]) =>
    captureOutput([...command, ...args, '--pi', name], {
      timeoutMs: 90_000,
      maxBytes: 64 * 1024,
      env: buildComponentEnv(process.env, { XDG_RUNTIME_DIR: runtime }),
    })
  if (action === 'cleanup') {
    check((await native('stop', '--wait', '10')).exitCode === 0, 'fixture stop')
    const status = await native('status')
    check(status.exitCode === 1 && status.stdout.startsWith('not running\n'), 'fixture stopped')
    return
  }
  check(action === 'qualify', 'supported test action')
  const identity = createDesktopIdentityAuthority({
    dataDir: profile,
    readSession: () => null,
    verifier: {
      async verifySession() {
        throw new Error('no cloud service in named-host qualification')
      },
      async verifyNodeEligibility() {
        throw new Error('no cloud service in named-host qualification')
      },
    },
  })
  check(identity.identityKind() === 'guest', 'actual accountless local identity')
  const owner = createNamedRoamHostSelection({
    ...release,
    profile: null,
    dataDir: profile,
    identity,
  })
  try {
    check(!owner.currentHost() && !(await owner.refresh()), 'no implicit selection')
    check((await owner.discover())?.length === 0, 'empty isolated named list')
    check((await native('start', '--port', '0')).exitCode === 0, 'independent native start')
    const discovery = await owner.discover()
    check(
      discovery?.length === 1 && discovery[0]?.name === name && discovery[0]?.state === 'running',
      'native named discovery'
    )
    check(!owner.currentHost() && !(await owner.claim('not-present')), 'no implicit or foreign')
    const first = await owner.claim(name)
    check(first, 'explicit native named selection')
    identity.assertCommandScope(first.scope)
    identity.assertLocalNodeEligible()
    check((await owner.refresh())?.generation === first.generation, 'stable native generation')
    check((await native('restart', '--port', '0')).exitCode === 0, 'independent native restart')
    check(!(await owner.refresh()) && !(await owner.refresh()), 'restart invalidates claim')
    const second = await owner.claim(name)
    check(
      second && second.instanceId === first.instanceId && second.generation !== first.generation,
      'explicit reclaim with fresh generation'
    )
    owner.dispose()
    check(
      !owner.currentHost() && (await native('status')).exitCode === 0,
      'dispose leaves Pi running'
    )
    check((await native('stop', '--wait', '10')).exitCode === 0, 'fixture-only independent stop')
    const reader = createNamedRoamHostSelection({
      ...release,
      profile: null,
      dataDir: profile,
      identity,
    })
    try {
      const stopped = await reader.discover()
      check(stopped?.[0]?.state === 'stopped' && !(await reader.claim(name)), 'stopped Pi refusal')
    } finally {
      reader.dispose()
    }
  } finally {
    owner.dispose()
  }
}

if (childAction) {
  await child(childAction)
} else {
  const root = realpathSync(mkdtempSync('/tmp/rn.'))
  for (const directory of ['home', 'tmp', 'run', 'profile']) {
    mkdirSync(join(root, directory), { mode: 0o700 })
  }
  const run = (mode: string) =>
    captureOutput([process.execPath, import.meta.path, releaseRoot, manifestFile, mode], {
      timeoutMs: 240_000,
      maxBytes: 64 * 1024,
      env: buildComponentEnv(process.env, {
        HOME: join(root, 'home'),
        TMPDIR: join(root, 'tmp'),
        XDG_RUNTIME_DIR: join(root, 'run'),
        ADEA_NAMED_PROBE_ROOT: root,
      }),
    })
  let passed = false
  try {
    const result = await run('qualify')
    passed = result.exitCode === 0
    check(passed, 'actual named read qualification')
  } finally {
    // The fixture, not Adea's observer, is the only owner permitted to stop it.
    const cleaned = await run('cleanup')
    check(cleaned.exitCode === 0, 'confirmed cleanup; preserved scratch on unconfirmed stop')
    rmSync(root, { recursive: true, force: true })
  }
  check(passed, 'native qualification')
  console.log(
    JSON.stringify({
      namedDiscovery: true,
      explicitClaim: true,
      scope: true,
      restartRefusal: true,
      explicitReclaim: true,
      independentLifecycle: true,
      stoppedRefusal: true,
      cleanup: true,
    })
  )
}
