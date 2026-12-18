// Acceptance runner only: verify inherited directory descriptors before
// forwarding them to a child. The native wrapper rechecks and the actual
// installed-app admission registry remains closed. The lease is the native-only
// layout: a private run root holding the lease file and nothing else (the bundle
// has no CEF, so there is no CEF profile directory to lease).
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

const KEYS = [
  'ADEA_INSTALLED_ACCEPTANCE_PARENT_FD',
  'ADEA_INSTALLED_ACCEPTANCE_ROOT_FD',
  'ADEA_INSTALLED_ACCEPTANCE_LEASE_FD',
] as const
/** The retired CEF layout's descriptor; a binding that still carries it is refused. */
const RETIRED_CEF_KEY = 'ADEA_INSTALLED_ACCEPTANCE_CEF_FD'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export type NativeDescriptorBinding = Readonly<{
  descriptors: readonly [number, number, number]
  environment: Readonly<Record<string, string>>
}>

function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

function ownedMode(stats: Stats, mode: number) {
  return (
    typeof process.getuid === 'function' &&
    stats.uid === process.getuid() &&
    (stats.mode & 0o7777) === mode
  )
}

function compare(fd: number, path: string, mode: number, directory: boolean) {
  const held = fstatSync(fd)
  const named = lstatSync(path)
  if (
    !same(held, named) ||
    !ownedMode(held, mode) ||
    !ownedMode(named, mode) ||
    (directory
      ? !held.isDirectory() || !named.isDirectory()
      : !held.isFile() || !named.isFile() || held.nlink !== 1)
  )
    throw new Error('native lease descriptor identity mismatch')
}

/** A refusal, kept as the plain error the synchronous callers have always thrown. */
const refuse = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

/** An absent binding is not acceptance evidence. A partial or invalid one fails. */
export const readInheritedNativeLeaseEffect = (
  env: NodeJS.ProcessEnv
): Effect.Effect<NativeDescriptorBinding | null, HostOperationFailure> =>
  Effect.gen(function* () {
    const names = [
      ...KEYS,
      'ADEA_INSTALLED_ACCEPTANCE_PARENT',
      'ADEA_INSTALLED_ACCEPTANCE_ROOT',
      'ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID',
    ]
    if (names.every((key) => env[key] === undefined) && env[RETIRED_CEF_KEY] === undefined)
      return null
    if (env[RETIRED_CEF_KEY] !== undefined) return yield* refuse('retired CEF native lease layout')
    if (names.some((key) => !env[key])) return yield* refuse('incomplete native acceptance lease')
    const parsed: number[] = []
    for (const key of KEYS) {
      const raw = env[key]!
      if (!/^[0-9]+$/.test(raw)) return yield* refuse('invalid native lease descriptor')
      const value = Number(raw)
      if (!Number.isSafeInteger(value) || value < 3)
        return yield* refuse('invalid native lease descriptor')
      parsed.push(value)
    }
    const descriptors = parsed as unknown as [number, number, number]
    if (new Set(descriptors).size !== 3) return yield* refuse('duplicate native lease descriptors')
    const [parentFd, rootFd, lockFd] = descriptors
    const parent = env.ADEA_INSTALLED_ACCEPTANCE_PARENT!
    const root = env.ADEA_INSTALLED_ACCEPTANCE_ROOT!
    const profile = env.ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID!
    if (
      !UUID.test(profile) ||
      parent !== resolve(parent) ||
      root !== join(parent, `adea-acceptance-${profile}`)
    )
      return yield* refuse('invalid native lease path or profile')
    if (yield* hostSync(() => realpathSync(parent) !== parent || realpathSync(root) !== root))
      return yield* refuse('native lease path is not canonical')
    yield* hostSync(() => {
      compare(parentFd, parent, 0o700, true)
      compare(rootFd, root, 0o700, true)
      compare(lockFd, join(root, '.native-lease'), 0o600, false)
    })
    const entries = yield* hostSync(() => readdirSync(root))
    if (entries.length !== 1 || entries[0] !== '.native-lease')
      return yield* refuse('native lease root contains unexpected data')
    return {
      descriptors,
      environment: {
        ADEA_INSTALLED_ACCEPTANCE_PARENT: parent,
        ADEA_INSTALLED_ACCEPTANCE_ROOT: root,
        ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: profile,
        ADEA_INSTALLED_ACCEPTANCE_PARENT_FD: '3',
        ADEA_INSTALLED_ACCEPTANCE_ROOT_FD: '4',
        ADEA_INSTALLED_ACCEPTANCE_LEASE_FD: '5',
      },
    }
  })

/** An absent binding is not acceptance evidence. A partial or invalid one throws. */
export function readInheritedNativeLease(env: NodeJS.ProcessEnv): NativeDescriptorBinding | null {
  return runHostSync(readInheritedNativeLeaseEffect(env))
}

/** Compare the installed library to the separately supplied build receipt.
 * This checks bytes, not the provenance of the receipt or the loaded image.
 * The library's descriptor is held for exactly the comparison and always closed.
 */
export const verifyNativeLibraryEffect = (
  path: string,
  expectedSha256: string
): Effect.Effect<void, HostOperationFailure> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (
        !/^[0-9a-f]{64}$/.test(expectedSha256) ||
        (yield* hostSync(() => realpathSync(path))) !== path
      )
        return yield* refuse('invalid native library path or digest')
      const before = yield* hostSync(() => lstatSync(path))
      if (!before.isFile() || before.nlink !== 1)
        return yield* refuse('invalid native library file')
      const fd = yield* Effect.acquireRelease(
        hostSync(() => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)),
        // A failed close surfaces as the original error, as the old `finally` threw it.
        (held) => Effect.sync(() => closeSync(held))
      )
      const held = yield* hostSync(() => fstatSync(fd))
      if (!held.isFile() || !same(before, held))
        return yield* refuse('native library identity mismatch')
      const digest = yield* hostSync(() =>
        createHash('sha256').update(readFileSync(fd)).digest('hex')
      )
      const after = yield* hostSync(() => lstatSync(path))
      if (!same(held, after) || !after.isFile() || digest !== expectedSha256)
        return yield* refuse('native library bytes or identity mismatch')
    })
  )

/** Compare the installed library to the separately supplied build receipt.
 * This checks bytes, not the provenance of the receipt or the loaded image.
 */
export function verifyNativeLibrary(path: string, expectedSha256: string): void {
  runHostSync(verifyNativeLibraryEffect(path, expectedSha256))
}
