import { afterEach, describe, expect, test } from 'bun:test'
import { flush } from 'solid-js'
import { workspaceStore } from '@adea-ai/state'
import { createWorkspaceSelectionAuthorityGuard } from '../src/lib/workspace-selection-authority'
import { openThreadSessionWithFallback } from '../src/lib/workspace-thread-session'

const workspaceA = '00000000-0000-4000-8000-000000000002'
const workspaceB = '00000000-0000-4000-8000-000000000004'

function createWorkspaceAGuard() {
  return createWorkspaceSelectionAuthorityGuard({
    audienceEpoch: () => workspaceStore.getState().conversationAudienceEpochs[workspaceA] ?? 0,
    principalId: () => 'fixture-user-a',
    workspaceId: () => workspaceA,
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => {
    resolve = finish
  })
  return { promise, resolve }
}

afterEach(() => workspaceStore.getState().setSelectedWorkspaceId(null))

describe('Thread session Dev fallback', () => {
  test('does not navigate through a stale A fallback after the store selects B', async () => {
    workspaceStore.getState().switchWorkspace(workspaceA)
    const guard = createWorkspaceAGuard()
    const authority = guard.capture()
    const read = deferred<boolean>()
    let readStarted = false
    let devFallbacks = 0

    const opening = openThreadSessionWithFallback({
      authority,
      isCurrentAuthority: guard.isCurrent,
      runtimeSessionId: 'held-agent-session',
      openAgentSession: () => {
        readStarted = true
        return read.promise
      },
      openDevSession: () => {
        devFallbacks += 1
      },
    })
    await Promise.resolve()
    expect(readStarted).toBe(true)

    workspaceStore.getState().switchWorkspace(workspaceB)
    read.resolve(false)
    await opening

    expect(guard.isCurrent(authority)).toBe(false)
    expect(devFallbacks).toBe(0)
    guard.dispose()
  })

  test('keeps the Dev fallback when the same workspace still owns the callback', async () => {
    workspaceStore.getState().switchWorkspace(workspaceA)
    const guard = createWorkspaceAGuard()
    let devFallbacks = 0

    await openThreadSessionWithFallback({
      authority: guard.capture(),
      isCurrentAuthority: guard.isCurrent,
      runtimeSessionId: 'project-agent-session',
      openAgentSession: async () => false,
      openDevSession: () => {
        devFallbacks += 1
      },
    })

    expect(devFallbacks).toBe(1)
    guard.dispose()
  })

  test('does not start a host read if the captured workspace is already stale', async () => {
    workspaceStore.getState().switchWorkspace(workspaceA)
    const guard = createWorkspaceAGuard()
    const authority = guard.capture()
    let hostReads = 0
    let devFallbacks = 0

    workspaceStore.getState().switchWorkspace(workspaceB)
    // The switch has landed (store reads follow writes at the flush).
    flush()
    await openThreadSessionWithFallback({
      authority,
      isCurrentAuthority: guard.isCurrent,
      runtimeSessionId: 'held-agent-session',
      openAgentSession: async () => {
        hostReads += 1
        return false
      },
      openDevSession: () => {
        devFallbacks += 1
      },
    })

    expect(hostReads).toBe(0)
    expect(devFallbacks).toBe(0)
    guard.dispose()
  })

  test('does not navigate through a disposed view while the workspace id stays the same', async () => {
    workspaceStore.getState().switchWorkspace(workspaceA)
    const guard = createWorkspaceAGuard()
    const read = deferred<boolean>()
    let devFallbacks = 0

    const opening = openThreadSessionWithFallback({
      authority: guard.capture(),
      isCurrentAuthority: guard.isCurrent,
      runtimeSessionId: 'held-agent-session',
      openAgentSession: () => read.promise,
      openDevSession: () => {
        devFallbacks += 1
      },
    })
    await Promise.resolve()
    guard.dispose()
    read.resolve(false)
    await opening

    expect(devFallbacks).toBe(0)
  })
})
