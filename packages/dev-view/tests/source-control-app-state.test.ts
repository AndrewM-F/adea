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

const pull = (id: string, title: string) => ({
  id,
  repoId: 'repo-1',
  number: Number(id.slice(-1)),
  title,
  state: 'open',
  headRef: `branch-${id}`,
  draft: false,
  author: { login: 'dana', kind: 'user' },
  crossRepository: false,
  labels: [],
  assignees: [],
  requestedReviewers: [],
  reviews: [],
  mergeable: 'mergeable',
  mergeState: 'clean',
  checks: { state: 'success', passing: 1, failing: 0, running: 0, skipped: 0, total: 1 },
  linkedIssues: [],
})

describe('a sync that changed nothing keeps every row', () => {
  // Each sync re-reads every repository one at a time; the keyed sidebar and
  // inbox lists compare rows by object, so fresh objects rebuilt every row.
  const repo = {
    id: 'repo-1',
    remote: {
      provider: 'github',
      host: 'github.com',
      ownerPath: 'octo',
      displayUrl: 'github.com/octo/app',
    },
  }
  function syncingClient(titles: () => readonly string[]) {
    return {
      account: async () => ACCOUNT,
      projects: async () => [
        { id: 'project-1', repoIds: ['repo-1'], lifecycle: 'ready', scope: {} },
      ],
      repos: async () => [structuredClone(repo)],
      worktrees: async () => [
        { id: 'worktree-1', repoId: 'repo-1', headRef: 'branch-pr-1', archived: false },
      ],
      sessions: async () => [
        {
          id: 'session-1',
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          lifecycle: 'ready',
          archived: false,
        },
      ],
      setRepoProviders: () => undefined,
      summaries: async () => ({
        items: titles().map((title, index) => pull(`pr-${index + 1}`, title)),
      }),
      repository: async () => ({ id: 'repo-1' }),
    } as unknown as ScmClient
  }

  test('tree rows and linked pull requests keep their objects; a change replaces only its row', async () => {
    let titles = ['First', 'Second']
    const state = createState(syncingClient(() => titles))
    await state.sync()
    const tree = state.tree()
    const [first, second] = state.openPulls('repo-1')
    expect(first?.session?.runtimeSessionId).toBe('session-1')

    await state.sync()
    expect(state.tree()).toBe(tree)
    expect(state.openPulls('repo-1')[0]).toBe(first!)
    expect(state.openPulls('repo-1')[1]).toBe(second!)

    titles = ['First', 'Second, renamed']
    await state.sync()
    expect(state.openPulls('repo-1')[0]).toBe(first!)
    expect(state.openPulls('repo-1')[1]).not.toBe(second!)
    expect(state.openPulls('repo-1')[1]?.title).toBe('Second, renamed')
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

describe('source control app checkouts on this device', () => {
  test('a sync finds checkouts beside registered ones, and opening one adds it', async () => {
    clearSourceControlSnapshots()
    const browsed: string[] = []
    const imported: string[] = []
    let adopted = false
    const repoA = {
      ...catalogRepo('repo-a'),
      canonicalRoot: '/Users/amf/Developer/Adea/repo-a',
      lifecycle: 'ready',
    }
    const plane = {
      id: 'repo-plane',
      canonicalRoot: '/Users/amf/Developer/Adea/control-plane',
      lifecycle: 'ready',
      remote: {
        provider: 'github',
        host: 'github.com',
        ownerPath: 'adea-ai/control-plane',
        displayUrl: 'https://github.com/adea-ai/control-plane',
      },
    }
    const client = {
      ...catalogClient([]),
      projects: async () => [
        { id: 'project-a', repoIds: ['repo-a'], lifecycle: 'active' },
        ...(adopted ? [{ id: 'project-plane', repoIds: ['repo-plane'], lifecycle: 'active' }] : []),
      ],
      repos: async () => (adopted ? [repoA, plane] : [repoA]),
      accountRepositories: async () => [
        { nameWithOwner: 'adea-ai/control-plane', url: 'https://github.com/adea-ai/control-plane' },
      ],
      browse: async (directory: string) => {
        browsed.push(directory)
        return directory === '/Users/amf/Developer/Adea/'
          ? [
              {
                name: 'control-plane',
                fullPath: '/Users/amf/Developer/Adea/control-plane',
                remotes: [
                  { provider: 'github', host: 'github.com', ownerPath: 'Adea-AI/control-plane' },
                ],
              },
            ]
          : undefined
      },
      importCheckout: async (path: string) => {
        imported.push(path)
        adopted = true
        return { id: 'project-plane' }
      },
    } as unknown as ScmClient
    const state = createSourceControlState({ client, storage: storage(), now: () => 1 })
    await state.sync()
    expect(browsed[0]).toBe('/Users/amf/Developer/Adea/')
    const row = state.activeProjects().find((candidate) => candidate.name === 'control-plane')!
    expect(row.local).toEqual({ path: '/Users/amf/Developer/Adea/control-plane' })

    const added = await state.adoptLocal(row)
    expect(imported).toEqual(['/Users/amf/Developer/Adea/control-plane'])
    expect(added?.repoId).toBe('repo-plane')
    expect(state.selection()).toEqual({
      kind: 'project',
      repoId: 'repo-plane',
      projectId: 'project-plane',
    })
    expect(
      state.activeProjects().filter((candidate) => candidate.name === 'control-plane')
    ).toHaveLength(1)
  })

  test('a checkout registered without a remote is re-read, not offered as a new project', async () => {
    clearSourceControlSnapshots()
    const refreshed: string[] = []
    const imported: string[] = []
    let proven = false
    const themesRoot = '/Users/amf/Developer/Adea/themes'
    const remote = {
      provider: 'gitlab',
      host: 'gitlab.com',
      ownerPath: 'adea-ai/themes',
      displayUrl: 'https://gitlab.com/adea-ai/themes',
    }
    const themes = () => ({
      id: 'repo-themes',
      kind: 'git',
      canonicalRoot: themesRoot,
      lifecycle: 'ready',
      version: proven ? 2 : 1,
      ...(proven ? { remote } : {}),
    })
    const client = {
      ...catalogClient([]),
      projects: async () => [
        { id: 'project-themes', repoIds: ['repo-themes'], lifecycle: 'active' },
      ],
      repos: async () => [themes()],
      account: async (provider: ScmProvider = 'github') => ({ ...ACCOUNT, provider }),
      accountRepositories: async (provider: ScmProvider) =>
        provider === 'gitlab'
          ? [{ nameWithOwner: 'adea-ai/themes', url: 'https://gitlab.com/adea-ai/themes' }]
          : [],
      browse: async (directory: string) =>
        directory === '/Users/amf/Developer/Adea/'
          ? [
              {
                name: 'themes',
                fullPath: themesRoot,
                remotes: [{ provider: 'gitlab', host: 'gitlab.com', ownerPath: 'adea-ai/themes' }],
              },
            ]
          : undefined,
      refreshRepo: async (repoId: string) => {
        refreshed.push(repoId)
        proven = true
        return themes()
      },
      importCheckout: async (path: string) => {
        imported.push(path)
        throw Object.assign(new Error('a project is already bound to this authorized root'), {
          code: 'identity_mismatch',
        })
      },
    } as unknown as ScmClient
    const state = createSourceControlState({ client, storage: storage(), now: () => 1 })
    await state.sync()
    expect(refreshed).toEqual(['repo-themes'])
    const rows = state.activeProjects().filter((candidate) => candidate.name === 'themes')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.local).toBeUndefined()
    expect(rows[0]!.projectId).toBe('project-themes')
    expect(imported).toEqual([])
  })

  test('opening a checkout another project already holds opens that project', async () => {
    clearSourceControlSnapshots()
    let proven = false
    const root = '/Users/amf/Developer/Adea/themes'
    const remote = {
      provider: 'github',
      host: 'github.com',
      ownerPath: 'adea-ai/themes',
      displayUrl: 'https://github.com/adea-ai/themes',
    }
    const client = {
      ...catalogClient([]),
      projects: async () => [
        { id: 'project-themes', repoIds: ['repo-themes'], lifecycle: 'active' },
      ],
      repos: async () => [
        {
          id: 'repo-themes',
          kind: 'git',
          canonicalRoot: root,
          lifecycle: 'ready',
          version: 1,
          ...(proven ? { remote } : {}),
        },
      ],
      refreshRepo: async () => {
        proven = true
        return {}
      },
      importCheckout: async () => {
        throw Object.assign(new Error('a project is already bound to this authorized root'), {
          code: 'identity_mismatch',
        })
      },
    } as unknown as ScmClient
    const state = createSourceControlState({ client, storage: storage(), now: () => 1 })
    await state.sync()
    const added = await state.adoptLocal({
      key: 'remote',
      remote: { nameWithOwner: 'adea-ai/themes' },
      local: { path: root },
      projectId: '',
      repoId: 'remote:github.com/adea-ai/themes',
      owner: 'adea-ai',
      name: 'themes',
      projectName: 'adea-ai/themes',
      host: 'github.com',
      provider: 'github',
      archived: false,
      openCountMore: false,
    })
    expect(added?.projectId).toBe('project-themes')
  })
})
