import { describe, expect, test } from 'bun:test'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'

import { createGitButlerClient } from '../src/gitbutler/client'
import { onGitButlerState } from '../src/gitbutler/state-events'
import type { DevRuntimeService } from '../src/platform'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const state = (worktrees: boolean): GitButlerState => ({
  gitbutler: {
    state: 'installed',
    version: '0.23.2',
    path: '/usr/local/bin/but',
    channel: 'system',
    supported: true,
  },
  testedVersion: '0.23.2',
  downloadMb: 60,
  install: { state: 'idle' },
  worktrees,
  worktreesLocked: false,
  consent: 'skipped',
  sessionBranches: [],
})

/** A runtime that answers every GitButler read with the next state. */
function runtimeAnswering(states: GitButlerState[]): DevRuntimeService {
  let index = 0
  return {
    execute: () =>
      Promise.resolve({ ok: true, value: states[Math.min(index++, states.length - 1)] }),
  } as unknown as DevRuntimeService
}

describe('GitButler state events', () => {
  test('a state one client reads reaches every listener, so the sidebar follows Settings', async () => {
    const settings = createGitButlerClient(
      runtimeAnswering([state(false), state(true)]),
      () => scope
    )
    const heard: boolean[] = []
    const stop = onGitButlerState((next) => heard.push(next.worktrees))
    await settings.status()
    // The Worktrees switch was turned on; Settings reads GitButler again.
    await settings.status()
    expect(heard).toEqual([false, true])
    stop()
    await settings.status()
    expect(heard).toEqual([false, true])
  })

  test('a failed read tells no one', async () => {
    const client = createGitButlerClient(
      {
        execute: () => Promise.resolve({ ok: false, error: { code: 'unavailable' } }),
      } as unknown as DevRuntimeService,
      () => scope
    )
    const heard: GitButlerState[] = []
    const stop = onGitButlerState((next) => heard.push(next))
    await expect(client.status()).rejects.toThrow()
    stop()
    expect(heard).toEqual([])
  })
})
