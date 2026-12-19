// The runner never uploads plaintext staging files. Only the exact admitted public recipient
// can be used, and both transport tools are digest-pinned before they execute.
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { hostCommandEffect } from '../tooling/host-command.ts'
import {
  type HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'
import {
  expectedAssets,
  readDispatch,
  verifyGitlabAdmission,
  verifyGitlabTag,
} from './hosted-desktop-evidence.ts'

// Hosted control from Test Suite !1101, commit f58251afb36bfb4f0a1919dbecd2f59ecd53ada8.
// The hosted control carries no preview time window (the route marker and bindings are unchanged).
// hosted_desktop_release.py also accepts the .tar.gz command-line archive on Windows (Test Suite fix(hosted)).
// Envelope and age pins are unchanged from !1093.
const vendor = fileURLToPath(new URL('./vendor/hosted-desktop/', import.meta.url))
const envelope = 'hosted_release_envelope.py'
const pins = 'hosted-release-age.json'
const sourcePins = {
  [envelope]: '51c79a8a639c2c4bc0251e74bafcb2fdfb250c00a7c69dfeeffdd3bbb4d05fcd',
  'hosted_desktop_release.py': '024dc806bbce65d26a63803073649cf2916fc658dd853abf57e38326bb735fd1',
  [pins]: 'a14354df43a877b160ddd759d9c8085ffc812d35abcbb4133475d8caab05343e',
}

function requireCondition(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function verifyVendoredEffect(): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    for (const [name, sha256] of Object.entries(sourcePins)) {
      const bytes = yield* hostNative(() => readFile(join(vendor, name)))
      yield* hostSync(() =>
        requireCondition(
          createHash('sha256').update(bytes).digest('hex') === sha256,
          'Reviewed hosted transport bytes differ from the exact Suite source'
        )
      )
    }
  })
}

export function verifyVendored(): Promise<void> {
  return runHostEffect(verifyVendoredEffect())
}

function assertCiphertextOutputEffect(
  directory: string,
  assets: readonly string[]
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    const names = [...assets, 'desktop-build.json'].map((name) => name + '.age').sort()
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    const listed = [...(yield* hostNative(() => readdir(directory)))].sort()
    yield* hostSync(() =>
      requireCondition(
        listed.join('\n') === names.join('\n'),
        'Ciphertext directory contains an unexpected file set'
      )
    )
    for (const name of names) {
      const stat = yield* hostNative(() => lstat(join(directory, name)))
      yield* hostSync(() =>
        requireCondition(
          stat.isFile() && stat.nlink === 1 && stat.size > 0,
          'Invalid ciphertext file'
        )
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* Effect.acquireRelease(
            hostNative(() => open(join(directory, name), 'r')),
            (owned) => hostNative(() => owned.close()).pipe(Effect.ignore)
          )
          const header = Buffer.from('age-encryption.org/v1\n')
          const bytes = Buffer.alloc(header.length)
          const { bytesRead } = yield* hostNative(() => file.read(bytes))
          yield* hostSync(() =>
            requireCondition(
              bytesRead === header.length && bytes.equals(header),
              'Candidate file is not an age envelope'
            )
          )
        })
      )
    }
  })
}

export function assertCiphertextOutput(
  directory: string,
  assets: readonly string[]
): Promise<void> {
  return runHostEffect(assertCiphertextOutputEffect(directory, assets))
}

function mainEffect(env: NodeJS.ProcessEnv): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      yield* verifyVendoredEffect()
      const identity = yield* hostSync(() => readDispatch(env))
      yield* hostNative(() => verifyGitlabTag(identity))
      const { artifactRecipient: recipient } = yield* hostNative(() =>
        verifyGitlabAdmission(identity)
      )
      const work = yield* Effect.acquireRelease(
        hostNative(() => mkdtemp(join(tmpdir(), 'adea-pinned-desktop-transport-'))),
        (dir) => hostNative(() => rm(dir, { recursive: true, force: true })).pipe(Effect.ignore)
      )
      const python = process.platform === 'win32' ? 'python' : 'python3'
      const tool = join(vendor, envelope)
      const ageDir = join(work, 'age')
      const install = yield* hostCommandEffect(python, [
        '-B',
        tool,
        'install-age',
        '--pins',
        join(vendor, pins),
        '--destination',
        ageDir,
      ])
      yield* hostSync(() =>
        requireCondition(install.status === 0, 'Cannot install the reviewed native age binary')
      )
      const age = join(ageDir, process.platform === 'win32' ? 'age.exe' : 'age')
      const source = resolve('desktop-hosted-output')
      const destination = resolve('desktop-hosted-ciphertext')
      const result = yield* hostCommandEffect(python, [
        '-B',
        tool,
        'seal',
        '--age',
        age,
        '--recipient',
        recipient,
        '--source',
        source,
        '--destination',
        destination,
      ])
      yield* hostSync(() =>
        requireCondition(
          result.status === 0,
          'Admitted encryption of the candidate did not complete'
        )
      )
      const expected = yield* hostSync(() => expectedAssets(identity.tag, env.DESKTOP_PLATFORM))
      yield* assertCiphertextOutputEffect(destination, expected)
    })
  )
}

if (import.meta.main) await runHostMain(mainEffect(process.env))
