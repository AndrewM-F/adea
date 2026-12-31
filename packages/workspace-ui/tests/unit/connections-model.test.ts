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

  test('multi-host account credentials keep credential order and skip unusable refs', () => {
    const base = snapshot({
      availableHarnesses: [
        {
          harnessId: 'pi',
          displayName: 'Pi',
          accountHosts: ['api.openai.com', 'api.anthropic.com', 'api.openai.com'],
        },
      ],
    })
    const refs = [
      ref('a1', 'api.openai.com'),
      ref('a2', 'api.anthropic.com'),
      ref('a3', 'api.openai.com', { state: 'revoked' }),
      ref('a4', 'api.openai.com', { kind: 'ssh_key', label: 'ssh' }),
      ref('a5', 'api.anthropic.com'),
    ]
    const [row] = harnessAccountRows({
      ...base,
      credentialRefs: refs,
    } as WorkspaceConnectionsSnapshot)
    expect(row!.accountCredentials).toEqual([
      { value: 'a1', label: 'api.openai.com key · api.openai.com' },
      { value: 'a2', label: 'api.anthropic.com key · api.anthropic.com' },
      { value: 'a5', label: 'api.anthropic.com key · api.anthropic.com' },
    ])
  })

  test('a binding to a missing account profile stays visible, disabled', () => {
    const base = snapshot({
      harnessAccounts: [{ harnessId: 'pi', profileId: 'missing-profile' }] as never,
    })
    const [row] = harnessAccountRows(base)
    expect(row!.value).toBe('missing-profile')
    expect(row!.options).toEqual([
      { value: DEVICE_DEFAULT_VALUE, label: 'Use computer default' },
      { value: PROFILE_ID, label: 'Work' },
      { value: 'missing-profile', label: 'Unavailable account', disabled: true },
    ])
  })

  test('projections read each input once on a realistic 300-credential snapshot', () => {
    const fixture = realisticSnapshot()
    const tracked = countedReads(fixture)
    const gitRows = gitHostingRows(tracked.value)
    const harnessRows = harnessAccountRows(tracked.value)
    expect(gitRows).toHaveLength(30)
    expect(harnessRows).toHaveLength(48)
    expect(harnessRows.find((row) => row.harnessId === 'pi')?.accountCredentials.length).toBe(144)
    // Indexed projections read the snapshot in a single pass instead of scanning
    // every credential per host and harness (tens of thousands of reads).
    expect(tracked.reads()).toBeLessThan(15_000)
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

function realisticSnapshot(): WorkspaceConnectionsSnapshot {
  const providerHosts = [
    'api.anthropic.com',
    'api.openai.com',
    'api.mistral.ai',
    'api.groq.com',
    'api.deepseek.com',
    'api.x.ai',
  ]
  const gitHosts = [
    'github.com',
    'gitlab.com',
    'bitbucket.org',
    ...Array.from({ length: 27 }, (_, index) => `git${index + 1}.example.com`),
  ]
  const credentialRefs: CredentialRef[] = []
  for (const [hostIndex, host] of providerHosts.entries()) {
    for (let index = 0; index < 30; index += 1)
      credentialRefs.push(
        ref(`provider-${hostIndex}-${index}`, host, {
          kind: index % 9 === 0 ? 'ssh_key' : 'other',
          state: index % 13 === 0 ? 'revoked' : 'ready',
        })
      )
  }
  for (const [hostIndex, host] of gitHosts.entries()) {
    for (let index = 0; index < 4; index += 1)
      credentialRefs.push(
        ref(`git-${hostIndex}-${index}`, host, {
          kind:
            index === 1 && hostIndex % 5 === 0
              ? 'ssh_key'
              : index === 0
                ? 'git_https'
                : 'github_token',
          state:
            index === 2 && hostIndex % 7 === 0
              ? 'expired'
              : index === 3 && hostIndex % 11 === 0
                ? 'revoked'
                : 'ready',
        })
      )
  }
  const availableHarnesses = [
    {
      harnessId: 'pi',
      displayName: 'Pi',
      accountHosts: providerHosts,
      auth: 'ready',
      version: '1.0.0',
      latestVersion: '2.0.0',
      update: { manager: 'npm', command: 'npm install -g pi@latest' },
    },
    ...Array.from({ length: 47 }, (_, index) => ({
      harnessId: `family-${index}`,
      displayName: `Provider ${index}`,
      accountHosts:
        index % 4 === 0
          ? []
          : index % 4 === 1
            ? [providerHosts[0]!]
            : index % 4 === 2
              ? [providerHosts[0]!, providerHosts[1]!]
              : [providerHosts[2]!],
      auth: 'ready',
      version: `1.${index % 9}.0`,
      latestVersion: `2.${index % 4}.0`,
    })),
  ]
  const profiles = Array.from({ length: 96 }, (_, index) => ({
    id: `profile-${index}`,
    harnessId: availableHarnesses[index % 48]!.harnessId as never,
    label: `Account ${index}`,
    credentialRefId: credentialRefs[index % credentialRefs.length]!.id,
    version: 1,
  }))
  const gitHosting = gitHosts.map((host) => {
    const candidate = credentialRefs.find(
      (entry) => entry.host === host && entry.state === 'ready' && entry.kind !== 'ssh_key'
    )!
    return { host, credentialRefId: candidate.id }
  })
  const harnessAccounts = availableHarnesses.slice(0, 24).map((harness) => ({
    harnessId: harness.harnessId,
    profileId: profiles.find((profile) => profile.harnessId === harness.harnessId)!.id,
  }))
  return {
    connections: {
      scope: SCOPE,
      gitHosting,
      harnessAccounts,
      version: 3,
      availableHarnesses,
    },
    profiles,
    credentialRefs,
  } as WorkspaceConnectionsSnapshot
}

function countedReads<T>(value: T) {
  let reads = 0
  const cache = new WeakMap<object, unknown>()
  const wrap = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input
    const cached = cache.get(input)
    if (cached) return cached
    const proxy = new Proxy(input, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' || prop === Symbol.iterator) reads += 1
        return wrap(Reflect.get(target, prop, receiver))
      },
    })
    cache.set(input, proxy)
    return proxy
  }
  return { value: wrap(value) as T, reads: () => reads }
}
