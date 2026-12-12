import { describe, expect, test } from 'bun:test'

import type { CredentialRef, Scope } from '@adea-ai/types/dev-runtime'

import {
  DEVICE_DEFAULT_VALUE,
  connectionsNotice,
  gitHostingRows,
  harnessAccountRows,
  isConnectionsUnavailable,
  isNewerHarnessVersion,
} from '../../src/connections-model'
import type { WorkspaceConnectionsSnapshot } from '../../src/platform'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-00000000000a',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function ref(id: string, host: string, overrides: Partial<CredentialRef> = {}): CredentialRef {
  return {
    id,
    scope: SCOPE,
    label: `${host} key`,
    host,
    kind: 'github_token',
    state: 'ready',
    version: 1,
    ...overrides,
  }
}

const GITHUB_REF = '00000000-0000-4000-8000-0000000000c1'
const GITLAB_REF = '00000000-0000-4000-8000-0000000000c2'
const SSH_REF = '00000000-0000-4000-8000-0000000000c3'
const ANTHROPIC_REF = '00000000-0000-4000-8000-0000000000c4'
const REVOKED_REF = '00000000-0000-4000-8000-0000000000c5'
const PROFILE_ID = '00000000-0000-4000-8000-0000000000d1'

function snapshot(overrides: Partial<WorkspaceConnectionsSnapshot['connections']> = {}) {
  return {
    connections: {
      scope: SCOPE,
      gitHosting: [],
      harnessAccounts: [],
      version: 0,
      availableHarnesses: [
        {
          harnessId: 'pi',
          displayName: 'Pi',
          accountHosts: ['api.anthropic.com', 'api.openai.com'],
        },
      ],
      ...overrides,
    },
    profiles: [
      {
        id: PROFILE_ID,
        harnessId: 'pi',
        label: 'Work',
        credentialRefId: ANTHROPIC_REF,
        version: 1,
      },
    ],
    credentialRefs: [
      ref(GITHUB_REF, 'github.com'),
      ref(GITLAB_REF, 'gitlab.example.com', { kind: 'git_https' }),
      ref(SSH_REF, 'github.com', { kind: 'ssh_key', label: 'ssh' }),
      ref(ANTHROPIC_REF, 'api.anthropic.com', { kind: 'other' }),
      ref(REVOKED_REF, 'github.com', { state: 'revoked', label: 'old token' }),
    ],
  } as WorkspaceConnectionsSnapshot
}

describe('workspace connections view model', () => {
  test('git hosting rows: one per host, computer default first, usable refs only', () => {
    const rows = gitHostingRows(snapshot())
    expect(rows.map((row) => row.host)).toEqual([
      'github.com',
      'gitlab.com',
      'bitbucket.org',
      'gitlab.example.com',
    ])
    const github = rows[0]!
    expect(github.value).toBe(DEVICE_DEFAULT_VALUE)
    expect(github.options).toEqual([
      { value: DEVICE_DEFAULT_VALUE, label: 'Use computer default' },
      { value: GITHUB_REF, label: 'github.com key' },
    ])
  })

  test('a binding to an unusable ref still renders, disabled, instead of vanishing', () => {
    const rows = gitHostingRows(
      snapshot({ gitHosting: [{ host: 'github.com', credentialRefId: REVOKED_REF }], version: 1 })
    )
    const github = rows.find((row) => row.host === 'github.com')!
    expect(github.value).toBe(REVOKED_REF)
    expect(github.options.at(-1)).toEqual({
      value: REVOKED_REF,
      label: 'old token (revoked)',
      disabled: true,
    })
  })

  test('harness rows list profiles and the provider keys an account may name', () => {
    const [pi] = harnessAccountRows(
      snapshot({ harnessAccounts: [{ harnessId: 'pi', profileId: PROFILE_ID }], version: 1 })
    )
    expect(pi!.value).toBe(PROFILE_ID)
    expect(pi!.options.map((option) => option.value)).toEqual([DEVICE_DEFAULT_VALUE, PROFILE_ID])
    expect(pi!.accountCredentials).toEqual([
      { value: ANTHROPIC_REF, label: 'api.anthropic.com key · api.anthropic.com' },
    ])
  })

  test('every found harness is a row with its version, and only an older install is outdated', () => {
    const rows = harnessAccountRows(
      snapshot({
        availableHarnesses: [
          {
            harnessId: 'pi',
            displayName: 'Pi',
            accountHosts: ['api.anthropic.com'],
            version: '1.5.0',
            latestVersion: '1.5.0',
          },
          {
            harnessId: 'cursor',
            displayName: 'Cursor',
            accountHosts: [],
            version: '2026.10.1',
            latestVersion: '2026.11.2',
            update: { manager: 'self', command: 'cursor-agent update' },
          },
          { harnessId: 'devin', displayName: 'Devin', accountHosts: [] },
        ],
      })
    )
    expect(rows.map((row) => [row.harnessId, row.version, row.outdated])).toEqual([
      ['pi', '1.5.0', false],
      ['cursor', '2026.10.1', true],
      ['devin', undefined, undefined],
    ])
    // Only a family that takes a workspace account offers one.
    expect(rows.map((row) => row.accountFamily)).toEqual(['pi', undefined, undefined])
    expect(rows[1]!.update?.command).toBe('cursor-agent update')
  })

  test("Cursor's dated builds compare by date, then by build", () => {
    expect(isNewerHarnessVersion('2026.12.02-8b70b6c', '2026.12.02-5c6ebdc')).toBe(true)
    expect(isNewerHarnessVersion('2026.12.02-5c6ebdc', '2026.12.02-5c6ebdc')).toBe(false)
    expect(isNewerHarnessVersion('2026.12.01-8b70b6c', '2026.12.02-5c6ebdc')).toBe(false)
    expect(isNewerHarnessVersion('0.10.0', '0.9.3')).toBe(true)
  })

  test('notices are typed and unavailable codes are recognized', () => {
    expect(connectionsNotice('Saving', { code: 'stale_version' })).toContain('changed elsewhere')
    expect(isConnectionsUnavailable({ code: 'capability_unavailable' })).toBe(true)
    expect(isConnectionsUnavailable({ code: 'stale_version' })).toBe(false)
    // A failure nobody typed is not evidence of a disconnected runtime.
    expect(isConnectionsUnavailable(new Error('boom'))).toBe(false)
    // Only a channel that is down claims a disconnect; a provider that ran and failed keeps its own
    // sentence, so the person is told what it said rather than that the runtime is gone.
    expect(isConnectionsUnavailable({ code: 'unavailable' })).toBe(false)
    expect(
      connectionsNotice('Updating Codex', {
        code: 'unavailable',
        message:
          'mise upgrade --global --bump --prune npm:@openai/codex exited with 1: npm provenance for @openai/codex@0.173.0 did not verify',
      })
    ).toBe(
      'Updating Codex failed: mise upgrade --global --bump --prune npm:@openai/codex exited with 1: npm provenance for @openai/codex@0.173.0 did not verify'
    )
    expect(
      connectionsNotice('Updating Codex', {
        code: 'capability_unavailable',
        message: 'the desktop runtime is not connected for this workspace',
      })
    ).toBe('Updating Codex is unavailable: the desktop runtime is not connected.')
    // An update that changed nothing is not a disconnect: its own sentence is shown instead.
    expect(
      connectionsNotice('Updating Pi', {
        code: 'no_new_version',
        message: 'mise upgrade finished, but Pi is still 1.6.1: mise kept the configured version.',
      })
    ).toBe('mise upgrade finished, but Pi is still 1.6.1: mise kept the configured version.')
    expect(isConnectionsUnavailable({ code: 'no_new_version' })).toBe(false)
  })
})
