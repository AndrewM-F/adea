import { describe, expect, test } from 'bun:test'

import type { ApiWorkspaceBootstrapResponse } from '@adea-ai/api-client'

import {
  bootstrapDesktopWorkspace,
  createWorkspaceRequestGuard,
  deviceLocalWorkspace,
  prepareDeviceLocalWorkspace,
  loadTemporaryWorkspaceCredential,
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
