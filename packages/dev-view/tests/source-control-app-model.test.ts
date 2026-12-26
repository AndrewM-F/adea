import { describe, expect, spyOn, test } from 'bun:test'
import type { GitHubCheck, GitHubPullRequestSummary } from '@adea-ai/types/dev-runtime'

import {
  anchorOf,
  groupByDirectory,
  parsePatch,
  splitRows,
  threadExcerpt,
} from '../src/source-control-app/model/diff'
import { duration, prRef, relativeTime } from '../src/source-control-app/model/format'
import {
  classifyPullRequest,
  filterOptions,
  filterPullRequests,
  groupInbox,
  searchable,
} from '../src/source-control-app/model/inbox'
import { hasCheckLog, rerunTargets, runTiming } from '../src/source-control-app/model/checks'
import { failureLines, logLines } from '../src/source-control-app/model/log'
import {
  parseInline,
  parseMarkdown,
  stripComments,
  type Block,
} from '../src/source-control-app/model/markdown'
import {
  mergeDock,
  mergeWhenReadyCopy,
  preferredMethod,
} from '../src/source-control-app/model/merge-dock'
import {
  createAppStorage,
  decodeDraft,
  decodePreferences,
  defaultPreferences,
} from '../src/source-control-app/model/persistence'
import {
  filterOpenMembership,
  isOpenMembershipRepository,
} from '../src/source-control-app/model/open-membership'
import { reviewCopy } from '../src/source-control-app/model/review'
import {
  indexSessions,
  linkPullRequest,
  sessionLifecycleLabel,
} from '../src/source-control-app/model/sessions'
import {
  buildTree,
  monogram,
  namespaceOf,
  remoteRepoId,
  repoPathOf,
  repositoryName,
  unregisteredNotice,
} from '../src/source-control-app/model/tree'
import {
  capabilitiesOf,
  githubCapabilities,
  providerOf,
  type PullRequestView,
} from '../src/source-control-app/model/types'

const NOW = '2026-10-03T12:00:00.000Z'
const HEAD = 'a'.repeat(40)
const VIEWER = 'octocat'

function summary(overrides: Partial<GitHubPullRequestSummary> = {}): GitHubPullRequestSummary {
  return {
    id: 'gh:acme/widgets#7',
    repoId: 'repo-1',
    number: 7,
    title: 'Add widget support',
    url: 'https://github.com/acme/widgets/pull/7',
    state: 'open',
    draft: false,
    author: { login: 'dana', kind: 'user' },
    headRef: 'dana/widgets',
    headSha: HEAD,
    baseRef: 'main',
    crossRepository: false,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    commitCount: 1,
    labels: [],
    assignees: [],
    requestedReviewers: [],
    reviews: [],
    mergeable: 'mergeable',
    mergeState: 'clean',
    checks: { state: 'success', passing: 3, failing: 0, running: 0, skipped: 0, total: 3 },
    mergeMethods: ['merge', 'squash'],
    autoMergeAllowed: true,
    viewerCanUpdateBranch: true,
    linkedIssues: [],
    createdAt: NOW,
    updatedAt: NOW,
    observedAt: NOW,
    ...overrides,
  }
}

function view(
  overrides: Partial<GitHubPullRequestSummary> = {},
  extra: Partial<PullRequestView> = {}
): PullRequestView {
  return { ...summary(overrides), authorIsAgent: false, ...extra }
}

const session = {
  runtimeSessionId: 's-1',
  projectId: 'p-1',
  worktreeId: 'w-1',
  title: 'Widgets',
  lifecycle: 'active',
}

describe('inbox grouping', () => {
  test('drafts come first and open their session when one exists', () => {
    expect(classifyPullRequest(view({ draft: true }), VIEWER)).toEqual({
      group: 'drafts',
      action: 'open',
    })
    expect(classifyPullRequest(view({ draft: true }, { session }), VIEWER)).toEqual({
      group: 'drafts',
      action: 'open_session',
    })
  })

  test('a requested viewer who has not reviewed the head needs to review', () => {
    const requested = view({ requestedReviewers: [{ login: 'OctoCat', kind: 'user' }] })
    expect(classifyPullRequest(requested, VIEWER)).toEqual({
      group: 'needs_review',
      action: 'review',
    })
    const reviewed = view({
      requestedReviewers: [{ login: VIEWER, kind: 'user' }],
      reviews: [{ actor: { login: VIEWER, kind: 'user' }, state: 'commented', commitSha: HEAD }],
    })
    expect(classifyPullRequest(reviewed, VIEWER).group).not.toBe('needs_review')
    const team = view({ requestedReviewers: [{ login: 'acme/octocat', kind: 'team' }] })
    expect(classifyPullRequest(team, VIEWER).group).not.toBe('needs_review')
    expect(classifyPullRequest(requested, undefined).group).not.toBe('needs_review')
  })

  test('ready to merge needs approvals, passing checks, no lag and no conflicts', () => {
    expect(classifyPullRequest(view({ reviewDecision: 'approved' }), VIEWER)).toEqual({
      group: 'ready',
      action: 'merge',
    })
    // No review required by the repository counts as met.
    expect(classifyPullRequest(view(), VIEWER).group).toBe('ready')
    expect(
      classifyPullRequest(
        view({
          checks: { state: 'none', passing: 0, failing: 0, running: 0, skipped: 0, total: 0 },
        }),
        VIEWER
      ).group
    ).toBe('ready')
  })

  test('blocked rows pick their action by first match', () => {
    const failing = {
      state: 'failure' as const,
      passing: 2,
      failing: 1,
      running: 0,
      skipped: 0,
      total: 3,
    }
    expect(
      classifyPullRequest(view({ checks: failing }, { authorIsAgent: true, session }), VIEWER)
    ).toEqual({
      group: 'blocked',
      action: 'open_session',
    })
    expect(classifyPullRequest(view({ checks: failing }), VIEWER)).toEqual({
      group: 'blocked',
      action: 'open',
    })
    expect(classifyPullRequest(view({ reviewDecision: 'changes_requested' }), VIEWER)).toEqual({
      group: 'blocked',
      action: 'open',
    })
    expect(
      classifyPullRequest(view({ mergeable: 'conflicting', mergeState: 'dirty' }), VIEWER)
    ).toEqual({
      group: 'blocked',
      action: 'open',
    })
    expect(classifyPullRequest(view({ mergeState: 'behind', behindBy: 5 }), VIEWER)).toEqual({
      group: 'blocked',
      action: 'update_branch',
    })
    expect(
      classifyPullRequest(view({ mergeState: 'behind', crossRepository: true }), VIEWER).action
    ).toBe('open')
  })

  // Regression: approved and green but for an open thread, a merge request sat under Ready to merge
  // with a Merge button that GitLab always refused.
  test('a merge request GitLab still blocks is not ready to merge', () => {
    const blocked = view({ id: 'gl:acme/widgets!7', mergeState: 'blocked' })
    expect(classifyPullRequest(blocked, VIEWER)).toEqual({ group: 'blocked', action: 'open' })
    expect(dock(blocked).merge.kind).not.toBe('merge_now')
    // GitHub lets an administrator past its rules, so there the merge is tried.
    expect(classifyPullRequest(view({ mergeState: 'blocked' }), VIEWER).group).toBe('ready')
  })

  test('anything else waits on others', () => {
    expect(
      classifyPullRequest(
        view({
          reviewDecision: 'review_required',
          checks: { state: 'pending', passing: 1, failing: 0, running: 2, skipped: 0, total: 3 },
        }),
        VIEWER
      )
    ).toEqual({ group: 'waiting', action: 'open' })
  })

  test('groups keep the display order and drop empty or closed groups', () => {
    const groups = groupInbox(
      [
        view({ number: 1, draft: true }),
        view({ number: 2, reviewDecision: 'approved' }),
        view({ number: 3, state: 'merged' }),
        view({ number: 4, requestedReviewers: [{ login: VIEWER, kind: 'user' }] }),
      ],
      VIEWER
    )
    expect(groups.map((group) => group.id)).toEqual(['ready', 'needs_review', 'drafts'])
    expect(groups.flatMap((group) => group.items.map((item) => item.pr.number))).toEqual([2, 4, 1])
  })

  test('filters by text, number, branch, author, label and agent authorship', () => {
    const prs = [
      view({ number: 7, title: 'Add widget support', labels: ['ui'] }),
      view(
        {
          number: 8,
          title: 'Fix login',
          headRef: 'agent/juno/login',
          author: { login: 'juno', kind: 'bot' },
        },
        { authorIsAgent: true }
      ),
    ]
    expect(
      filterPullRequests(prs, { text: '#8', agentsOnly: false }).map((pr) => pr.number)
    ).toEqual([8])
    // Regression: a merge request shows as `!8`, and searching for that found nothing.
    expect(
      filterPullRequests(prs, { text: '!8', agentsOnly: false }).map((pr) => pr.number)
    ).toEqual([8])
    // Regression: `#8` was too short for the search in the top bar.
    expect(['#8', '!8', '#', '8', 'x', 'xy'].map(searchable)).toEqual([
      true,
      true,
      false,
      false,
      false,
      true,
    ])
    // A merge request's own reference is `!8`.
    expect(
      filterPullRequests(prs, { text: '!8', agentsOnly: false }).map((pr) => pr.number)
    ).toEqual([8])
    expect(filterPullRequests(prs, { text: 'juno/login', agentsOnly: false })).toHaveLength(1)
    const accented = [{ ...prs[0]!, title: 'Ajouter le café' }]
    expect(filterPullRequests(accented, { text: 'CAFE', agentsOnly: false })).toHaveLength(1)
    expect(filterPullRequests(prs, { text: '', agentsOnly: true }).map((pr) => pr.number)).toEqual([
      8,
    ])
    expect(filterPullRequests(prs, { text: '', label: 'ui', agentsOnly: false })).toHaveLength(1)
    expect(filterPullRequests(prs, { text: '', author: 'dana', agentsOnly: false })).toHaveLength(1)
    expect(filterOptions(prs)).toEqual({ authors: ['dana', 'juno'], reviewers: [], labels: ['ui'] })
  })
})

const dock = (pr: PullRequestView, method = preferredMethod(pr.mergeMethods, undefined)) =>
  mergeDock(pr, VIEWER, method, githubCapabilities)

describe('merge dock', () => {
  test('all green merges now with the preferred method', () => {
    const result = dock(view({ reviewDecision: 'approved' }))
    expect(result.merge).toMatchObject({ kind: 'merge_now', label: 'Squash and merge' })
    expect(result.reviews.tone).toBe('success')
    expect(result.checks.label).toBe('3 of 3 passing')
    expect(result.branch.label).toBe('Up to date with main')
  })

  test('pending requirements offer merge when ready if the repository allows it', () => {
    const pending = view({
      reviewDecision: 'review_required',
      checks: { state: 'pending', passing: 6, failing: 0, running: 1, skipped: 0, total: 7 },
    })
    expect(dock(pending).merge).toMatchObject({
      kind: 'merge_when_ready',
      label: 'Squash and merge when ready',
    })
    expect(
      dock(view({ ...summary({ reviewDecision: 'review_required' }), autoMergeAllowed: false }))
        .merge.kind
    ).toBe('disabled')
  })

  // GitLab holds an approved, green merge request back for its open threads, for one.
  test('a merge request GitLab still blocks is not offered as ready', () => {
    const held = view({
      id: 'gl:acme/widgets!7',
      reviewDecision: 'approved',
      mergeState: 'blocked',
    })
    expect(classifyPullRequest(held, VIEWER)).toEqual({ group: 'blocked', action: 'open' })
    const control = (pr: PullRequestView) =>
      mergeDock(pr, VIEWER, 'squash', capabilitiesOf('gitlab')).merge
    expect(control(held).kind).toBe('merge_when_ready')
    expect(control({ ...held, autoMergeAllowed: false })).toMatchObject({
      kind: 'disabled',
      helper: 'GitLab is waiting on another requirement.',
    })
    // Still waiting on people or CI, it is not the author's to change.
    const waiting = { ...held, reviewDecision: 'review_required' as const }
    expect(classifyPullRequest(waiting, VIEWER).group).toBe('waiting')
    expect(control({ ...held, mergeState: 'clean' }).kind).toBe('merge_now')
  })

  test('a merge request is called one', () => {
    const own = { id: 'gl:acme/widgets!7', author: { login: VIEWER, kind: 'user' as const } }
    const helper = (overrides: Partial<GitHubPullRequestSummary>) =>
      dock(view({ ...own, ...overrides })).merge.helper
    const copy = reviewCopy(view(own), VIEWER)
    expect([
      helper({ state: 'merged' }),
      helper({ state: 'closed' }),
      helper({ draft: true }),
      copy.status,
      copy.approve,
      copy.requestChanges,
    ]).toEqual([
      'This merge request is merged.',
      'Reopen the merge request to merge it.',
      'Mark the merge request ready for review first.',
      'This is your merge request; you can comment on it.',
      'You cannot approve your own merge request.',
      'You cannot request changes on your own merge request.',
    ])
  })

  test('auto-merge already on shows as enabled', () => {
    const enabled = view({ autoMerge: { method: 'rebase', enabledBy: 'dana' } })
    expect(dock(enabled).merge).toMatchObject({
      kind: 'auto_enabled',
      label: 'Rebase and merge when ready',
    })
  })

  test('conflicts, requested changes and drafts disable merging with a reason', () => {
    expect(dock(view({ mergeable: 'conflicting' })).merge).toMatchObject({
      kind: 'disabled',
      helper: 'Resolve the conflicts with the base first.',
    })
    expect(dock(view({ reviewDecision: 'changes_requested' })).merge.helper).toBe(
      'A reviewer requested changes.'
    )
    expect(dock(view({ draft: true })).merge.helper).toContain('ready for review')
  })

  test('a GitLab request is a merge request in every reason', () => {
    const id = 'gl:acme/widgets!7'
    expect(dock(view({ id, draft: true })).merge.helper).toBe(
      'Mark the merge request ready for review first.'
    )
    expect(dock(view({ id, state: 'merged' })).merge.helper).toBe('This merge request is merged.')
    expect(dock(view({ id, state: 'closed' })).merge.helper).toBe(
      'Reopen the merge request to merge it.'
    )
  })

  test('behind branches can update and the review row knows the author', () => {
    const behind = dock(view({ mergeState: 'behind', behindBy: 5, reviewDecision: 'approved' }))
    expect(behind.branch).toMatchObject({ label: '5 commits behind main', canUpdate: true })
    expect(behind.merge.kind).toBe('merge_when_ready')
    const own = mergeDock(
      view({ author: { login: VIEWER, kind: 'user' } }),
      VIEWER,
      'squash',
      githubCapabilities
    )
    expect(own.reviews.canReview).toBe(false)
  })

  test("the review row leads with the viewer's pending request", () => {
    const requested = view({
      requestedReviewers: [
        { login: VIEWER, kind: 'user' },
        { login: 'rhea', kind: 'user' },
      ],
      reviews: [{ actor: { login: 'dana', kind: 'user' }, state: 'approved' }],
    })
    expect(dock(requested).reviews.summary).toBe(
      'Your review is requested · dana approved · Waiting on rhea.'
    )
    expect(dock(view()).reviews.summary).toBe('No reviews yet.')
    const reviewed = view({
      requestedReviewers: [{ login: VIEWER, kind: 'user' }],
      reviews: [{ actor: { login: VIEWER, kind: 'user' }, state: 'commented', commitSha: HEAD }],
    })
    expect(dock(reviewed).reviews.summary).toBe(`Waiting on ${VIEWER}.`)
  })

  // Regression: a pipeline that GitLab refuses to start, such as for an invalid configuration, has
  // failed without a job, and read "0 of 0 failing".
  test('a failed pipeline without a failed job reads as failing', () => {
    const none = { passing: 0, failing: 0, running: 0, skipped: 0, total: 0 }
    expect(dock(view({ checks: { state: 'failure', ...none } })).checks.label).toBe(
      'Checks failing'
    )
  })

  test('the checks row names the head and the buckets the chip leaves out', () => {
    expect(dock(view()).checks.summary).toBe('Passed on aaaaaaa.')
    expect(
      dock(
        view({
          checks: { state: 'failure', passing: 3, failing: 1, running: 1, skipped: 2, total: 7 },
        })
      ).checks.summary
    ).toBe('Failing on aaaaaaa · 3 passing, 1 running, 2 skipped.')
    expect(
      dock(
        view({
          checks: { state: 'none', passing: 0, failing: 0, running: 0, skipped: 0, total: 0 },
        })
      ).checks.summary
    ).toBe('No checks reported on aaaaaaa.')
  })

  test('approvals read against the required count only when the provider reports it', () => {
    const one = [{ actor: { login: 'dana', kind: 'user' as const }, state: 'approved' as const }]
    expect(
      dock(view({ reviewDecision: 'review_required', reviews: one, requiredApprovals: 2 })).reviews
        .label
    ).toBe('1 of 2 approvals')
    expect(dock(view({ reviewDecision: 'review_required', reviews: one })).reviews.label).toBe(
      '1 approval, more required'
    )
    expect(
      dock(view({ reviewDecision: 'review_required', reviews: [], requiredApprovals: 1 })).reviews
        .label
    ).toBe('0 of 1 approval')
  })

  test('the remembered method wins only while the repository allows it', () => {
    expect(preferredMethod(['merge', 'squash'], 'merge')).toBe('merge')
    expect(preferredMethod(['merge', 'squash'], 'rebase')).toBe('squash')
    expect(preferredMethod(['rebase'], undefined)).toBe('rebase')
    expect(preferredMethod([], undefined)).toBeUndefined()
  })

  test('merge-when-ready copy names the method it will use', () => {
    expect(mergeWhenReadyCopy('squash')).toBe('Squash and merge once approvals and checks are in.')
    expect(mergeWhenReadyCopy('rebase')).toBe('Rebase and merge once approvals and checks are in.')
    expect(mergeWhenReadyCopy(undefined)).toBe('Merges once approvals and checks are in.')
  })
})

const at = (provider: 'github' | 'gitlab', nameWithOwner: string) => ({
  provider,
  host: provider === 'github' ? 'github.com' : 'gitlab.com',
  nameWithOwner,
})

describe('sidebar tree', () => {
  test('groups by GitLab subgroup from the registry path, not one group per repository', () => {
    // The registry's owner path is the whole repository path.
    const tree = buildTree(
      [
        { id: 'p1', name: 'Adea', repoIds: ['r1'], archived: false },
        { id: 'p2', name: 'Control plane', repoIds: ['r2'], archived: false },
        { id: 'p3', name: 'Engine', repoIds: ['r3'], archived: false },
      ],
      [
        {
          id: 'r1',
          provider: 'gitlab',
          host: 'gitlab.com',
          ownerPath: 'Adea-ai/ade/adea',
          displayUrl: 'https://gitlab.com/Adea-ai/ade/adea',
        },
        {
          id: 'r2',
          provider: 'gitlab',
          host: 'gitlab.com',
          ownerPath: 'adea-ai/ade/control-plane',
          displayUrl: 'gitlab.com:adea-ai/ade/control-plane',
        },
        {
          id: 'r3',
          provider: 'gitlab',
          host: 'gitlab.com',
          ownerPath: 'adea-ai/3d/engine',
          displayUrl: 'https://gitlab.com/adea-ai/3d/engine.git',
        },
      ],
      new Map(),
      {}
    )
    expect(
      tree.owners.map((owner) => [owner.owner, owner.projects.map((row) => row.name)])
    ).toEqual([
      ['adea-ai/3d', ['engine']],
      ['Adea-ai/ade', ['adea', 'control-plane']],
    ])
    // Regression: each row's owner was the whole path, so a page's heading read
    // "adea-ai/3d/engine / engine".
    expect(tree.owners.flatMap((owner) => owner.projects.map((row) => row.owner))).toEqual([
      'adea-ai/3d',
      'Adea-ai/ade',
      'adea-ai/ade',
    ])
  })

  test('lists the account repositories not cloned yet after the projects, once', () => {
    const tree = buildTree(
      [{ id: 'p1', name: 'Adea', repoIds: ['r1'], archived: false }],
      [
        {
          id: 'r1',
          provider: 'github',
          host: 'github.com',
          ownerPath: 'adea-ai/adea',
          displayUrl: 'https://github.com/adea-ai/adea',
        },
      ],
      new Map(),
      { github: VIEWER },
      [
        {
          provider: 'github',
          host: 'github.com',
          nameWithOwner: 'adea-ai/adea',
        },
        {
          provider: 'github',
          host: 'github.com',
          nameWithOwner: 'adea-ai/brand',
        },
        {
          provider: 'github',
          host: 'github.com',
          nameWithOwner: `${VIEWER}/dotfiles`,
        },
        {
          provider: 'gitlab',
          host: 'gitlab.com',
          nameWithOwner: 'adea-ai/ade/ci-templates',
        },
      ]
    )
    expect(
      tree.owners.map((owner) => [
        owner.owner,
        owner.provider,
        owner.projects.map((row) => `${row.name}${row.remote ? ' (remote)' : ''}`),
      ])
    ).toEqual([
      ['adea-ai', 'github', ['adea', 'brand (remote)']],
      ['adea-ai/ade', 'gitlab', ['ci-templates (remote)']],
      [VIEWER, 'github', ['dotfiles (remote)']],
    ])
    const remote = tree.owners[0]!.projects[1]!
    expect(remote.repoId).toBe(remoteRepoId('github', 'github.com', 'adea-ai/brand'))
  })

  test('only GitHub EpicGames counts as an open-membership organization', () => {
    expect(isOpenMembershipRepository(at('github', 'EpicGames/UnrealEngine'))).toBe(true)
    expect(isOpenMembershipRepository(at('github', 'epicgames/Signup'))).toBe(true)
    expect(isOpenMembershipRepository(at('gitlab', 'EpicGames/UnrealEngine'))).toBe(false)
    expect(isOpenMembershipRepository(at('github', 'adea-ai/adea'))).toBe(false)
  })

  test('hides EpicGames repositories by default, cloned or not, and reveals them on request', () => {
    // Every Unreal Engine licensee is an EpicGames member: not a team of theirs.
    const projects = [
      { id: 'p1', name: 'Adea', repoIds: ['r1'], archived: false },
      { id: 'p2', name: 'Unreal', repoIds: ['r2'], archived: false },
    ]
    const repos = [
      {
        id: 'r1',
        provider: 'github' as const,
        host: 'github.com',
        ownerPath: 'adea-ai/adea',
        displayUrl: 'https://github.com/adea-ai/adea',
      },
      {
        id: 'r2',
        provider: 'github' as const,
        host: 'github.com',
        ownerPath: 'EpicGames/UnrealEngine',
        displayUrl: 'git@github.com:EpicGames/UnrealEngine.git',
      },
    ]
    const remotes = [
      { provider: 'github' as const, host: 'github.com', nameWithOwner: 'EpicGames/Signup' },
      {
        provider: 'github' as const,
        host: 'github.com',
        nameWithOwner: 'epicgames/PixelStreaming',
      },
      { provider: 'github' as const, host: 'github.com', nameWithOwner: 'adea-ai/brand' },
    ]
    const treeOf = (show: boolean) => {
      const input = filterOpenMembership(projects, repos, remotes, show)
      return {
        input,
        tree: buildTree(input.projects, input.repos, new Map(), { github: VIEWER }, input.remotes),
      }
    }
    const hidden = treeOf(false)
    expect(
      hidden.tree.owners.map((owner) => [owner.owner, owner.projects.map((row) => row.name)])
    ).toEqual([['adea-ai', ['adea', 'brand']]])
    // The EpicGames-only project leaves with its repository, not as "unregistered".
    expect(hidden.tree.unregistered).toBe(0)
    expect(hidden.input.hiddenOrganizations).toEqual(['EpicGames'])
    expect(hidden.input.shown).toBe(false)

    const shown = treeOf(true)
    expect(
      shown.tree.owners.map((owner) => [owner.owner, owner.projects.map((row) => row.name)])
    ).toEqual([
      ['adea-ai', ['adea', 'brand']],
      ['EpicGames', ['UnrealEngine', 'PixelStreaming', 'Signup']],
    ])
    expect(shown.input.hiddenOrganizations).toEqual([])
    expect(shown.input.shown).toBe(true)

    const none = filterOpenMembership(projects.slice(0, 1), repos.slice(0, 1), [], false)
    expect(none.hiddenOrganizations).toEqual([])
    expect(none.shown).toBe(false)
  })

  test('a checkout on disk whose origin is an EpicGames repository hides with it', () => {
    const clones = [
      {
        path: '/work/UnrealEngine',
        remotes: [
          { provider: 'github' as const, host: 'github.com', ownerPath: 'EpicGames/UnrealEngine' },
        ],
      },
      {
        // A licensee's fork keeps EpicGames as upstream; its origin is theirs, so it stays.
        path: '/work/MyEngine',
        remotes: [
          { provider: 'github' as const, host: 'github.com', ownerPath: 'someone/UnrealEngine' },
          { provider: 'github' as const, host: 'github.com', ownerPath: 'EpicGames/UnrealEngine' },
        ],
      },
    ]
    const hidden = filterOpenMembership([], [], [], false, clones)
    expect(hidden.clones.map((clone) => clone.path)).toEqual(['/work/MyEngine'])
    expect(hidden.hiddenOrganizations).toEqual(['EpicGames'])
    const shown = filterOpenMembership([], [], [], true, clones)
    expect(shown.clones.map((clone) => clone.path)).toEqual([
      '/work/UnrealEngine',
      '/work/MyEngine',
    ])
    expect(shown.shown).toBe(true)
  })

  test('reads a repository path from https and SCP-like display URLs', () => {
    expect(repoPathOf('https://gitlab.com/a/b/c.git')).toBe('a/b/c')
    expect(repoPathOf('gitlab.com:a/b/c')).toBe('a/b/c')
    expect(namespaceOf('a/b/c')).toBe('a/b')
  })

  test('groups GitHub projects by owner, viewer last, archived collapsed', () => {
    const tree = buildTree(
      [
        { id: 'p1', name: 'Adea', repoIds: ['r1'], archived: false },
        { id: 'p2', name: 'Dotfiles', repoIds: ['r2'], archived: false },
        { id: 'p3', name: 'Old', repoIds: ['r3'], archived: true },
        { id: 'p4', name: 'Local', repoIds: ['r4'], archived: false },
      ],
      [
        {
          id: 'r1',
          provider: 'github',
          host: 'github.com',
          ownerPath: 'adea-ai',
          displayUrl: 'https://github.com/adea-ai/adea',
        },
        {
          id: 'r2',
          provider: 'github',
          host: 'github.com',
          ownerPath: 'octocat',
          displayUrl: 'https://github.com/octocat/dotfiles.git',
        },
        {
          id: 'r3',
          provider: 'github',
          host: 'github.com',
          ownerPath: 'adea-ai',
          displayUrl: 'https://github.com/adea-ai/old',
        },
        {
          id: 'r4',
          provider: 'other',
          host: 'example.com',
          ownerPath: 'me',
          displayUrl: 'https://example.com/me/local',
        },
      ],
      new Map([['r1', { openCount: 10, ci: 'success' as const }]]),
      { github: VIEWER }
    )
    expect(tree.owners.map((owner) => [owner.owner, owner.isViewer])).toEqual([
      ['adea-ai', false],
      ['octocat', true],
    ])
    expect(tree.owners[0]!.projects[0]).toMatchObject({
      name: 'adea',
      openCount: 10,
      ci: 'success',
    })
    expect(tree.owners[1]!.projects[0]!.name).toBe('dotfiles')
    expect(tree.archived.map((row) => row.name)).toEqual(['old'])
    expect(tree.skipped).toBe(1)
    expect(tree.unregistered).toBe(0)
    expect(repositoryName('git@github.com:acme/widgets.git')).toBe('widgets')
    expect(monogram('adea-ai')).toBe('AA')
    expect(monogram('labs')).toBe('LA')
  })

  test('counts imported-but-unregistered projects separately from providerless ones', () => {
    // The owner report: gh is connected, projects exist in the Dev view, and
    // the source-control sidebar shows none — import mints the binding, but
    // only adoption proves a registry record that can join a provider row.
    const tree = buildTree(
      [
        { id: 'p1', name: 'Imported', repoIds: ['minted-1'], archived: false },
        { id: 'p2', name: 'Local', repoIds: ['r1'], archived: false },
      ],
      [
        {
          id: 'r1',
          provider: 'other',
          host: 'example.com',
          ownerPath: 'me',
          displayUrl: 'https://example.com/me/local',
        },
      ],
      new Map(),
      { github: VIEWER }
    )
    expect(tree.owners).toEqual([])
    expect(tree.unregistered).toBe(1)
    expect(tree.skipped).toBe(1)
  })

  test('an archived unregistered project is stated separately, never folded into the count', () => {
    // Auto-adopt skips archived projects entirely (owner requirement), so
    // their emptiness is expected and must not alarm the active count.
    const tree = buildTree(
      [
        { id: 'p1', name: 'Imported', repoIds: ['minted-1'], archived: false },
        { id: 'p2', name: 'Old import', repoIds: ['minted-2'], archived: true },
      ],
      [],
      new Map(),
      { github: VIEWER }
    )
    expect(tree.owners).toEqual([])
    expect(tree.unregistered).toBe(1)
    expect(tree.unregisteredArchived).toBe(1)
    expect(unregisteredNotice(tree.unregistered, tree.unregisteredArchived)).toBe(
      '1 project is hidden: its repository isn’t registered. Fix it in Dev › Repositories. 1 archived project too.'
    )
  })

  test('the unregistered notice names auto-adoption, the fallback, and removal', () => {
    expect(unregisteredNotice(1, 0)).toContain('Fix it in Dev › Repositories')
    expect(unregisteredNotice(3, 0)).toContain('3 projects are hidden')
    expect(unregisteredNotice(3, 0)).toContain('Fix them in Dev › Repositories')
    expect(unregisteredNotice(0, 2)).toContain('2 archived projects too')
    expect(unregisteredNotice(0, 0)).toBe('')
  })

  test('labels GitLab groups and resolves the viewer per provider', () => {
    const tree = buildTree(
      [
        { id: 'p1', name: 'Runner', repoIds: ['r1'], archived: false },
        { id: 'p2', name: 'Adea', repoIds: ['r2'], archived: false },
        { id: 'p3', name: 'Notes', repoIds: ['r3'], archived: false },
      ],
      [
        {
          id: 'r1',
          provider: 'gitlab',
          host: 'gitlab.com',
          ownerPath: 'acme/platform',
          displayUrl: 'https://gitlab.com/acme/platform/runner',
        },
        {
          id: 'r2',
          provider: 'github',
          host: 'github.com',
          ownerPath: 'adea-ai',
          displayUrl: 'https://github.com/adea-ai/adea',
        },
        {
          id: 'r3',
          provider: 'gitlab',
          host: 'gitlab.com',
          ownerPath: 'octocat',
          displayUrl: 'https://gitlab.com/octocat/notes',
        },
      ],
      new Map(),
      // The same login on GitHub is not the GitLab viewer.
      { github: 'octocat', gitlab: 'dana' }
    )
    expect(tree.owners.map((owner) => [owner.owner, owner.providerName, owner.isViewer])).toEqual([
      ['acme/platform', 'GitLab', false],
      ['adea-ai', 'GitHub', false],
      ['octocat', 'GitLab', false],
    ])
    expect(tree.owners[0]!.projects[0]).toMatchObject({ name: 'runner', provider: 'gitlab' })
    expect(tree.skipped).toBe(0)
  })
})

describe('providers', () => {
  test('pull request ids carry their provider and reference style', () => {
    expect(providerOf('gl:acme/platform/widgets!7')).toBe('gitlab')
    expect(providerOf('gh:acme/widgets#7')).toBe('github')
    expect(prRef({ id: 'gl:acme/widgets!7', number: 7 })).toBe('!7')
    expect(prRef({ id: 'gh:acme/widgets#7', number: 7 })).toBe('#7')
  })

  test('GitLab hides merge-commit updates, change requests and team reviewers', () => {
    const gitlab = capabilitiesOf('gitlab')
    expect(gitlab.updateMethods).toEqual(['rebase'])
    expect(gitlab.requestChanges).toBe(false)
    expect(gitlab.teamReviewers).toBe(false)
    expect(capabilitiesOf('github').updateMethods).toEqual(['merge', 'rebase'])
  })
})

describe('session links', () => {
  test('a worktree on the head branch links its live session and marks an agent', () => {
    const index = indexSessions(
      [
        {
          id: 'w-1',
          repoId: 'repo-1',
          headRef: 'refs/heads/agent/juno/widgets',
          path: '/work/widgets-juno',
          archived: false,
        },
        { id: 'w-2', repoId: 'repo-1', headRef: 'other', archived: true },
      ],
      [
        {
          id: 's-old',
          projectId: 'p-1',
          worktreeId: 'w-1',
          lifecycle: 'completed',
          archived: false,
        },
        {
          id: 's-1',
          projectId: 'p-1',
          worktreeId: 'w-1',
          displayName: 'Widgets',
          lifecycle: 'active',
          archived: false,
        },
      ]
    )
    const linked = linkPullRequest(summary({ headRef: 'agent/juno/widgets' }), index)
    expect(linked.session?.runtimeSessionId).toBe('s-1')
    expect(linked.session?.worktreePath).toBe('/work/widgets-juno')
    expect(linked.authorIsAgent).toBe(true)
    const fork = linkPullRequest(
      summary({ headRef: 'agent/juno/widgets', crossRepository: true }),
      index
    )
    expect(fork.session).toBeUndefined()
    const bot = linkPullRequest(summary({ author: { login: 'renovate[bot]', kind: 'bot' } }), index)
    expect(bot.authorIsAgent).toBe(true)
  })
})

describe('session lifecycle labels', () => {
  test('lifecycles read as words, never the raw enum', () => {
    expect(sessionLifecycleLabel('ready')).toBe('Idle')
    expect(sessionLifecycleLabel('active')).toBe('Active')
    expect(sessionLifecycleLabel('disconnected')).toBe('Disconnected')
    expect(sessionLifecycleLabel('awaiting_input')).toBe('Awaiting input')
  })
})

describe('diff rows', () => {
  const patch =
    '@@ -10,4 +10,4 @@ fn()\n keep\n-old one\n-old two\n+new one\n keep2\n\\ No newline at end of file'

  test('numbers both sides and anchors comments by side', () => {
    const rows = parsePatch(patch)
    expect(rows.map((row) => row.kind)).toEqual([
      'hunk',
      'context',
      'delete',
      'delete',
      'add',
      'context',
      'meta',
    ])
    expect(rows[1]).toMatchObject({ oldLine: 10, newLine: 10 })
    expect(anchorOf(rows[2]!)).toEqual({ side: 'left', line: 11 })
    expect(anchorOf(rows[4]!)).toEqual({ side: 'right', line: 11 })
    expect(anchorOf(rows[0]!)).toBeUndefined()
  })

  test('split view pairs deletions with following additions', () => {
    const split = splitRows(parsePatch(patch))
    expect(
      split.map((row) =>
        row.kind === 'pair' ? `${row.left?.kind ?? '-'}|${row.right?.kind ?? '-'}` : row.kind
      )
    ).toEqual(['hunk', 'context|context', 'delete|add', 'delete|-', 'context|context', 'meta'])
  })

  test("a thread excerpt keeps the whole hunk's line numbers", () => {
    expect(
      threadExcerpt(patch).map((row) => [row.kind, row.oldLine ?? null, row.newLine ?? null])
    ).toEqual([
      ['delete', 11, null],
      ['delete', 12, null],
      ['add', null, 11],
      ['context', 13, 12],
    ])
    expect(threadExcerpt('@@ -1 +1 @@\n+only').map((row) => row.kind)).toEqual(['hunk', 'add'])
  })

  test('changed files group by directory', () => {
    expect(
      groupByDirectory([{ path: 'src/a.ts' }, { path: 'README.md' }, { path: 'src/b.ts' }])
    ).toEqual([
      { dir: 'src', files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] },
      { dir: '', files: [{ path: 'README.md' }] },
    ])
  })
})

const approved = (login: string, commitSha = HEAD) => ({
  actor: { login, kind: 'user' as const },
  state: 'approved' as const,
  commitSha,
})

const run = (overrides: Partial<GitHubCheck> = {}): GitHubCheck => ({
  id: '1',
  name: 'unit',
  status: 'completed',
  conclusion: 'success',
  startedAt: '2026-10-03T11:20:00.000Z',
  completedAt: '2026-10-03T11:26:12.000Z',
  ...overrides,
})

describe('review popover copy', () => {
  test('verdict descriptions follow the approvals still needed', () => {
    const pr = view({
      reviewDecision: 'review_required',
      requiredApprovals: 2,
      reviews: [approved('dana')],
      requestedReviewers: [{ login: VIEWER, kind: 'user' }],
    })
    expect(reviewCopy(pr, VIEWER)).toEqual({
      status: 'Your review is requested.',
      comment: 'Send feedback without approving.',
      approve: 'This completes the 2 required approvals.',
      requestChanges: 'Blocks merging until dana pushes a fix.',
    })
    const first = view({ reviewDecision: 'review_required', requiredApprovals: 2 })
    expect(reviewCopy(first, VIEWER).approve).toBe('This counts as approval 1 of 2.')
    expect(reviewCopy(view({ reviewDecision: 'review_required' }), VIEWER).approve).toBe(
      'Approve these changes.'
    )
  })

  test("the status line knows the viewer's own review and the agent author", () => {
    const mine = view(
      { reviewDecision: 'approved', reviews: [approved(VIEWER, 'b'.repeat(40))] },
      { session }
    )
    const copy = reviewCopy(mine, VIEWER)
    expect(copy.status).toBe('You approved an earlier commit; the branch has moved since.')
    expect(copy.requestChanges).toBe('Blocks merging until the agent session pushes a fix.')
    const current = reviewCopy(view({ reviews: [approved(VIEWER)] }), VIEWER)
    expect(current.status).toBe('You approved these changes.')
    expect(current.comment).toBe('Send feedback; your approval stands.')
    const own = reviewCopy(view({ author: { login: VIEWER, kind: 'user' } }), VIEWER)
    expect(own.approve).toBe('You cannot approve your own pull request.')
  })
})

describe('check runs', () => {
  test('only a finished Actions job offers its log on GitHub; GitLab jobs always do', () => {
    const job = run({ detailsUrl: 'https://github.com/acme/widgets/actions/runs/9/job/1' })
    expect(hasCheckLog(job, 'github')).toBe(true)
    expect(hasCheckLog(run({ detailsUrl: 'https://ci.example.com/build/9' }), 'github')).toBe(false)
    expect(hasCheckLog(run(), 'github')).toBe(false)
    expect(hasCheckLog({ ...job, status: 'in_progress' }, 'github')).toBe(false)
    expect(hasCheckLog(run(), 'gitlab')).toBe(true)
  })

  test('re-running picks one job per failed workflow run and skips checks it cannot re-run', () => {
    // Regression: the first failing check was sent whatever it was, so a failing deploy preview
    // answered "not found", and with two failing workflows only one ran again.
    const failing = (id: string, detailsUrl?: string) =>
      run({ id, conclusion: 'failure', ...(detailsUrl ? { detailsUrl } : {}) })
    const runs = 'https://github.com/acme/widgets/actions/runs'
    const checks = [
      failing('preview', 'https://vercel.com/acme/widgets/1'),
      failing('11', `${runs}/1/job/11`),
      failing('12', `${runs}/1/job/12`),
      failing('21', `${runs}/2/job/21`),
      run({ id: '31', conclusion: 'success', detailsUrl: `${runs}/3/job/31` }),
    ]
    expect(rerunTargets(checks, 'github').map((check) => check.id)).toEqual(['11', '21'])
    expect(rerunTargets(checks.slice(0, 1), 'github')).toEqual([])
    // Every GitLab job belongs to the one head pipeline, which retries as a whole.
    expect(rerunTargets(checks, 'gitlab').map((check) => check.id)).toEqual(['preview'])
  })

  test('the run subtitle spans the earliest start to the latest finish', () => {
    const now = Date.parse('2026-10-03T12:00:00.000Z')
    expect(
      runTiming(
        [
          run(),
          run({ id: '2', startedAt: '2026-10-03T11:21:00.000Z' }),
          { id: '3', name: 'lint', status: 'completed', conclusion: 'skipped' },
        ],
        now
      )
    ).toBe('started 40 minutes ago · 6 min 12 s')
    expect(runTiming([run(), run({ id: '2', status: 'in_progress' })], now)).toBe(
      'started 40 minutes ago · still running'
    )
    expect(runTiming([run({ completedAt: 'invalid' }), run()], now)).toBe('started 40 minutes ago')
    expect(runTiming([run(), run({ completedAt: 'invalid' })], now)).toBe(
      'started 40 minutes ago · 6 min 12 s'
    )
    expect(runTiming([{ id: '4', name: 'queued', status: 'queued' }], now)).toBe('')
  })
})

describe('check logs', () => {
  test('overlapping failure context extends once from each new failure', () => {
    const lines = logLines('ok\n✗ α\n✗ β\nok\nmore\noutside\nerror')
    expect(failureLines([])).toEqual([])
    expect(failureLines(lines, 0)).toEqual([lines[1], lines[2], lines[6]])
    expect(failureLines(lines, 2)).toEqual([...lines.slice(1, 5), lines[6]])
    expect(failureLines(lines, -1)).toEqual([])
  })

  test('strip timestamps and keep failures with context', () => {
    const lines = logLines(
      '2026-10-03T12:00:00.1234567Z setup\n2026-10-03T12:00:01Z ✗ maps state\nExpected: a\nReceived: b\nok\nok\nok\nok\n409 pass, 3 fail\n'
    )
    expect(lines[0]).toEqual({ number: 1, text: 'setup', failure: false })
    expect(failureLines(lines, 2).map((line) => line.number)).toEqual([2, 3, 4, 9])
  })

  test('GitLab Runner timestamps go with their stream mark, and split lines join', () => {
    // Regression: every line of a GitLab log began with `00O` once runners stamped logs.
    const stamp = '2026-10-03T12:00:00.123456Z'
    const lines = logLines(
      `${stamp} 00O Running with gitlab-runner\n${stamp} 00O \n${stamp} 01E npm error\n${stamp} 01E+ code 1\n${stamp} 00O 00O stays\n`
    )
    expect(lines.map((line) => line.text)).toEqual([
      'Running with gitlab-runner',
      '',
      'npm error code 1',
      '00O stays',
    ])
  })
})

describe('persistence', () => {
  const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }

  test('decodes preferences strictly and falls back to defaults', () => {
    expect(decodePreferences('nope')).toEqual(defaultPreferences)
    expect(
      decodePreferences({
        selection: { kind: 'project', repoId: 'r', projectId: 'p' },
        details: { files: true, bogus: true },
        mergeMethod: 'yolo',
        diffLayout: 'split',
      })
    ).toEqual({
      selection: { kind: 'project', repoId: 'r', projectId: 'p' },
      details: { conversation: true, commits: false, checks: false, files: true },
      diffLayout: 'split',
      deleteBranch: true,
      hiddenRepoIds: [],
      shownRepoIds: [],
      showOpenMembership: false,
    })
  })

  test('showing EpicGames repositories is an explicit, persisted opt-in', () => {
    expect(decodePreferences({ showOpenMembership: true }).showOpenMembership).toBe(true)
    expect(decodePreferences({ showOpenMembership: 'yes' }).showOpenMembership).toBe(false)
  })

  test('repositories moved above a show-more line round-trip', () => {
    expect(
      decodePreferences({ shownRepoIds: ['remote:github:github.com/o/r', 7] }).shownRepoIds
    ).toEqual(['remote:github:github.com/o/r'])
  })

  test('hidden repositories are a strict, bounded display preference', () => {
    // Malformed entries fall back to visible rather than guessing; a
    // well-formed set round-trips; the bound caps a runaway store.
    expect(decodePreferences({ hiddenRepoIds: ['r1', 42, '', 'r2'] }).hiddenRepoIds).toEqual([
      'r1',
      'r2',
    ])
    expect(decodePreferences({ hiddenRepoIds: 'r1' }).hiddenRepoIds).toEqual([])
    expect(
      decodePreferences({ hiddenRepoIds: Array.from({ length: 600 }, (_, i) => `r${i}`) })
        .hiddenRepoIds
    ).toHaveLength(512)
  })

  test('drafts drop malformed comments and survive a reload', () => {
    expect(
      decodeDraft({
        headSha: HEAD,
        body: 'x',
        comments: [{ id: '1', path: 'a', line: 0, side: 'right', body: '' }],
      })?.comments
    ).toEqual([])
    const memory = new Map<string, string>()
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
    }
    const app = createAppStorage(storage, scope)
    const draft = {
      headSha: HEAD,
      body: 'Looks good',
      verdict: 'approve' as const,
      comments: [
        { id: 'c1', path: 'src/a.ts', line: 4, side: 'right' as const, startLine: 2, body: 'nit' },
      ],
    }
    app.saveDraft('gh:acme/widgets#7', draft)
    expect(app.loadDraft('gh:acme/widgets#7')).toEqual(draft)
    app.saveDraft('gh:acme/widgets#7', { ...draft, body: '', comments: [] })
    expect(app.loadDraft('gh:acme/widgets#7')).toBeUndefined()
    app.saveComment('gh:acme/widgets#7', 'Half a comment')
    app.saveComment('gh:acme/widgets#7', 'Half a reply', 'thread-1')
    expect(app.loadComment('gh:acme/widgets#7')).toBe('Half a comment')
    expect(app.loadComment('gh:acme/widgets#7', 'thread-1')).toBe('Half a reply')
    app.saveComment('gh:acme/widgets#7', '')
    expect(app.loadComment('gh:acme/widgets#7')).toBe('')
    app.saveViewed('gh:acme/widgets#7', HEAD, new Set(['src/a.ts']))
    expect([...app.loadViewed('gh:acme/widgets#7', HEAD)]).toEqual(['src/a.ts'])
    expect(app.loadViewed('gh:acme/widgets#7', 'b'.repeat(40)).size).toBe(0)
  })

  test('a long review comes back whole after a reload', () => {
    const memory = new Map<string, string>()
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
    }
    const comments = Array.from({ length: 101 }, (_, index) => ({
      id: `c${index}`,
      path: 'src/a.ts',
      line: index + 1,
      side: 'right' as const,
      body: 'note',
    }))
    const draft = { headSha: HEAD, body: 'x'.repeat(70_000), verdict: 'comment' as const, comments }
    createAppStorage(storage, scope).saveDraft('pr', draft)
    expect(createAppStorage(storage, scope).loadDraft('pr')).toEqual(draft)
  })

  test('a review draft that does not read whole is kept beside the one that replaces it', () => {
    const memory = new Map<string, string>()
    const app = createAppStorage(
      {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => void memory.set(key, value),
        removeItem: (key: string) => void memory.delete(key),
      },
      scope
    )
    const draft = {
      headSha: HEAD,
      body: 'Looks good',
      verdict: 'comment' as const,
      comments: [{ id: 'c1', path: 'a', line: 4, side: 'right' as const, body: 'nit' }],
    }
    app.saveDraft('pr', draft)
    const key = [...memory.keys()][0]!
    const cut = memory.get(key)!.slice(0, -5)
    const newer = JSON.stringify({
      ...draft,
      comments: [...draft.comments, { id: 'c2', path: 'a', file: true, body: 'on the file' }],
    })
    for (const raw of [cut, newer]) {
      memory.set(key, raw)
      app.loadDraft('pr')
      app.saveDraft('pr', { ...draft, body: 'new' })
      expect(memory.get(`${key}:quarantine:v1`)).toBe(raw)
    }
  })

  test('a review draft the store refuses is still there on the way back to the pull request', () => {
    const app = createAppStorage(
      {
        getItem: () => null,
        setItem: () => {
          throw new Error('quota')
        },
        removeItem: () => {},
      },
      scope
    )
    const draft = { headSha: HEAD, body: 'typed', verdict: 'comment' as const, comments: [] }
    app.saveDraft('pr', draft)
    expect(app.loadDraft('pr')).toEqual(draft)
  })

  test('a throwing store never breaks the app', () => {
    const app = createAppStorage(
      {
        getItem: () => {
          throw new Error('denied')
        },
        setItem: () => {
          throw new Error('quota')
        },
        removeItem: () => {},
      },
      scope
    )
    expect(app.loadPreferences()).toEqual(defaultPreferences)
    expect(() => app.savePreferences(defaultPreferences)).not.toThrow()
  })
})

describe('format', () => {
  test('relative times and durations', () => {
    const now = Date.parse(NOW)
    expect(relativeTime('2026-10-03T11:52:00.000Z', now)).toBe('8 minutes ago')
    expect(relativeTime('2026-10-03T11:00:00.000Z', now)).toBe('1 hour ago')
    expect(relativeTime('2026-10-02T10:00:00.000Z', now)).toBe('yesterday')
    expect(duration('2026-10-03T12:00:00Z', '2026-10-03T12:06:12Z')).toBe('6 min 12 s')
    expect(duration('2026-10-03T12:00:00Z', '2026-10-03T12:00:58Z')).toBe('58 s')
  })
})

/** Reads Markdown, and throws rather than run on when it takes far more steps than its length. */
function readInSteps(source: string): readonly Block[] {
  const limit = 100 * (source.length + 10)
  let steps = 0
  const { trim } = String.prototype
  // The reader trims a line at every step from one block to the next.
  const spy = spyOn(String.prototype, 'trim').mockImplementation(function (this: string) {
    steps += 1
    if (steps > limit) throw new Error(`no end after ${limit} steps`)
    return trim.call(this)
  })
  try {
    return parseMarkdown(source)
  } finally {
    spy.mockRestore()
  }
}

const headingOf = (text: string) => [
  { kind: 'heading', level: 1, inlines: [{ kind: 'text', text }] },
]

describe('markdown reader', () => {
  test('comments cannot reassemble or run open', () => {
    expect(stripComments('a<!-- x -->b')).toBe('ab')
    expect(stripComments('a<!<!---->--b')).toBe('a')
    expect(stripComments('<!<!--- x -->-- y -->z')).toBe('z')
    expect(stripComments('keep<!-- never closed')).toBe('keep')
    expect(stripComments('a < ! -- b')).toBe('a < ! -- b')
  })

  test('reads the GitHub description subset into a plain tree', () => {
    const blocks = parseMarkdown(
      [
        '<!-- template comment -->',
        '## What this does',
        '',
        'Moves **room ordering** into a `memo` and [links](https://example.com) _stay_ text.',
        '',
        '- [x] tests',
        '- [ ] docs',
        '',
        '1. first',
        '2. second',
        '',
        '```ts',
        'const a = 1',
        '```',
        '',
        '> quoted **text**',
        '',
        '| a | b |',
        '| --- | --- |',
        '| 1 | 2 |',
        '<script>alert(1)</script>',
      ].join('\n')
    )
    expect(blocks.map((block) => block.kind)).toEqual([
      'heading',
      'paragraph',
      'list',
      'list',
      'code',
      'quote',
      'table',
      'paragraph',
    ])
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 2 })
    expect(blocks[1]).toMatchObject({
      inlines: [
        { kind: 'text', text: 'Moves ' },
        { kind: 'strong', children: [{ kind: 'text', text: 'room ordering' }] },
        { kind: 'text', text: ' into a ' },
        { kind: 'code', text: 'memo' },
        { kind: 'text', text: ' and ' },
        { kind: 'link', href: 'https://example.com' },
        { kind: 'text', text: ' ' },
        { kind: 'em' },
        { kind: 'text', text: ' text.' },
      ],
    })
    expect(blocks[2]).toMatchObject({
      ordered: false,
      items: [{ checked: true }, { checked: false }],
    })
    expect(blocks[3]).toMatchObject({ ordered: true })
    expect(blocks[4]).toEqual({ kind: 'code', text: 'const a = 1' })
    // Raw HTML stays literal text; nothing becomes markup.
    expect(blocks[7]).toEqual({
      kind: 'paragraph',
      inlines: [{ kind: 'text', text: '<script>alert(1)</script>' }],
    })
  })

  test('a quote nested past the depth limit is still read', () => {
    // Regression: the reader never moved past such a line, so opening the conversation of a pull
    // request with a deep email-style quote froze the whole window.
    expect(JSON.stringify(parseMarkdown('> > > > > why\n> > > > because\n\nafter'))).toContain(
      'why'
    )
    expect(parseMarkdown('# one\u2028two')).toHaveLength(1)
  })

  test('a line no block takes still reads as a paragraph, so reading always ends', () => {
    let blocks = parseMarkdown('>>>>>> deep\nafter')
    for (let depth = 0; depth < 4; depth += 1) {
      expect(blocks[0]!.kind).toBe('quote')
      blocks = (blocks[0] as Extract<Block, { kind: 'quote' }>).blocks
    }
    expect(blocks).toEqual([{ kind: 'paragraph', inlines: [{ kind: 'text', text: '>> deep' }] }])
    expect(parseMarkdown('# one\u2028two')).toMatchObject([
      { kind: 'heading', inlines: [{ kind: 'text', text: 'one\u2028two' }] },
    ])
  })

  test('long runs of spaces and backticks read in no noticeable time', () => {
    const started = performance.now()
    expect(parseMarkdown(`# a${' '.repeat(20_000)}b ##`)).toHaveLength(1)
    const ticks = Array.from({ length: 300 }, (_, size) => `${'`'.repeat(size + 1)}a`).join(' ')
    expect(parseInline(ticks)).toEqual([{ kind: 'text', text: ticks }])
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(parseInline('``a ` b`` and `c`')).toEqual([
      { kind: 'code', text: 'a ` b' },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'c' },
    ])
  })

  test('snake_case words are not emphasis', () => {
    expect(parseInline('use snake_case_name here')).toEqual([
      { kind: 'text', text: 'use snake_case_name here' },
    ])
  })
  test('a span is read within a bounded length and stays text past it', () => {
    const short = 'a'.repeat(1_500)
    expect(parseInline(`**${short}**`)).toEqual([
      { kind: 'strong', children: [{ kind: 'text', text: short }] },
    ])
    for (const [open, close] of [
      ['**', '**'],
      ['~~', '~~'],
      ['`', '`'],
      ['[', '](https://example.com)'],
    ]) {
      const long = `${open}${'a'.repeat(3_000)}${close}`
      expect(parseInline(long)).toEqual([{ kind: 'text', text: long }])
    }
  })

  test('a quote past the depth the reader follows shows its text', () => {
    let blocks = readInSteps('> > > > > a\n> > > > > b\n\nend')
    expect(blocks.at(-1)).toEqual({ kind: 'paragraph', inlines: [{ kind: 'text', text: 'end' }] })
    for (let depth = 0; depth < 4; depth += 1) {
      const quote = blocks[0]!
      if (quote.kind !== 'quote') throw new Error('expected a quote')
      blocks = quote.blocks
    }
    expect(blocks).toEqual([
      { kind: 'paragraph', inlines: [{ kind: 'text', text: '> a' }] },
      { kind: 'paragraph', inlines: [{ kind: 'text', text: '> b' }] },
    ])
  })

  test('a heading may hold a line separator, a wide gap and closing marks', () => {
    expect(readInSteps('# a\u2028b')).toEqual(headingOf('a\u2028b'))
    expect(readInSteps('# a ##  ')).toEqual(headingOf('a'))
    const wide = `a${' '.repeat(20_000)}b`
    expect(readInSteps(`# ${wide}`)).toEqual(headingOf(wide))
  })

  test('the reader reaches the end of any text', () => {
    const parts = [
      '>',
      '#',
      '-',
      '*',
      '+',
      '_',
      '~~',
      '~~~',
      '`',
      '```',
      '|',
      '|--|',
      '[',
      '](',
      ')',
      '1.',
      '2)',
      '[x]',
      '!',
      '"',
      '<!--',
      '-->',
      '<!',
      'a',
      'b1',
      '\\',
      '> > > > >',
      '##',
      ' ',
      '  ',
      '    ',
      '\t',
      '\n',
      '\n\n',
      '\r',
      '\v',
      '\u00a0',
      '\u2028',
      '\u2029',
      '\ufeff',
    ]
    let seed = 1
    const next = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    for (const first of parts)
      for (const second of parts) for (const third of parts) readInSteps(first + second + third)
    for (let round = 0; round < 5_000; round += 1) {
      let source = ''
      for (let left = 4 + next(40); left > 0; left -= 1) source += parts[next(parts.length)]
      readInSteps(source)
    }
  })
})
