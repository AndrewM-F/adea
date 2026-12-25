// Signing in on a device that still holds a guest credential claims that guest workspace first. A
// guest workspace Adea no longer has (it expired, or an earlier account took it) must not keep the
// person out of their own account on every open.
import { describe, expect, test } from 'bun:test'
import { ApiClientError, type ApiWorkspaceBootstrapResponse } from '@adea-ai/api-client'

import { bootstrapDesktopWorkspace } from '../src/lib/desktop-workspace-session'

const GUEST = `adea_tmp_${'g'.repeat(43)}`
const SESSION = {
  credential: 'c'.repeat(43),
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
}

function open(claim: () => Promise<{ claimed: true }>) {
  const calls: string[] = []
  const opened = bootstrapDesktopWorkspace({
    createClient: ({ session, temporaryCredential }) => ({
      bootstrapWorkspace: async () => {
        calls.push(`bootstrap ${session ? 'account' : 'guest'} ${temporaryCredential ?? 'none'}`)
        return {
          activeWorkspace: { id: 'workspace-1' },
          principal: { temporary: false, userId: 'user-1' },
          workspaces: [],
        } as unknown as ApiWorkspaceBootstrapResponse
      },
      claimTemporaryWorkspace: () => {
        calls.push('claim')
        return claim()
      },
    }),
    session: SESSION,
    storedTemporaryCredential: GUEST,
    onTemporaryCredentialClaimed: () => void calls.push('claimed'),
    temporaryVault: {
      clear: async () => void calls.push('clear'),
      save: async () => void calls.push('save'),
    },
  })
  return { calls, opened }
}

describe('a guest workspace that cannot be claimed', () => {
  test('a guest workspace Adea no longer has never keeps the account closed', async () => {
    const { calls, opened } = open(async () => {
      throw new ApiClientError('Workspace unavailable', 404)
    })
    const workspace = await opened
    expect(workspace.userId).toBe('user-1')
    expect(workspace.temporary).toBe(false)
    // The account is never opened or used with the guest credential beside it.
    expect(workspace.temporaryCredential).toBeNull()
    // Adea answers 404 for a failed claim too, so the credential is kept for the next open.
    expect(calls).toEqual(['claim', 'bootstrap account none'])
  })

  test('a claim that could not be asked fails the open, so it is tried again', async () => {
    for (const error of [new ApiClientError('Unavailable', 503), new TypeError('offline')]) {
      const { calls, opened } = open(async () => {
        throw error
      })
      await expect(opened).rejects.toBe(error)
      expect(calls).toEqual(['claim'])
    }
  })
})
