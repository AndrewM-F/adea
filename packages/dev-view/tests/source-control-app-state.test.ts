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

  test("only the person's own check asks past a cached account", async () => {
    const asked: boolean[] = []
    const state = createState({
      account: async (_provider: ScmProvider, refresh = false) => {
        asked.push(refresh)
        return ACCOUNT
      },
      projects: async () => [],
      repos: async () => [],
      worktrees: async () => [],
      sessions: async () => [],
      setRepoProviders: () => undefined,
      accountRepositories: async () => [],
      browse: async () => [],
    } as unknown as ScmClient)
    await state.checkProvider('gitlab')
    expect(asked).toEqual([true])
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

  test('a background account check that got no answer keeps the page and its lists', async () => {
    let failure: { code: string } | undefined
    const client = {
      ...syncingClient(() => ['First', 'Second']),
      account: async () => {
        if (failure) throw Object.assign(new Error('no answer'), failure)
        return ACCOUNT
      },
    } as unknown as ScmClient
    const state = createState(client)
    await state.sync()
    expect(state.openPulls('repo-1')).toHaveLength(2)

    // Regression: one timed out check replaced the whole page with "Connect GitHub", closing the
    // open pull request with any half-typed comment, and emptied every inbox.
    for (const code of ['remote_unavailable', 'rate_limited', 'timeout', 'unavailable']) {
      failure = { code }
      await state.sync()
      expect(state.openPulls('repo-1')).toHaveLength(2)
      expect(state.disconnected()).toBeUndefined()
    }

    // Signed out is a fact about the account: its lists go.
    failure = { code: 'unauthenticated' }
    await state.sync()
    expect(state.disconnected()?.reason).toBe('no answer')
    expect(state.openPulls('repo-1')).toEqual([])
  })

  test('a background sync that cannot read the projects keeps the page', async () => {
    let down = true
    const base = syncingClient(() => ['First'])
    const client = {
      ...base,
      projects: async () => {
        if (down) throw new Error('no answer')
        return (base as unknown as { projects(): Promise<unknown> }).projects()
      },
      accountRepositories: async () => [],
      browse: async () => [],
    } as unknown as ScmClient
    const state = createState(client)
    await state.sync()
    expect(state.catalogError()).toBe('no answer')
    down = false
    await state.sync()
    expect(state.catalogError()).toBeUndefined()

    // Regression: one missed answer replaced the open pull request with "Projects could not be
    // loaded" until the next sync.
    down = true
    await state.sync()
    expect(state.catalogError()).toBeUndefined()
    expect(state.openPulls('repo-1')).toHaveLength(1)
    // Asked for by the viewer, it says what went wrong.
    await state.sync(true)
    expect(state.catalogError()).toBe('no answer')
  })

  test('Sync now reads past the caches, even while a background sync runs', async () => {
    // Regression: the button answered from the host's cached lists, up to two minutes old, and a
    // press during a background sync did nothing at all.
    const reads: string[] = []
    const base = syncingClient(() => ['First'])
    const client = {
      ...base,
      summaries: async (repoId: string) => {
        reads.push('list')
        return (base as { summaries(id: string): Promise<unknown> }).summaries(repoId)
      },
      repository: async (_repoId: string, refresh?: boolean) => {
        reads.push(refresh ? 'fresh repository' : 'repository')
        return { id: 'repo-1' }
      },
      accountRepositories: async () => [],
      browse: async () => [],
    } as unknown as ScmClient
    const state = createState(client)
    const background = state.sync()
    await Promise.all([background, state.sync(true)])
    // The fresh repository read drops the cached list, so the list is read after it.
    expect(reads).toEqual(['repository', 'list', 'fresh repository', 'list'])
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

describe('source control app shortcuts', () => {
  test('a repository checked out twice counts and lists each pull request once', async () => {
    const state = createState({
      ...catalogClient([]),
      repos: async () => ['repo-a', 'repo-b'].map((id) => ({ ...catalogRepo('app'), id })),
      worktrees: async () => [
        { id: 'w', repoId: 'repo-b', headRef: 'branch-gh:adea-ai/app#1', archived: false },
      ],
      sessions: async () => [
        { id: 's', projectId: 'project-b', worktreeId: 'w', lifecycle: 'ready', archived: false },
      ],
      summaries: async (repoId: string) => ({
        items: [
          {
            ...pull('gh:adea-ai/app#1', 'Mine'),
            repoId,
            author: { login: 'octocat', kind: 'user' },
          },
        ],
      }),
    } as unknown as ScmClient)
    await state.sync()
    expect(state.shortcutCounts()).toEqual({ needsYou: 1, ready: 1 })
    // The checkout whose session works on it is the one that lists it.
    expect(state.everyOpen().map(({ project }) => project.repoId)).toEqual(['repo-b'])
  })
})

describe('source control app open pull requests', () => {
  test('a repository with more than one page of them reads the next pages too', async () => {
    const reads: Record<string, number> = {}
    const pages: Record<string, unknown> = {
      first: { items: [pull('pr-1', 'One'), pull('pr-2', 'Two')], nextCursor: 'second' },
      // Two moved down a page while the first was read.
      second: { items: [pull('pr-2', 'Two'), pull('pr-3', 'Three')], nextCursor: 'third' },
    }
    const state = createState({
      ...catalogClient([]),
      summaries: async (repoId: string, _state: string, cursor = 'first') => {
        reads[repoId] = (reads[repoId] ?? 0) + 1
        if (repoId !== 'repo-a') return { items: [] }
        if (!pages[cursor]) throw new Error('rate limited')
        return pages[cursor]
      },
    } as unknown as ScmClient)
    await state.sync()
    expect(state.openPulls('repo-a').map((pr) => pr.id)).toEqual(['pr-1', 'pr-2', 'pr-3'])
    // Every sync pays for each page: a repository whose first page is all of them costs one read.
    expect(reads).toEqual({ 'repo-a': 3, 'repo-b': 1 })
    // The third page failed: what was read stays, and the count says there is more.
    expect(state.pulls().get('repo-a')).toMatchObject({ more: true })
    expect(state.pulls().get('repo-a')?.error).toBeUndefined()
    expect(state.pulls().get('repo-b')).toMatchObject({ more: false })
  })
})

const failure = (code: string) => Object.assign(new Error(code), { code })

describe('source control app while a provider does not answer', () => {
  test('a network failure keeps the account and the last pull requests; a sign-out drops them', async () => {
    let refusal: Error | undefined
    const answer = <T>(value: T) => {
      if (refusal) throw refusal
      return value
    }
    const state = createState({
      ...catalogClient([]),
      account: async () => answer(ACCOUNT),
      summaries: async (repoId: string) =>
        answer({
          items: repoId === 'repo-a' ? [pull('pr-1', 'One')] : [],
          ...(repoId === 'repo-a' ? { nextCursor: 'loop' } : {}),
        }),
    } as unknown as ScmClient)
    const shown = () => state.openPulls('repo-a').map((pr) => pr.id)
    await state.sync()
    expect(shown()).toEqual(['pr-1'])

    refusal = failure('remote_unavailable')
    await state.sync()
    expect(shown()).toEqual(['pr-1'])
    expect(state.viewer('github')).toBe('octocat')
    expect(state.disconnected()).toBeUndefined()
    // The project says why its list may be old, and still that it is a part of them.
    expect(state.pulls().get('repo-a')).toMatchObject({ error: 'remote_unavailable', more: true })

    // A check the person asks for reports the failure; the list still stays through the next sync.
    expect((await state.checkProvider('github')).status).toBe('disconnected')
    await state.sync()
    expect(shown()).toEqual(['pr-1'])

    refusal = failure('unauthenticated')
    await state.sync()
    expect(state.account('github').status).toBe('disconnected')
    expect(shown()).toEqual([])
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

type Listing = { items: ReturnType<typeof pull>[] }
const listed = (repoId: string, titles: readonly string[]): Listing => ({
  items: titles.map((title, index) => ({ ...pull(`pr-${index + 1}`, title), repoId })),
})

describe('answers that land late', () => {
  const remote = {
    provider: 'github',
    host: 'github.com',
    ownerPath: 'octo',
    displayUrl: 'github.com/octo/app',
  }
  /** Two checkouts of one repository whose list reads wait for the test. */
  function gated() {
    const reads: { repoId: string; land(titles: readonly string[]): void }[] = []
    const client = {
      summaries: (repoId: string) =>
        new Promise<Listing>((resolve) => {
          reads.push({ repoId, land: (titles) => resolve(listed(repoId, titles)) })
        }),
      repository: async () => ({}),
      repos: async () => [
        { id: 'repo-1', remote },
        { id: 'repo-2', remote },
      ],
    } as unknown as ScmClient
    const state = createState(client)
    const titles = (repoId: string) =>
      state
        .pulls()
        .get(repoId)
        ?.items.map((item) => item.title)
    return { state, reads, titles }
  }

  test('a merged pull request stays gone when an older list lands after it', async () => {
    // Regression: a background sync that started before a merge put the merged pull request back.
    const { state, reads, titles } = gated()
    const first = state.loadRepo('repo-1')
    reads[0]!.land(['First', 'Second'])
    await first
    const sync = state.loadRepo('repo-1')
    state.absorb({ ...pull('pr-1', 'First'), state: 'merged' } as never)
    expect(titles('repo-1')).toEqual(['Second'])
    reads[1]!.land(['First', 'Second'])
    await sync
    expect(titles('repo-1')).toEqual(['Second'])
    // A list asked for after the merge is the truth again.
    const later = state.loadRepo('repo-1')
    reads[2]!.land(['First, reopened', 'Second'])
    await later
    expect(titles('repo-1')).toEqual(['First, reopened', 'Second'])
  })

  test('of two reads of one repository, the one asked for last wins', async () => {
    const { state, reads, titles } = gated()
    const older = state.loadRepo('repo-1')
    const newer = state.loadRepo('repo-1')
    reads[1]!.land(['New title'])
    await newer
    reads[0]!.land(['Old title'])
    await older
    expect(titles('repo-1')).toEqual(['New title'])
  })

  test('a change reaches every checkout of the repository that lists it', async () => {
    // Regression: with two checkouts of one repository, merging from one left the other's row, the
    // counts and the shortcuts showing the pull request as open.
    const { state, reads, titles } = gated()
    const loads = [state.loadRepo('repo-1'), state.loadRepo('repo-2')]
    for (const read of reads) read.land(['First', 'Second'])
    await Promise.all(loads)
    state.absorb({ ...pull('pr-2', 'Second, renamed') } as never)
    expect(titles('repo-2')).toEqual(['First', 'Second, renamed'])
    expect(
      state
        .pulls()
        .get('repo-2')
        ?.items.map((item) => item.repoId)
    ).toEqual(['repo-2', 'repo-2'])
    state.absorb({ ...pull('pr-1', 'First'), state: 'merged' } as never)
    expect(titles('repo-1')).toEqual(['Second, renamed'])
    expect(titles('repo-2')).toEqual(['Second, renamed'])
  })
})
