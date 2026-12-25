// A desktop runtime is ready only once the shell's scope projection settles, which happens after
// the first render of the utility panes. Its state is a plain function, so the owner must tell
// readers when `ready` settles; otherwise a pane that rendered "runtime unavailable" stays that
// way until an unrelated view change.
import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { createEffect, createRoot, flush } from 'solid-js'

import type { DevRuntimeService } from '../src/platform'
import { createSharedDevUtilityOwner } from '../src/utility-owner'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function lateRuntime(settle: 'resolve' | 'reject') {
  let bound: typeof scope | undefined
  let finish!: () => void
  const ready = new Promise<void>((resolve, reject) => {
    finish = () => {
      if (settle === 'resolve') {
        bound = scope
        resolve()
      } else reject(new Error('identity scope is unbound'))
    }
  })
  ready.catch(() => undefined)
  const runtime = {
    ready,
    state: () =>
      bound ? { status: 'ready' } : { status: 'unavailable', reason: 'channel_unauthenticated' },
    preferenceScope: () => bound,
    capabilitySnapshot: async (requested: typeof scope) => ({
      scope: requested,
      granted: [],
      unavailable: [],
      channelGeneration: 1,
      observedAt: new Date(0).toISOString(),
    }),
    execute: async () => {
      throw new Error('unused')
    },
  } as unknown as DevRuntimeService
  return { runtime, finish, ready }
}

function observe(runtime: DevRuntimeService) {
  const seen: Array<{ status: string; revision: number }> = []
  let dispose!: () => void
  createRoot((d) => {
    dispose = d
    const owner = createSharedDevUtilityOwner(runtime)
    createEffect(
      () => {
        const context = owner.context()
        return { status: context.runtime.state().status, revision: context.revision }
      },
      (entry) => {
        seen.push(entry)
      }
    )
  })
  // Solid 2 runs the effect's first pass when the root's work flushes.
  flush()
  return { seen, dispose: () => dispose() }
}

test('a pane reading the utility context learns when the runtime becomes ready', async () => {
  const { runtime, finish, ready } = lateRuntime('resolve')
  const { seen, dispose } = observe(runtime)
  expect(seen.map((entry) => entry.status)).toEqual(['unavailable'])

  finish()
  await ready
  await pause(20)
  dispose()

  expect(seen.at(-1)?.status).toBe('ready')
  // One observed transition is exactly one revision: the in-flight archive fence allows +1.
  expect(seen.at(-1)!.revision - seen[0]!.revision).toBe(1)
})

test('a runtime whose scope is refused re-reads once and stays unavailable without a revision change', async () => {
  const { runtime, finish, ready } = lateRuntime('reject')
  const { seen, dispose } = observe(runtime)

  finish()
  await ready.catch(() => undefined)
  await pause(20)
  dispose()

  expect(seen.at(-1)?.status).toBe('unavailable')
  expect(seen.at(-1)!.revision).toBe(seen[0]!.revision)
})
