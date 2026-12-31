// Settings › Connections keeps one projection per snapshot and reuses the installed
// harness set while the install picker and git selects re-render.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { HARNESS_CATALOG } from '@adea-ai/types/harness-catalog'
import type { CredentialRef, Scope } from '@adea-ai/types/dev-runtime'

import type { WorkspaceConnectionsSnapshot } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ConnectionsPane } = await import('../../src/connections-pane')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-00000000000a',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function realisticSnapshot() {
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
    for (let index = 0; index < 30; index += 1) {
      credentialRefs.push({
        id: `provider-${hostIndex}-${index}`,
        scope: SCOPE,
        label: `${host} key ${index}`,
        host,
        kind: index % 9 === 0 ? 'ssh_key' : 'other',
        state: index % 13 === 0 ? 'revoked' : 'ready',
        version: 1,
      })
    }
  }
  for (const [hostIndex, host] of gitHosts.entries()) {
    for (let index = 0; index < 4; index += 1) {
      credentialRefs.push({
        id: `git-${hostIndex}-${index}`,
        scope: SCOPE,
        label: `${host} token ${index}`,
        host,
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
        version: 1,
      })
    }
  }
  const catalogIds = HARNESS_CATALOG.map((entry) => entry.id)
  const availableHarnesses = Array.from({ length: 48 }, (_, index) => ({
    harnessId: catalogIds[index] ?? `family-${index}`,
    displayName: `Provider ${index}`,
    accountHosts:
      index % 5 === 0
        ? []
        : index % 5 === 1
          ? [providerHosts[0]!]
          : index % 5 === 2
            ? [providerHosts[0]!, providerHosts[1]!]
            : index % 5 === 3
              ? [providerHosts[2]!, providerHosts[3]!]
              : [providerHosts[4]!, providerHosts[5]!],
    auth: 'ready' as const,
    version: `1.${index % 9}.0`,
    latestVersion: `2.${index % 4}.0`,
    ...(index % 3 === 0
      ? {
          update: {
            manager: 'npm' as const,
            command: `npm install -g ${catalogIds[index] ?? index}@latest`,
          },
        }
      : {}),
  }))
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
  } as unknown as WorkspaceConnectionsSnapshot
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

test('a mounted pane reuses its projections for the picker and git selection', async () => {
  const base = realisticSnapshot()
  const fixture = countedReads(base)
  let current = fixture.value
  let setGitInput: unknown
  const service = {
    load: async () => current,
    checkHarnessUpdates: async () => current.connections,
    setGitHosting: async (input: {
      host: string
      credentialRefId: string | null
      expectedVersion: number
    }) => {
      setGitInput = input
      current = {
        ...current,
        connections: {
          ...current.connections,
          version: current.connections.version + 1,
          gitHosting: current.connections.gitHosting.map((binding) =>
            binding.host === input.host
              ? { ...binding, credentialRefId: input.credentialRefId ?? '' }
              : binding
          ),
        },
      }
      return current.connections
    },
    updateHarness: async () => current.connections,
    installHarness: {
      install: async (harnessId: string) => ({
        harnessId,
        state: 'absent',
        observedAt: 'now',
      }),
      status: async (harnessId: string) => ({
        harnessId,
        state: 'absent',
        observedAt: 'now',
      }),
    },
  } as unknown as Parameters<typeof ConnectionsPane>[0]['service']

  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(() => <ConnectionsPane service={service} />, container)
  await settle()

  expect(container.querySelectorAll('[data-harness-id]')).toHaveLength(48)
  expect(container.querySelectorAll('select[aria-label^="Credential for "]')).toHaveLength(30)
  // Mount plus the unchanged update check stays linear rather than rebuilding every
  // row projection for each reactive read.
  expect(fixture.reads()).toBeLessThan(60_000)

  const beforePicker = fixture.reads()
  const discover = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === 'Discover more'
  )!
  discover.click()
  await settle()
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(fixture.reads() - beforePicker).toBeLessThan(500)

  ;[...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent?.trim() === 'Done')
    ?.click()
  await settle()

  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Credential for gitlab.com"]'
  )!
  const next = [...select.options].find(
    (option) => !option.disabled && option.value !== '' && option.value !== select.value
  )!
  select.value = next.value
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()

  expect(setGitInput).toEqual({
    host: 'gitlab.com',
    credentialRefId: next.value,
    expectedVersion: 3,
  })
  expect(
    container.querySelector<HTMLSelectElement>('select[aria-label="Credential for gitlab.com"]')
      ?.value
  ).toBe(next.value)
})
