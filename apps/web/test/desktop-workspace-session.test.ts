import { workspaceStore } from '@adea-ai/state'
import { describe, expect, test } from 'bun:test'
import { createMemo, createRoot, createSignal, flush, onCleanup } from 'solid-js'

import type { ApiWorkspaceBootstrapResponse } from '@adea-ai/api-client'
import type { DesktopSession } from '@adea-ai/auth/desktop'

import {
  bootstrapDesktopWorkspace,
  createWorkspaceRequestGuard,
  flushWorkspaceTakedown,
  deviceLocalWorkspace,
  prepareDeviceLocalWorkspace,
  loadTemporaryWorkspaceCredential,
  transitionDesktopWorkspaceIdentity,
  withListedWorkspaces,
  type DesktopWorkspaceBootstrap,
  showDesktopWorkspace,
} from '../src/lib/desktop-workspace-session'

const workspace = {
  id: 'workspace-1',
  name: 'My Adea',
  scene: 'home' as const,
  accent: null,
  logo: { kind: 'monogram' as const },
  sortOrder: 0,
  version: 1,
  updatedAt: '2026-08-25T00:00:00.000Z',
}

function bootstrap(
  temporary: boolean,
  temporaryCredential?: string
): ApiWorkspaceBootstrapResponse {
  return {
    activeWorkspace: workspace,
    principal: { temporary },
    ...(temporaryCredential ? { temporaryCredential } : {}),
    workspaces: [workspace],
  }
}

describe('desktop workspace session', () => {
  test('retires the guest view before switching clients while a same-workspace claim is pending', async () => {
    const guestState: DesktopWorkspaceBootstrap = {
      accountLabel: null,
      temporary: true,
      temporaryCredential: `adea_tmp_${'g'.repeat(43)}`,
      temporaryCredentialPersisted: true,
      workspace,
      workspaces: [workspace],
    }
    const accountState: DesktopWorkspaceBootstrap = {
      accountLabel: 'ADEA account',
      temporary: false,
      temporaryCredential: null,
      temporaryCredentialPersisted: false,
      userId: 'account-user',
      workspace,
      workspaces: [workspace],
    }
    const accountSession: DesktopSession = {
      credential: 'account-session-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId: 'account-session',
    }
    let activeSession: DesktopSession | undefined
    let workspaceState: DesktopWorkspaceBootstrap | null = guestState
    let mountedPrincipal: string | null | undefined = null
    const events: string[] = []
    let resolveBootstrap!: (result: DesktopWorkspaceBootstrap) => void
    const heldBootstrap = new Promise<DesktopWorkspaceBootstrap>((resolve) => {
      resolveBootstrap = resolve
    })

    const opening = (async () => {
      transitionDesktopWorkspaceIdentity({
        currentSession: activeSession,
        nextSession: accountSession,
        workspaceIds: [workspaceState?.workspace?.id],
        invalidateWorkspace: (workspaceId) => events.push(`invalidate:${workspaceId}`),
        retireWorkspace: () => {
          workspaceState = null
          mountedPrincipal = undefined
          events.push('retire-view')
        },
        setSession: (next) => {
          activeSession = next
          events.push('publish-session')
        },
      })
      expect(workspaceState).toBeNull()
      expect(mountedPrincipal).toBeUndefined()
      const next = await heldBootstrap
      workspaceState = next
      mountedPrincipal = next.userId ?? null
      events.push('mount-account-view')
    })()

    // The old view is gone throughout the network wait, even though the claim
    // returns the same workspace id under a different principal.
    expect(workspace.id).toBe(accountState.workspace?.id)
    expect(activeSession).toEqual(accountSession)
    expect(workspaceState).toBeNull()
    expect(events).toEqual([`invalidate:${workspace.id}`, 'retire-view', 'publish-session'])
    resolveBootstrap(accountState)
    await opening
    expect(workspaceState?.workspace?.id).toBe(workspace.id)
    expect(mountedPrincipal).toBe('account-user')
    expect(events.at(-1)).toBe('mount-account-view')
  })

  test('does not retire a workspace when retrying with the same session', () => {
    const session: DesktopSession = {
      credential: 'same-session-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId: 'same-session',
    }
    const events: string[] = []
    expect(
      transitionDesktopWorkspaceIdentity({
        currentSession: session,
        nextSession: { ...session },
        workspaceIds: ['workspace-1'],
        invalidateWorkspace: () => events.push('invalidate'),
        retireWorkspace: () => events.push('retire'),
        setSession: () => events.push('session'),
      })
    ).toBeFalse()
    expect(events).toEqual(['session'])
  })

  test('retires the old principal when authentication reuses a session id with a new credential', () => {
    const previous: DesktopSession = {
      credential: 'previous-principal-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId: 'rotated-session-id',
    }
    const next: DesktopSession = {
      ...previous,
      credential: 'next-principal-token',
    }
    const events: string[] = []
    expect(
      transitionDesktopWorkspaceIdentity({
        currentSession: previous,
        nextSession: next,
        workspaceIds: ['workspace-1'],
        invalidateWorkspace: (workspaceId) => events.push(`invalidate:${workspaceId}`),
        retireWorkspace: () => events.push('retire'),
        setSession: () => events.push('session'),
      })
    ).toBeTrue()
    expect(events).toEqual(['invalidate:workspace-1', 'retire', 'session'])
  })

  test('prevents an older workspace request from overwriting a newer callback request', () => {
    const guard = createWorkspaceRequestGuard()
    const guestRequestIsCurrent = guard.begin()
    const callbackRequestIsCurrent = guard.begin()

    expect(guestRequestIsCurrent()).toBeFalse()
    expect(callbackRequestIsCurrent()).toBeTrue()
  })

  test('does not block guest startup when the temporary credential vault does not answer', async () => {
    await expect(
      loadTemporaryWorkspaceCredential(() => new Promise<string | null>(() => undefined), 5)
    ).resolves.toBeNull()
  })

  test('creates and saves a guest credential without requiring sign-in', async () => {
    const saved: string[] = []
    const result = await bootstrapDesktopWorkspace({
      createClient: ({ session, temporaryCredential }) => {
        expect(session).toBeUndefined()
        expect(temporaryCredential).toBeUndefined()
        return {
          bootstrapWorkspace: async () => bootstrap(true, `adea_tmp_${'a'.repeat(43)}`),
          claimTemporaryWorkspace: async () => ({ claimed: true as const }),
        }
      },
      storedTemporaryCredential: null,
      temporaryVault: {
        clear: async () => undefined,
        save: async (credential) => void saved.push(credential),
      },
    })

    expect(result.temporary).toBe(true)
    expect(result.workspace).toEqual(workspace)
    expect(saved).toEqual([`adea_tmp_${'a'.repeat(43)}`])
  })

  test('a connection that never answers ends the open instead of holding the window', async () => {
    const opening = bootstrapDesktopWorkspace({
      createClient: () => ({
        bootstrapWorkspace: () => new Promise<never>(() => undefined),
        claimTemporaryWorkspace: async () => ({ claimed: true as const }),
      }),
      storedTemporaryCredential: null,
      temporaryVault: { clear: async () => undefined, save: async () => undefined },
      timeoutMs: 1,
    })
    await expect(opening).rejects.toThrow('did not answer')
  })

  test('keeps the guest workspace usable when device credential persistence is unavailable', async () => {
    const credential = `adea_tmp_${'d'.repeat(43)}`
    const result = await bootstrapDesktopWorkspace({
      createClient: ({ session, temporaryCredential }) => {
        expect(session).toBeUndefined()
        expect(temporaryCredential).toBeUndefined()
        return {
          bootstrapWorkspace: async () => bootstrap(true, credential),
          claimTemporaryWorkspace: async () => ({ claimed: true as const }),
        }
      },
      storedTemporaryCredential: null,
      temporaryVault: {
        clear: async () => undefined,
        save: async () => {
          throw new Error('device credential vault unavailable')
        },
      },
    })

    expect(result.temporary).toBe(true)
    expect(result.temporaryCredential).toBe(credential)
    expect(result.temporaryCredentialPersisted).toBe(false)
  })

  test('reopens an existing guest workspace with its stored credential', async () => {
    const stored = `adea_tmp_${'b'.repeat(43)}`
    const result = await bootstrapDesktopWorkspace({
      createClient: ({ session, temporaryCredential }) => {
        expect(session).toBeUndefined()
        expect(temporaryCredential).toBe(stored)
        return {
          bootstrapWorkspace: async () => bootstrap(true),
          claimTemporaryWorkspace: async () => ({ claimed: true as const }),
        }
      },
      storedTemporaryCredential: stored,
      temporaryVault: {
        clear: async () => undefined,
        save: async () => undefined,
      },
    })

    expect(result.temporaryCredential).toBe(stored)
    expect(result.workspace.id).toBe('workspace-1')
  })

  test('adopts and saves the credential the cloud issues when it did not recognize the stored one', async () => {
    const stored = `adea_tmp_${'e'.repeat(43)}`
    const issued = `adea_tmp_${'f'.repeat(43)}`
    const saved: string[] = []
    const result = await bootstrapDesktopWorkspace({
      createClient: ({ temporaryCredential }) => {
        expect(temporaryCredential).toBe(stored)
        return {
          bootstrapWorkspace: async () => bootstrap(true, issued),
          claimTemporaryWorkspace: async () => ({ claimed: true as const }),
        }
      },
      storedTemporaryCredential: stored,
      temporaryVault: {
        clear: async () => undefined,
        save: async (credential) => void saved.push(credential),
      },
    })

    expect(result.temporaryCredential).toBe(issued)
    expect(result.temporaryCredentialPersisted).toBe(true)
    expect(saved).toEqual([issued])
  })

  test('claims the guest workspace after optional desktop sign-in', async () => {
    const stored = `adea_tmp_${'c'.repeat(43)}`
    const calls: string[] = []
    const result = await bootstrapDesktopWorkspace({
      createClient: ({ session, temporaryCredential }) => ({
        bootstrapWorkspace: async () => {
          calls.push(`bootstrap:${session?.sessionId ?? 'guest'}:${temporaryCredential ?? 'none'}`)
          return bootstrap(false)
        },
        claimTemporaryWorkspace: async (credential) => {
          calls.push(`claim:${session?.sessionId}:${credential}`)
          return { claimed: true as const }
        },
      }),
      session: {
        credential: 'desktop-secret',
        expiresAt: '2030-01-01T00:00:00.000Z',
        sessionId: 'desktop-session-1',
      },
      storedTemporaryCredential: stored,
      onTemporaryCredentialClaimed: () => void calls.push('claimed'),
      temporaryVault: {
        clear: async () => void calls.push('clear'),
        save: async () => undefined,
      },
    })

    expect(result.temporary).toBe(false)
    expect(result.temporaryCredential).toBeNull()
    expect(calls).toEqual([
      `claim:desktop-session-1:${stored}`,
      'clear',
      'claimed',
      'bootstrap:desktop-session-1:none',
    ])
  })

  test('reports a successful claim before a later account bootstrap failure', async () => {
    const stored = `adea_tmp_${'e'.repeat(43)}`
    let claimed = false

    await expect(
      bootstrapDesktopWorkspace({
        createClient: () => ({
          bootstrapWorkspace: async () => {
            throw new Error('workspace service unavailable')
          },
          claimTemporaryWorkspace: async () => ({ claimed: true as const }),
        }),
        session: {
          credential: 'desktop-secret',
          expiresAt: '2030-01-01T00:00:00.000Z',
          sessionId: 'desktop-session-1',
        },
        storedTemporaryCredential: stored,
        onTemporaryCredentialClaimed: () => {
          claimed = true
        },
        temporaryVault: {
          clear: async () => undefined,
          save: async () => undefined,
        },
      })
    ).rejects.toThrow('workspace service unavailable')

    expect(claimed).toBeTrue()
  })

  test('opens the shell device-local Home with no account and no cloud', () => {
    const local = deviceLocalWorkspace({ workspaceId: 'device-local-ws' }, null)
    expect(local.workspace).toMatchObject({
      id: 'device-local-ws',
      name: 'Home',
      isPersonal: true,
      canDelete: false,
    })
    expect(local.workspaces).toEqual([local.workspace])
    expect(local.accountLabel).toBeNull()
    expect(local.temporaryCredential).toBeNull()
    expect(local.temporaryCredentialPersisted).toBe(false)
  })

  test('keeps a stored guest credential so the cloud workspace returns once reachable', () => {
    const stored = `adea_tmp_${'k'.repeat(43)}`
    const local = deviceLocalWorkspace({ workspaceId: 'device-local-ws' }, stored)
    expect(local.temporaryCredential).toBe(stored)
    expect(local.temporaryCredentialPersisted).toBe(true)
  })
})

describe('authoritative local Home preparation', () => {
  const scope = { accountId: 'account', workspaceId: 'local-home', runtimeNodeId: 'node' }
  test('uses the selected local workspace for content and Home', async () => {
    const authorized: string[] = []
    const home = await prepareDeviceLocalWorkspace({
      selector: { selectDeviceLocal: async () => ({ ok: true, scope, kind: 'guest' }) },
      requestIsCurrent: () => true,
      authorizeWorkspace: async (id) => {
        authorized.push(id)
      },
      storedTemporaryCredential: 'retained-for-next-cloud-bootstrap',
    })
    expect(authorized).toEqual(['local-home'])
    expect(home?.workspace.id).toBe('local-home')
    expect(home?.temporaryCredential).toBe('retained-for-next-cloud-bootstrap')
  })
  test('refused or superseded local selection cannot authorize content', async () => {
    let current = true
    for (const refuse of [true, false]) {
      current = true
      const authorized: string[] = []
      const home = await prepareDeviceLocalWorkspace({
        selector: {
          selectDeviceLocal: async () => {
            if (refuse) return { ok: false, code: 'identity_mismatch', message: 'paired' }
            current = false
            return { ok: true, scope, kind: 'guest' }
          },
        },
        requestIsCurrent: () => current,
        authorizeWorkspace: async (id) => {
          authorized.push(id)
        },
        storedTemporaryCredential: null,
      })
      expect(home).toBeUndefined()
      expect(authorized).toEqual([])
    }
  })
  test('a superseded content authorization cannot commit Home', async () => {
    let current = true
    const home = await prepareDeviceLocalWorkspace({
      selector: { selectDeviceLocal: async () => ({ ok: true, scope, kind: 'guest' }) },
      requestIsCurrent: () => current,
      authorizeWorkspace: async () => {
        current = false
      },
      storedTemporaryCredential: null,
    })
    expect(home).toBeUndefined()
  })
})

test('startup preserves the existing authorized device workspace instead of resetting it', async () => {
  let reset = false
  const scope = { accountId: 'account', runtimeNodeId: 'node', workspaceId: 'retained-workspace' }
  const local = await prepareDeviceLocalWorkspace({
    preserveCurrentScope: true,
    requestIsCurrent: () => true,
    selector: {
      selectForStartup: async () => ({
        ok: true,
        scope,
        workspaceId: scope.workspaceId,
        kind: 'device',
      }),
      selectDeviceLocal: async () => {
        reset = true
        throw new Error('must not reset')
      },
    },
    authorizeWorkspace: async () => undefined,
    storedTemporaryCredential: null,
  })
  expect(local?.workspace.id).toBe(scope.workspaceId)
  expect(local?.deviceLocal).toBe(true)
  expect(reset).toBe(false)
})

describe('the workspaces the desktop has open', () => {
  const home = { ...workspace, id: 'home', isPersonal: true }
  const work = { ...workspace, id: 'work', name: 'Work' }
  const state: DesktopWorkspaceBootstrap = {
    accountLabel: 'Ann',
    temporary: false,
    temporaryCredential: null,
    temporaryCredentialPersisted: false,
    userId: 'ann',
    workspace: work,
    workspaces: [home, work],
  }

  test('an archived workspace leaves the list and Home opens in its place', () => {
    const next = withListedWorkspaces(state, [home])
    expect(next.workspaces).toEqual([home])
    expect(next.workspace?.id).toBe('home')
    expect(withListedWorkspaces(state, []).workspace).toBeNull()
  })

  test('a renamed workspace stays open under its new name', () => {
    const renamed = { ...work, name: 'Renamed', version: 2 }
    expect(withListedWorkspaces(state, [home, renamed]).workspace).toEqual(renamed)
  })

  test('the same list, and a Home that lives on this computer, keep the state', () => {
    expect(withListedWorkspaces(state, [{ ...home }, { ...work }])).toBe(state)
    const local = { ...state, deviceLocal: true }
    expect(withListedWorkspaces(local, [])).toBe(local)
  })
})

test('opening the workspace already shown again keeps what is typed in it', () => {
  const store = workspaceStore.getState()
  const local = deviceLocalWorkspace({ workspaceId: 'local-workspace' }, null)
  const calls: string[] = []
  const show = (current: typeof local | null, next: typeof local) =>
    showDesktopWorkspace({
      current,
      shownWorkspaceId: current?.workspace.id ?? null,
      next,
      takeDown: () => calls.push(`down with ${workspaceStore.snapshot().drafts.chat}`),
      switchWorkspace: store.switchWorkspace,
      show: (shown) => calls.push(`show ${shown.workspace?.id}`),
    })

  show(null, local)
  store.setDraft('chat', 'A long message')
  show(local, deviceLocalWorkspace({ workspaceId: 'local-workspace' }, null))
  expect(workspaceStore.snapshot().drafts).toEqual({ chat: 'A long message' })

  // Another workspace: the old view is gone, with its draft saved, before the store is reset.
  show(local, deviceLocalWorkspace({ workspaceId: 'other-workspace' }, null))
  expect(calls).toEqual([
    'show local-workspace',
    'show local-workspace',
    'down with A long message',
    'show other-workspace',
  ])
  store.switchWorkspace(null)
})

describe('flushWorkspaceTakedown', () => {
  test('a cleanup error is reported and never stops the sign-out that closed the view', () => {
    const raised = new Error('a view cleanup threw')
    const reported: unknown[] = []
    let session: DesktopSession | undefined = {} as DesktopSession
    transitionDesktopWorkspaceIdentity({
      currentSession: { sessionId: 'one' } as DesktopSession,
      nextSession: undefined,
      workspaceIds: [],
      invalidateWorkspace: () => undefined,
      retireWorkspace: () =>
        flushWorkspaceTakedown(
          () => {
            throw raised
          },
          (error) => reported.push(error)
        ),
      setSession: (next) => {
        session = next
      },
    })
    expect(session).toBeUndefined()
    expect(reported).toEqual([raised])
  })

  test('a takedown with no error reports nothing', () => {
    const reported: unknown[] = []
    let flushed = 0
    flushWorkspaceTakedown(
      () => {
        flushed += 1
      },
      (error) => reported.push(error)
    )
    expect({ flushed, reported }).toEqual({ flushed: 1, reported: [] })
  })

  test('the next workspace opens after a view that threw while closing', () => {
    const reported: unknown[] = []
    const [workspaceId, setWorkspaceId] = createSignal<string | null>('account')
    const { dispose, view } = createRoot((disposeRoot) => ({
      dispose: disposeRoot,
      view: createMemo(() => {
        const id = workspaceId()
        if (id === 'account')
          onCleanup(() => {
            throw new Error('a view cleanup threw')
          })
        return id
      }),
    }))
    expect(view()).toBe('account')

    setWorkspaceId(null)
    flushWorkspaceTakedown(flush, (error) => reported.push(error))
    expect(reported).toHaveLength(1)
    expect(view()).toBeNull()

    setWorkspaceId('local')
    flush()
    expect(view()).toBe('local')
    dispose()
  })
})
