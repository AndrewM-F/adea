// Disposable accountless qualification only. No real home, sign-in or UI.
// bun apps/desktop/scripts/probe-roam-selected-host.ts <verified-release> <manifest> [--mac-payload]
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { ACTIVE_DESKTOP_PROFILE, desktopDataDir } from '../shell/src/desktop-profile'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { windowsSystemEnv } from '../shell/src/env-path'
import { createDesktopRoamHost } from '../shell/src/pi-device/roam-desktop-host'
import type { LocalRoamHostBinding } from '../shell/src/pi-device/roam-identity-binding'
import { roamDirectoryPort } from '../shell/src/pi-device/roam-private-directory'
import { captureOutput } from '../shell/src/supervision/capture'
import { buildComponentEnv } from '../shell/src/supervision/process-adapter'

const [releaseArg, manifestArg, ...args] = process.argv.slice(2)
const macPayload = args[0] === '--mac-payload'
const [childAction, ...extra] = macPayload ? args.slice(1) : args
if (!releaseArg || !manifestArg || extra.length) {
  throw new Error('usage: probe-roam-selected-host <verified release> <manifest> [--mac-payload]')
}
const directories = roamDirectoryPort()
if (!directories) throw new Error('selected-host qualification requires a private-folder check')
// Short on POSIX, where the runtime puts sockets below it; private to the user on Windows.
const scratchParent = realpathSync(
  process.platform === 'win32' ? join(process.env.LOCALAPPDATA ?? '', 'Temp') : '/tmp'
)
if (macPayload && (process.platform !== 'darwin' || process.arch !== 'arm64')) {
  throw new Error('official staged Mac payload requires macOS arm64')
}
const releaseRoot = resolve(releaseArg)
const manifestFile = resolve(manifestArg)
function check(condition: unknown, description: string): asserts condition {
  if (!condition) throw new Error(`selected-host qualification failed: ${description}`)
}

type Action = 'fresh' | 'restart' | 'reopen' | 'cleanup'
type Receipt = Readonly<{ host?: LocalRoamHostBinding; restarted?: LocalRoamHostBinding }>
function sameScope(a: LocalRoamHostBinding, b: LocalRoamHostBinding): boolean {
  return (
    a.scope.accountId === b.scope.accountId &&
    a.scope.workspaceId === b.scope.workspaceId &&
    a.scope.runtimeNodeId === b.scope.runtimeNodeId
  )
}

async function child(action: Action): Promise<Receipt> {
  // The child mode is never a standalone lifecycle tool. Prove the
  // parent's short private scratch layout before any identity or host IO.
  const root = process.env.ADEA_ROAM_PROBE_ROOT
  check(
    root &&
      dirname(root) === scratchParent &&
      /^rs\.[A-Za-z0-9]+$/.test(basename(root)) &&
      (ACTIVE_DESKTOP_PROFILE === null || ACTIVE_DESKTOP_PROFILE === 'other'),
    'isolated scratch child'
  )
  const dataDir = join(root, ACTIVE_DESKTOP_PROFILE === null ? 'a' : 'b')
  const home = join(root, 'home')
  const tmp = join(root, 'tmp')
  const runtime = join(root, 'run')
  check(
    desktopDataDir() === dataDir &&
      process.env.HOME === home &&
      process.env.TMPDIR === tmp &&
      process.env.XDG_RUNTIME_DIR === runtime,
    'exact isolated child paths'
  )
  for (const path of [root, dataDir, home, tmp, runtime]) directories!.identity(path, 'private')
  // Each child is a fresh shell profile with its actual persisted local
  // identity authority and no cloud session or verifier access.
  const identity = createDesktopIdentityAuthority({
    dataDir,
    readSession: () => null,
    verifier: {
      async verifySession() {
        throw new Error('no cloud service in selected-host qualification')
      },
      async verifyNodeEligibility() {
        throw new Error('no cloud service in selected-host qualification')
      },
    },
  })
  const release = {
    releaseRoot,
    manifest: JSON.parse(readFileSync(manifestFile, 'utf8')) as unknown,
    packageMetadata: JSON.parse(
      readFileSync(
        join(
          macPayload ? join(releaseRoot, 'pi-roam') : releaseRoot,
          'node_modules',
          '@earendil-works',
          'pi-roam',
          'package.json'
        ),
        'utf8'
      )
    ) as unknown,
    ...(macPayload
      ? {
          layout: 'mac-payload' as const,
          payloadMetadata: JSON.parse(
            readFileSync(join(releaseRoot, 'build.json'), 'utf8')
          ) as unknown,
        }
      : {}),
  }
  check(identity.identityKind() === 'guest', 'real device-local identity')
  check(!createDesktopRoamHost({ identity, clientOnly: false }), 'missing stage is disabled')
  check(!createDesktopRoamHost({ release, identity, clientOnly: true }), 'client-only is disabled')
  const owner = createDesktopRoamHost({ release, identity, clientOnly: false })
  check(owner, 'trusted staged release composition')
  try {
    check(!owner.currentHost(), 'opening does not select or launch')
    if (action === 'fresh') {
      const discovery = await owner.discover()
      check(
        discovery.state === 'fresh' && discovery.name === (ACTIVE_DESKTOP_PROFILE ?? 'default'),
        'profile-owned fresh discovery'
      )
      const host = await owner.start()
      check(host, 'actual release started')
      identity.assertCommandScope(host.scope)
      identity.assertLocalNodeEligible()
      check((await owner.start())?.generation === host.generation, 'duplicate start')
      check((await owner.refresh())?.generation === host.generation, 'stable generation')
      owner.dispose()
      check(!owner.currentHost(), 'background disconnect')
      return { host }
    }
    if (action === 'cleanup') {
      check(await owner.quit(), 'scoped cleanup')
      return {}
    }
    const host = await owner.refresh()
    check(host, 'existing profile reopened')
    identity.assertCommandScope(host.scope)
    const inFlight = owner.refresh()
    check(!(await owner.quit()), 'overlapping quit refused')
    check((await inFlight)?.generation === host.generation, 'selection survives refused quit')
    const restarted = action === 'restart' ? await owner.restart() : undefined
    if (action === 'restart') {
      check(
        restarted &&
          restarted.instanceId === host.instanceId &&
          restarted.generation !== host.generation &&
          sameScope(host, restarted),
        'restart rotation'
      )
    }
    check(await owner.quit(), 'verified native quit')
    check(!owner.currentHost() && !(await owner.start()), 'retired owner cannot start')
    return { host, ...(restarted ? { restarted } : {}) }
  } finally {
    owner.dispose()
  }
}

if (childAction) {
  check(
    childAction === 'fresh' ||
      childAction === 'restart' ||
      childAction === 'reopen' ||
      childAction === 'cleanup',
    'supported child action'
  )
  // Only the isolated parent reads these disposable identifiers; the final
  // public job receipt contains booleans, never paths, ports or credentials.
  console.log(JSON.stringify(await child(childAction)))
} else {
  const root = realpathSync(mkdtempSync(join(scratchParent, 'rs.')))
  const home = join(root, 'home')
  const tmp = join(root, 'tmp')
  const runtime = join(root, 'run')
  const firstDir = join(root, 'a')
  const secondDir = join(root, 'b')
  for (const dir of [home, tmp, runtime, firstDir, secondDir]) directories.create(dir)

  async function runProfile(profile: string | null, action: Action): Promise<Receipt> {
    const result = await captureOutput(
      [
        process.execPath,
        import.meta.path,
        releaseRoot,
        manifestFile,
        ...(macPayload ? ['--mac-payload'] : []),
        action,
      ],
      {
        timeoutMs: 180_000,
        maxBytes: 64 * 1024,
        env: buildComponentEnv(process.env, {
          ...windowsSystemEnv(),
          HOME: home,
          TMPDIR: tmp,
          XDG_RUNTIME_DIR: runtime,
          ADEA_DATA_DIR: profile === null ? firstDir : secondDir,
          ADEA_PROFILE: profile ?? '',
          ADEA_ROAM_PROBE_ROOT: root,
        }),
        windowsHide: true,
      }
    )
    check(result.exitCode === 0, `disposable profile operation: ${action}`)
    return JSON.parse(result.stdout) as Receipt
  }

  let cleanupConfirmed = false
  try {
    const { host: first } = await runProfile(null, 'fresh')
    const { host: second } = await runProfile('other', 'fresh')
    check(
      first &&
        second &&
        first.port !== second.port &&
        first.instanceId !== second.instanceId &&
        !sameScope(first, second),
      'separate active profile identities and instances'
    )
    const { host: firstReopened, restarted } = await runProfile(null, 'restart')
    check(
      firstReopened &&
        restarted &&
        firstReopened.instanceId === first.instanceId &&
        firstReopened.generation !== first.generation &&
        sameScope(first, firstReopened),
      'default profile reopen and restart'
    )
    const { host: secondReopened } = await runProfile('other', 'reopen')
    check(
      secondReopened &&
        secondReopened.instanceId === second.instanceId &&
        secondReopened.generation !== second.generation &&
        secondReopened.port === second.port &&
        sameScope(second, secondReopened),
      'other profile untouched'
    )
  } finally {
    // Attempt both scoped native cleanups even if one is unavailable. Never
    // remove the data root if either supervisor cannot be confirmed stopped.
    const cleanFirst = await runProfile(null, 'cleanup').then(
      () => true,
      () => false
    )
    const cleanSecond = await runProfile('other', 'cleanup').then(
      () => true,
      () => false
    )
    cleanupConfirmed = cleanFirst && cleanSecond
    if (cleanupConfirmed) rmSync(root, { recursive: true })
  }
  check(cleanupConfirmed, 'cleanup confirmed')
  console.log(
    JSON.stringify({
      ...(macPayload ? { layout: 'mac-payload' } : {}),
      profiles: 2,
      duplicateStart: true,
      restart: true,
      background: true,
      stopped: true,
      accountlessScope: true,
      explicitQuit: true,
    })
  )
}
