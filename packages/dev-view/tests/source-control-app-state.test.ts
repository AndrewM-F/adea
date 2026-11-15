import { describe, expect, test } from 'bun:test'
import type { GitHubAccount } from '@adea-ai/types/dev-runtime'

import type { ScmClient } from '../src/source-control-app/client'
import { defaultPreferences } from '../src/source-control-app/model/persistence'
import type { ScmProvider } from '../src/source-control-app/model/types'
import {
  clearSourceControlSnapshots,
  createSourceControlState,
} from '../src/source-control-app/state'

const ACCOUNT: GitHubAccount = {
  provider: 'github',
  host: 'github.com',
  login: 'octocat',
  observedAt: '2026-10-03T12:00:00.000Z',
}

/**
 * A client whose `account` waits for the test to release it, so the state's
 * loading window is observable. Every other operation is unused here.
 */
function gatedAccountClient(): {
  client: ScmClient
  release(result: () => GitHubAccount): void
} {
  let settle: (result: () => GitHubAccount) => void = noRelease
  const client = {
    account: (_provider: ScmProvider = 'github') =>
      new Promise<GitHubAccount>((resolve, reject) => {
        settle = (result) => {
          try {
            resolve(result())
          } catch (error) {
            reject(error)
          }
        }
      }),
  }
  return { client: client as unknown as ScmClient, release: (result) => settle(result) }
}

function noRelease(): GitHubAccount {
  throw new Error('the account check was never released')
}

function createState(client: ScmClient) {
  return createSourceControlState({
    client,
    storage: {
      loadPreferences: () => ({ ...defaultPreferences }),
      savePreferences: () => undefined,
    } as never,
    now: () => 0,
  })
}

describe('source control app provider accounts', () => {
  test('a check reports loading while the last settled account stays readable', async () => {
    const { client, release } = gatedAccountClient()
    const state = createState(client)

    // Nothing has settled yet: the dialog row renders "not checked".
    expect(state.account('github').status).toBe('loading')
    expect(state.settledAccount('github')).toBeUndefined()

    const first = state.checkProvider('github')
    expect(state.account('github').status).toBe('loading')
    release(() => ACCOUNT)
    const result = await first
    expect(result.status).toBe('connected')
    expect(state.settledAccount('github')).toEqual({ status: 'connected', account: ACCOUNT })

    // A re-check flips the live account to loading first — the chip and
    // caption must announce it — but the settled account keeps the previous
    // verdict so the affected row renders through the check in place instead
    // of collapsing.
    const second = state.checkProvider('github')
    expect(state.account('github').status).toBe('loading')
    expect(state.settledAccount('github')).toEqual({ status: 'connected', account: ACCOUNT })
    release(() => {
      const error = new Error('gh is not authenticated') as Error & { code?: string }
      error.code = 'unauthenticated'
      throw error
    })
    const settled = await second
    expect(settled.status).toBe('disconnected')
    expect(state.account('github').status).toBe('disconnected')
    expect(state.settledAccount('github')?.status).toBe('disconnected')
  })

  test('providers settle independently', async () => {
    const { client, release } = gatedAccountClient()
    const state = createState(client)
    const github = state.checkProvider('github')
    release(() => ACCOUNT)
    await github
    expect(state.settledAccount('gitlab')).toBeUndefined()
    expect(state.settledAccount('github')?.status).toBe('connected')
  })
})

const catalogRepo = (id: string) => ({
  id,
  remote: {
    provider: 'github',
    host: 'github.com',
    ownerPath: 'adea-ai',
    displayUrl: `https://github.com/adea-ai/${id}`,
  },
})
function catalogClient(log: string[]): ScmClient {
  return {
    account: async () => ACCOUNT,
    projects: async () => [
      { id: 'project-a', repoIds: ['repo-a'], lifecycle: 'active' },
      { id: 'project-b', repoIds: ['repo-b'], lifecycle: 'active' },
    ],
    repos: async () => [catalogRepo('repo-a'), catalogRepo('repo-b')],
    worktrees: async () => [],
    sessions: async () => [],
    setRepoProviders: () => undefined,
    summaries: async (repoId: string) => {
      log.push(repoId)
      return { items: [] }
    },
    repository: async (repoId: string) => ({ id: repoId }),
  } as unknown as ScmClient
}
const storage = (selection?: unknown) =>
  ({
    loadPreferences: () => ({ ...defaultPreferences, ...(selection ? { selection } : {}) }),
    savePreferences: () => undefined,
  }) as never

describe('source control app session snapshot', () => {
  test('a reopened view starts from the last sync and still re-syncs', async () => {
    clearSourceControlSnapshots()
    const log: string[] = []
    const first = createSourceControlState({
      client: catalogClient(log),
      storage: storage(),
      now: () => 5,
      cacheKey: 'scope-1',
    })
    expect(first.catalogLoaded()).toBe(false)
    await first.sync()
    expect(first.pulls().get('repo-a')?.loadedAt).toBe(5)

    const reopened = createSourceControlState({
      client: catalogClient(log),
      storage: storage(),
      now: () => 9,
      cacheKey: 'scope-1',
    })
    // Painted before any read settles.
    expect(reopened.catalogLoaded()).toBe(true)
    expect(reopened.syncedAt()).toBe(5)
    expect(reopened.account().status).toBe('connected')
    expect(reopened.pulls().get('repo-b')?.loadedAt).toBe(5)
    expect(reopened.tree().owners.flatMap((owner) => owner.projects)).toHaveLength(2)
    await reopened.sync()
    expect(reopened.syncedAt()).toBe(9)

    // Another scope, and a state with no key, start empty.
    for (const cacheKey of ['scope-2', undefined])
      expect(
        createSourceControlState({
          client: catalogClient(log),
          storage: storage(),
          now: () => 0,
          ...(cacheKey ? { cacheKey } : {}),
        }).catalogLoaded()
      ).toBe(false)
  })

  test('a sync reads the open project first', async () => {
    clearSourceControlSnapshots()
    const log: string[] = []
    const state = createSourceControlState({
      client: catalogClient(log),
      storage: storage({ kind: 'project', repoId: 'repo-b', projectId: 'project-b' }),
      now: () => 0,
    })
    await state.sync()
    expect(log[0]).toBe('repo-b')
  })
})
