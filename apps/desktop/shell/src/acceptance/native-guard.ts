// Acceptance-only native handshake. This module is imported by the bootstrap
// before dynamically loading the shell worker; it is never in the release entry.
import { dlopen, FFIType, CString, type Pointer } from 'bun:ffi'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const WAIT_MS = 15_000

type NativeSnapshot = Readonly<{
  cef: number
  root: string | null
  wk: number
  profile: string | null
  view: number
}>

type NativePort = Readonly<{ read(): NativeSnapshot | null; close(): void }>

function expectedIdentity() {
  const profile = process.env.ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID
  const root = process.env.ADEA_INSTALLED_ACCEPTANCE_ROOT
  if (!profile || !UUID.test(profile) || !root || root !== root.trim() || !root.startsWith('/')) {
    throw new Error('native acceptance identity is missing or invalid')
  }
  return { root: `${root}/cef`, profile }
}

function ffiText(pointer: Pointer | bigint | null) {
  if (pointer === null || pointer === 0 || pointer === 0n) return null
  if (typeof pointer !== 'bigint') return new CString(pointer).toString()
  const value = Number(pointer)
  if (!Number.isSafeInteger(value)) throw new Error('native acceptance returned an invalid pointer')
  return new CString(value as Pointer).toString()
}

export function assertNativeImage(
  observed: { abi: number; pid: number; path: string | null },
  expected: { pid: number; path: string }
) {
  if (observed.abi !== 1 || observed.pid !== expected.pid || observed.path !== expected.path)
    throw new Error('native acceptance library identity mismatch')
}

/** Refuse a distinct cwd candidate; the pinned launcher normally uses the
 * executable directory as cwd, in which case both candidates are the same file. */
export function resolveAcceptanceNativeLibrary(
  cwd: string,
  executable: string,
  argv0: string = executable
): string {
  const expectedName = join(dirname(executable), 'libNativeWrapper.dylib')
  const expectedEntry = lstatSync(expectedName)
  if (!expectedEntry.isFile()) throw new Error('invalid native acceptance library')
  const expectedPath = realpathSync(expectedName)
  const candidates = new Set([
    join(cwd, 'libNativeWrapper.dylib'),
    resolvePath(cwd, dirname(argv0), 'libNativeWrapper.dylib'),
  ])
  let matched = false
  for (const candidate of candidates) {
    let entry: ReturnType<typeof lstatSync>
    try {
      entry = lstatSync(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      continue
    }
    if (
      !entry.isFile() ||
      realpathSync(candidate) !== expectedPath ||
      entry.dev !== expectedEntry.dev ||
      entry.ino !== expectedEntry.ino
    )
      throw new Error('ambiguous native library candidate')
    matched = true
  }
  if (!matched) throw new Error('native library is not an SDK candidate')
  return expectedPath
}

function openNativePort(): NativePort {
  if (process.platform !== 'darwin') throw new Error('native acceptance requires macOS')
  // Electrobun 2.0.5's SDK (proc/native.ts) tries cwd before argv0's directory. Refuse any distinct
  // candidate rather than potentially attest another loaded image.
  // Pinned ElectrobunCore resolves this exact path. File/artifact provenance
  // must additionally be verified by the runner before any launch is admitted.
  const path = resolveAcceptanceNativeLibrary(process.cwd(), process.execPath, process.argv0)
  const native = dlopen(path, {
    adeaAcceptanceABI: { args: [], returns: FFIType.i32 },
    adeaAcceptancePID: { args: [], returns: FFIType.i32 },
    adeaAcceptanceImagePath: { args: [], returns: FFIType.ptr },
    adeaAcceptanceCEFState: { args: [], returns: FFIType.i32 },
    adeaAcceptanceCEFRoot: { args: [], returns: FFIType.ptr },
    adeaAcceptanceWKState: { args: [], returns: FFIType.i32 },
    adeaAcceptanceWKProfile: { args: [], returns: FFIType.ptr },
    adeaAcceptanceWKView: { args: [], returns: FFIType.u32 },
  })
  try {
    assertNativeImage(
      {
        abi: native.symbols.adeaAcceptanceABI(),
        pid: native.symbols.adeaAcceptancePID(),
        path: ffiText(native.symbols.adeaAcceptanceImagePath()),
      },
      { pid: process.pid, path }
    )
  } catch (error) {
    native.close()
    throw error
  }
  return {
    read: () => {
      const cef = native.symbols.adeaAcceptanceCEFState()
      const wk = native.symbols.adeaAcceptanceWKState()
      const snapshot = {
        cef,
        root: ffiText(native.symbols.adeaAcceptanceCEFRoot()),
        wk,
        profile: ffiText(native.symbols.adeaAcceptanceWKProfile()),
        view: native.symbols.adeaAcceptanceWKView(),
      }
      // Native phases advance concurrently. Retry a torn observation instead
      // of accepting it or treating an ordinary transition as a refusal.
      if (
        cef !== native.symbols.adeaAcceptanceCEFState() ||
        wk !== native.symbols.adeaAcceptanceWKState()
      )
        return null
      return snapshot
    },
    close: () => native.close(),
  }
}

// Exported separately so tests can check refusal and timing without loading a
// native library. Only real native snapshots can admit a packaged candidate.
export async function waitForNativeState(
  port: NativePort,
  expected: { root: string; profile: string; view?: number },
  phase: 'cef' | 'wk',
  clock: { now(): number; wait(): Promise<void> } = {
    now: () => performance.now(),
    wait: () => new Promise((resolve) => setTimeout(resolve, 25)),
  }
): Promise<void> {
  const deadline = clock.now() + WAIT_MS
  try {
    while (clock.now() < deadline) {
      const actual = port.read()
      if (actual === null) {
        await clock.wait()
        continue
      }
      if (![0, 1].includes(actual.cef) || ![0, 1].includes(actual.wk)) {
        throw new Error('native acceptance reported refusal or invalid state')
      }
      if (actual.cef === 0) {
        if (actual.root !== null || actual.wk !== 0 || actual.profile !== null || actual.view !== 0)
          throw new Error('native acceptance returned an inconsistent pending state')
      } else {
        if (actual.root !== expected.root) throw new Error('native CEF root mismatch')
        if (actual.wk === 0 && (actual.profile !== null || actual.view !== 0))
          throw new Error('native WK store returned an inconsistent pending state')
        if (
          actual.wk === 1 &&
          (actual.profile !== expected.profile ||
            actual.view <= 0 ||
            (phase === 'wk' && actual.view !== expected.view))
        )
          throw new Error('native WK store mismatch')
        if (phase === 'cef' || actual.wk === 1) return
      }
      await clock.wait()
    }
    throw new Error('native acceptance acknowledgement timed out')
  } finally {
    port.close()
  }
}

/** @public The generated acceptance bootstrap (scripts/acceptance-entry.mjs) imports this. */
export async function requireNativeAcceptanceCapability() {
  const expected = expectedIdentity()
  await waitForNativeState(openNativePort(), expected, 'cef')
}

/** @public The generated acceptance Worker (scripts/acceptance-entry.mjs) imports this. */
export async function requireNativeAcceptanceWKStore(view: number) {
  if (!Number.isSafeInteger(view) || view <= 0) throw new Error('invalid native view identity')
  const expected = { ...expectedIdentity(), view }
  await waitForNativeState(openNativePort(), expected, 'wk')
}
