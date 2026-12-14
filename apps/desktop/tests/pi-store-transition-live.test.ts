// A Pi store crossing a Pi runtime upgrade on the real Pi host bundles (issue #295). The older
// app's own shell code and pinned host persist a durable turn and a delegated child in a
// disposable profile; the profile is snapshotted cold; the newer host, driven by this checkout's
// shell, cold-opens the same profile and the conversation continues. Then the older host reads the
// pre-upgrade snapshot in isolation, and refuses the upgraded store with a code the shell can
// detect. Only the model provider is scripted (support/fake-model-provider.ts).
//
// Gated: it runs only when ADEA_PI_HOST_BUNDLE_OLD and ADEA_PI_HOST_BUNDLE_NEW name pi-host bundles
// (for example workspace-v10.1.15, Pi runtime 1.5.2, and workspace-v10.6.0, Pi runtime 1.6.0),
// because the bundles are not part of this repository. ADEA_PI_TRANSITION_OLD_CHECKOUT and
// ADEA_PI_TRANSITION_NEW_CHECKOUT name installed checkouts (`bun install`, `bun run build:web-deps`)
// of the app commits that pinned each bundle, whose local agent drives it (their lead profile and
// host API differ); either defaults to this checkout.
//
// A newer app whose lead profile changed fences turns admitted under the old profile: observing
// them answers PI_LEAD_UNAVAILABLE and the host logs PI_PRODUCTION_PRODUCT_CHANGED. That is the
// product fence, not the store: the child's run is then read only from the conversation.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { piHostBundleRuntime } from '../shell/src/pi-device/pi-runtime'
import type {
  TransitionAction,
  TransitionInput,
  TransitionResult,
  TransitionState,
} from './support/pi-store-transition-driver'

const OLD = process.env.ADEA_PI_HOST_BUNDLE_OLD
const NEW = process.env.ADEA_PI_HOST_BUNDLE_NEW
const live = OLD && NEW ? describe : describe.skip
const here = resolve(import.meta.dir, '..', 'shell', 'src')
const shellOf = (checkout: string | undefined) =>
  checkout ? resolve(checkout, 'apps', 'desktop', 'shell', 'src') : here
const oldShell = shellOf(process.env.ADEA_PI_TRANSITION_OLD_CHECKOUT)
const newShell = shellOf(process.env.ADEA_PI_TRANSITION_NEW_CHECKOUT)
const driver = join(import.meta.dir, 'support', 'pi-store-transition-driver.ts')

live('a Pi store crosses the Pi runtime upgrade on the real hosts', () => {
  let root = ''
  const seed = randomBytes(32).toString('base64')
  const workspace = randomUUID()
  let persisted: TransitionState = { turns: [] }
  let upgraded: TransitionState = { turns: [] }

  function run(
    shellSource: string,
    bundle: string,
    profile: string,
    state: TransitionState,
    actions: TransitionAction[]
  ): TransitionResult {
    const input: TransitionInput = {
      shellSource,
      bundle,
      profile: join(root, profile),
      port: 3294,
      seed,
      workspace,
      apiKey: 'sk-live-test-key',
      state,
      actions,
    }
    const file = join(root, `input-${randomUUID()}.json`)
    writeFileSync(file, JSON.stringify(input))
    // The older checkout's own dependencies resolve its shell modules, so it runs from there.
    const child = Bun.spawnSync(['bun', driver, file], {
      cwd: resolve(shellSource, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ADEA_PI_HOST_BUNDLE: undefined },
    })
    const line = child.stdout
      .toString()
      .split('\n')
      .find((text) => text.startsWith('RESULT '))
    if (!line)
      throw new Error(`driver failed (${child.exitCode}): ${child.stderr.toString().slice(-2000)}`)
    const result = JSON.parse(line.slice('RESULT '.length)) as TransitionResult
    console.log(
      `${profile} ${bundle.split('/').at(-2)}: ${JSON.stringify({ ...result, state: undefined })}`
    )
    return result
  }

  const passed = (result: TransitionResult) =>
    expect(result.outcomes.filter((outcome) => !outcome.ok)).toEqual([])
  /** Everything passed, except observations of pre-upgrade turns the product fence withholds. */
  const continued = (result: TransitionResult) => {
    const fenced = result.codes.includes('PI_PRODUCTION_PRODUCT_CHANGED')
    const failed = result.outcomes.filter(
      (outcome) =>
        !outcome.ok &&
        !(
          fenced &&
          (outcome.action === 'child-run' || outcome.action === 'children') &&
          /PI_LEAD_UNAVAILABLE|availability "unavailable"/.test(outcome.error ?? '')
        )
    )
    expect(failed).toEqual([])
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-store-transition-'))
    console.log(
      `Pi runtimes: older ${piHostBundleRuntime(readFileSync(OLD!, 'utf8'))}, newer ${piHostBundleRuntime(readFileSync(NEW!, 'utf8'))}`
    )
  })

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  test('the older app persists a durable turn and a delegated child', () => {
    const result = run(oldShell, OLD!, 'profile', { turns: [] }, [
      'setup',
      'turn:hello octy',
      'delegate',
      'verify',
      'child-run',
      'children',
      'ask',
    ])
    passed(result)
    persisted = result.state
    expect(persisted.child?.runtimeSessionId).toMatch(/^ses_/)
    // The pre-upgrade snapshot, taken cold: the host has exited and closed its store.
    cpSync(join(root, 'profile'), join(root, 'snapshot'), { recursive: true })
    rmSync(join(root, 'snapshot', 'pi-host.owner.json'), { force: true })
  }, 240_000)

  test('the newer host cold-opens the same profile and the conversation continues', () => {
    const opened = run(newShell, NEW!, 'profile', persisted, [
      'verify',
      'child-run',
      'children',
      // The older app's waiting turn resumes here: its session reopens under the newer runtime.
      'answer',
      'turn:hello again octy',
      // And a turn of the newer app's own is left waiting.
      'ask',
      'verify',
    ])
    continued(opened)
    upgraded = opened.state
    expect(upgraded.turns).toHaveLength(4)
    expect(upgraded.waiting).toBeDefined()
    // A second cold open of the upgraded store reads everything again.
    continued(run(newShell, NEW!, 'profile', upgraded, ['verify', 'child-run', 'children']))
  }, 240_000)

  test('the older app reads the pre-upgrade snapshot in isolation', () => {
    passed(
      run(oldShell, OLD!, 'snapshot', persisted, [
        'verify',
        'child-run',
        'children',
        'answer',
        'turn:hello from the snapshot',
      ])
    )
  }, 240_000)

  test('the older app refuses the upgraded store with a detectable code', () => {
    // Resuming the newer app's waiting turn reopens a session the newer runtime recorded.
    const result = run(oldShell, OLD!, 'profile', upgraded, ['verify', 'answer'])
    const answer = result.outcomes.find((outcome) => outcome.action === 'answer')
    // The older runtime raises the mismatch without logging it, and the turn reads `unknown`.
    expect(answer?.ok).toBe(false)
    expect(answer?.error).toStartWith('turn unknown')
    expect(result.raised).toContain('PI_STORED_RUNTIME_IDENTITY_MISMATCH')
    // The newer host still opens the profile with every settled turn, child and message. But the
    // older host recorded the answer before its runtime refused the session, so that in-flight
    // turn stays `unknown` on the newer host too: the damage is done by merely starting the older
    // host on the live store, which is why an update to it is held before it installs
    // (update-pi-runtime-guard.ts) instead of detected afterwards.
    const after = run(newShell, NEW!, 'profile', upgraded, ['verify', 'child-run', 'resume'])
    expect(after.outcomes.slice(0, 2).every((outcome) => outcome.ok)).toBe(true)
    expect(after.outcomes[2]).toEqual({ action: 'resume', ok: false, error: 'turn unknown' })
  }, 240_000)
})
