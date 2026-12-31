// Source control app: GitLab provider acceptance. Runs on a scripted glab
// transport (no network) behind the real signed channel. Every reply is
// re-decoded through the strict client decoders, so a mapping that drifts
// from the shared review contract fails here. Covers remote parsing, the
// merge request read models (draft prefix, approvals, pipeline rollup),
// discussions as threads and lifecycle events, head-pipeline checks, log
// sanitising, user text on stdin, head binding on reviews and merges,
// rebase-only branch updates, draft toggles through the title prefix,
// create-time reconciliation, and the typed refusals for what GitLab lacks.
import { createHmac, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test } from 'bun:test'

import {
  devCommandProofMessage,
  devOperationDecoders,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevReply,
} from '../../../packages/types/src/dev-runtime'

import { PROVIDER_CACHE_MAX } from '../shell/src/dev-runtime/bounded-map'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  displayTitle,
  parseGitLabRemote,
  pipelineState,
  registerGitlabRuntime,
  type GlabRunner,
} from '../shell/src/dev-runtime/gitlab/register'
import { git, initRepo, scope } from './worktree-fixtures'

const REPO_ID = '00000000-0000-4000-8000-00000000gl01'
const PROJECT = 'acme/platform/widgets'
const MR_ID = `gl:${PROJECT}!7`
const HEAD = 'a'.repeat(40)
const MOVED = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const NOW = '2026-10-03T12:00:00Z'
const ENCODED = `projects/${encodeURIComponent(PROJECT)}`

// ─── scripted glab ──────────────────────────────────────────────────────────

type Call = { args: readonly string[]; stdin?: string }
type Response = { stdout?: string; stderr?: string; exitCode?: number }
type Responder = (path: string, call: Call) => Response | undefined

function scriptedGlab(respond: Responder): { runner: GlabRunner; calls: Call[] } {
  const calls: Call[] = []
  const runner: GlabRunner = async (args, options) => {
    const call = { args, ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}) }
    calls.push(call)
    const response = respond(args[1] ?? '', call) ?? {
      stderr: `HTTP 404: unscripted ${args[1]}`,
      exitCode: 1,
    }
    return {
      stdout: response.stdout ?? '',
      stderr: response.stderr ?? '',
      exitCode: response.exitCode ?? 0,
    }
  }
  return { runner, calls }
}

const json = (value: unknown): Response => ({ stdout: JSON.stringify(value) })
const queryOf = (call: Call): string =>
  call.stdin ? String((JSON.parse(call.stdin) as { query?: string }).query ?? '') : ''
const bodyOf = (call: Call): Record<string, unknown> =>
  call.stdin ? (JSON.parse(call.stdin) as Record<string, unknown>) : {}
const methodOf = (call: Call): string =>
  call.args.includes('--method') ? call.args[call.args.indexOf('--method') + 1]! : 'GET'

const projectRest = {
  path: 'widgets',
  path_with_namespace: PROJECT,
  default_branch: 'main',
  web_url: `https://gitlab.com/${PROJECT}`,
  visibility: 'private',
  merge_method: 'merge',
  squash_option: 'default_off',
}

function mrNode(overrides: Record<string, unknown> = {}) {
  return {
    id: 'gid://gitlab/MergeRequest/700',
    iid: '7',
    title: 'Draft: Add widget support',
    webUrl: `https://gitlab.com/${PROJECT}/-/merge_requests/7`,
    state: 'opened',
    draft: true,
    author: { username: 'juno', name: 'Juno', bot: true },
    sourceBranch: 'agent/juno/widgets',
    targetBranch: 'main',
    diffHeadSha: HEAD,
    diffRefs: { startSha: 'c'.repeat(40) },
    sourceProjectId: 11,
    targetProjectId: 11,
    labels: { nodes: [{ title: 'area::frontend' }] },
    assignees: { nodes: [{ username: 'dana', name: 'Dana', bot: false }] },
    reviewers: {
      nodes: [
        {
          username: 'octocat',
          name: null,
          bot: false,
          mergeRequestInteraction: { reviewState: 'UNREVIEWED', approved: false },
        },
        {
          username: 'rhea',
          name: 'Rhea',
          bot: false,
          mergeRequestInteraction: { reviewState: 'REQUESTED_CHANGES', approved: false },
        },
        {
          username: 'mika',
          name: 'Mika',
          bot: false,
          mergeRequestInteraction: { reviewState: 'APPROVED', approved: true },
        },
      ],
    },
    approvedBy: { nodes: [{ username: 'mika', name: 'Mika', bot: false }] },
    approved: false,
    approvalsLeft: 1,
    approvalsRequired: 2,
    detailedMergeStatus: 'NOT_APPROVED',
    conflicts: false,
    shouldBeRebased: false,
    autoMergeEnabled: false,
    squashOnMerge: false,
    mergeUser: null,
    diffStatsSummary: { additions: 12, deletions: 3, fileCount: 2 },
    commitCount: 1,
    headPipeline: {
      status: 'RUNNING',
      jobs: {
        nodes: [
          { status: 'SUCCESS', allowFailure: false },
          { status: 'FAILED', allowFailure: true },
          { status: 'RUNNING', allowFailure: false },
          { status: 'MANUAL', allowFailure: true },
        ],
      },
    },
    userPermissions: { pushToSourceBranch: true },
    createdAt: NOW,
    updatedAt: NOW,
    mergedAt: null,
    closedAt: null,
    description: 'Body',
    ...overrides,
  }
}

function mrRest(overrides: Record<string, unknown> = {}) {
  return {
    iid: 7,
    title: 'Draft: Add widget support',
    description: 'Body',
    state: 'opened',
    draft: true,
    source_branch: 'agent/juno/widgets',
    target_branch: 'main',
    source_project_id: 11,
    target_project_id: 11,
    sha: HEAD,
    diff_refs: { base_sha: BASE, start_sha: BASE, head_sha: HEAD },
    author: { username: 'juno' },
    web_url: `https://gitlab.com/${PROJECT}/-/merge_requests/7`,
    has_conflicts: false,
    detailed_merge_status: 'not_approved',
    labels: ['area::frontend'],
    reviewers: [{ id: 41 }],
    assignees: [],
    updated_at: NOW,
    ...overrides,
  }
}

/** The reads every write path re-proves against. */
function baseResponder(
  extra: Responder = () => undefined,
  mr: Record<string, unknown> = {}
): Responder {
  return (path, call) => {
    const answer = extra(path, call)
    if (answer) return answer
    if (path === ENCODED) return json(projectRest)
    if (path === `${ENCODED}/merge_requests/7` && methodOf(call) === 'GET') return json(mrRest(mr))
    if (path === 'graphql' && queryOf(call).includes('mergeRequest(iid'))
      return json({ data: { project: { mergeRequest: mrNode() } } })
    if (path.startsWith(`${ENCODED}/repository/compare`)) return json({ commits: [{}, {}] })
    if (path === 'user')
      return json({ username: 'dana', name: 'Dana', web_url: 'https://gitlab.com/dana' })
    return undefined
  }
}

// ─── channel harness ────────────────────────────────────────────────────────

const roots: string[] = []
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

/** How the harness checkout names its GitLab remote, and what the registry recorded for it. */
type RemoteSetup = Readonly<{
  remoteName?: string | null
  registeredRemote?: string
  cacheTtlMs?: number | 'default'
  now?: () => number
  runGlab?: GlabRunner
  listRepos?: (primary: {
    repoId: string
    canonicalRoot: string
    remote?: string
  }) => readonly { repoId: string; canonicalRoot: string; remote?: string }[]
}>

function harness(respond: Responder, setup: RemoteSetup = {}) {
  const root = mkdtempSync(join(tmpdir(), 'adea-glprov-'))
  roots.push(root)
  const repoPath = realpathSync(initRepo(join(root, 'checkout')))
  const remoteName = setup.remoteName === undefined ? 'origin' : setup.remoteName
  if (remoteName !== null)
    git(repoPath, ['remote', 'add', remoteName, `git@gitlab.com:${PROJECT}.git`])
  const glab = scriptedGlab(respond)
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  const repo = {
    repoId: REPO_ID,
    canonicalRoot: repoPath,
    ...(setup.registeredRemote !== undefined ? { remote: setup.registeredRemote } : {}),
  }
  const registration = registerGitlabRuntime({
    authority,
    scope,
    resolveRepo: (repoId) => (repoId === REPO_ID ? repo : undefined),
    listRepos: () => (setup.listRepos ? setup.listRepos(repo) : [repo]),
    runGlab: setup.runGlab ?? glab.runner,
    ...(setup.cacheTtlMs === undefined
      ? { cacheTtlMs: 0 }
      : setup.cacheTtlMs === 'default'
        ? {}
        : { cacheTtlMs: setup.cacheTtlMs }),
    ...(setup.now ? { now: setup.now } : {}),
  })
  const bootstrap = authority.issueLaunchBootstrap()
  const at = Date.now()
  const handshake = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: '00000000-0000-4000-8000-000000000030',
      bootstrap,
      supportedProtocolVersions: ['1'],
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: new Date(at - 1000).toISOString(),
      expiresAt: new Date(at + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshake.ok) throw new Error('handshake refused')
  const secret = Buffer.from(handshake.clientSecret, 'base64url')
  const planTargets = new Map<string, string>()

  async function run(operation: DevOperation, body: Record<string, unknown>): Promise<DevReply> {
    const definition = devOperationDefinitions[operation]
    const idField = definition.resource?.idField
    const command: DevCommand = {
      schemaVersion: 1,
      operation,
      requestId: '00000000-0000-4000-8000-000000000031',
      nonce: Buffer.from(randomBytes(16)).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: [...definition.capabilities],
      ...(definition.resource
        ? {
            resource: {
              kind: definition.resource.kind,
              id: String(body[idField!] ?? planTargets.get(String(body.planId)) ?? ''),
              generation: 0,
            },
          }
        : {}),
      body,
    }
    const proof = createHmac('sha256', secret)
      .update(
        devCommandProofMessage({
          channelId: handshake.channelId,
          clientCredentialId: handshake.clientCredentialId,
          command,
        }),
        'utf8'
      )
      .digest('base64url')
    const reply = await authority.execute(
      {
        channelId: handshake.channelId,
        clientCredentialId: handshake.clientCredentialId,
        command,
        proof,
      },
      { trusted: true }
    )
    devOperationDecoders[operation].reply({
      schemaVersion: 1,
      operation,
      requestId: command.requestId,
      ...(reply.ok
        ? { ok: true, value: reply.value, observedAt: new Date().toISOString() }
        : { ok: false, error: reply.error }),
    })
    if (reply.ok && typeof reply.value === 'object' && reply.value && 'digest' in reply.value) {
      const plan = reply.value as { id: string; resource: { id: string } }
      planTargets.set(plan.id, plan.resource.id)
    }
    return reply
  }
  return { run, calls: glab.calls, registration }
}

function valueOf<T>(reply: DevReply): T {
  if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`)
  return reply.value as T
}

function errorCode(reply: DevReply): string | undefined {
  return reply.ok ? undefined : reply.error.code
}

/** Count real git child processes through a PATH shim; the test restores PATH in finally. */
function countGitSpawns<T>(
  root: string,
  run: () => Promise<T>
): Promise<{ result: T; spawns: () => number }> {
  const shim = join(root, 'git-shim')
  mkdirSync(shim, { recursive: true })
  const log = join(root, 'git-spawns.log')
  const realGit = Bun.which('git') ?? '/usr/bin/git'
  writeFileSync(
    join(shim, 'git'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log.replaceAll("'", "'\\''")}'\nexec '${realGit.replaceAll("'", "'\\''")}' "$@"\n`
  )
  chmodSync(join(shim, 'git'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${shim}:${previous ?? ''}`
  const spawns = () =>
    existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0
  return Promise.resolve(run())
    .then((result) => ({ result, spawns }))
    .finally(() => {
      process.env.PATH = previous
    })
}

const note = (id: number, body: string, extra: Record<string, unknown> = {}) => ({
  id: `gid://gitlab/Note/${id}`,
  body,
  system: false,
  createdAt: `2026-10-03T1${id % 10}:00:00Z`,
  author: { username: 'mika', name: 'Mika', bot: false },
  position: null,
  ...extra,
})

type Plan = { id: string; digest: string; blockers: { code: string }[] }

// ─── suites ─────────────────────────────────────────────────────────────────

describe('GitLab registration and remotes', () => {
  test('registers every dev.gitlab operation in the contract', () => {
    const { registration } = harness(() => undefined)
    const expected = Object.keys(devOperationDefinitions).filter((op) =>
      op.startsWith('dev.gitlab.')
    )
    expect(registration.commands.toSorted()).toEqual(expected.toSorted())
    expect(registration.registeredCommands).toBe(expected.length)
  })

  test('parses nested-group remotes and refuses untrusted hosts', () => {
    expect(parseGitLabRemote('git@gitlab.com:acme/platform/widgets.git', ['gitlab.com'])).toEqual({
      host: 'gitlab.com',
      fullPath: 'acme/platform/widgets',
    })
    expect(parseGitLabRemote('https://gitlab.com/acme/widgets', ['gitlab.com']).fullPath).toBe(
      'acme/widgets'
    )
    expect(() =>
      parseGitLabRemote('https://git.example.com/acme/widgets.git', ['gitlab.com'])
    ).toThrow(/not trusted/)
    expect(() => parseGitLabRemote('https://gitlab.com/acme/../x.git', ['gitlab.com'])).toThrow()
    expect(() => parseGitLabRemote('https://gitlab.com/solo', ['gitlab.com'])).toThrow()
  })

  test('strips draft prefixes and maps pipeline states', () => {
    expect(displayTitle('Draft: Ship it')).toBe('Ship it')
    expect(displayTitle('[Draft] Ship it')).toBe('Ship it')
    expect(displayTitle('Drafting rules')).toBe('Drafting rules')
    // Regression: GitLab only knows [Draft], (Draft) and Draft:, so this is a title about a draft;
    // and it reads repeated prefixes as one, so leaving one keeps the merge request a draft.
    expect(displayTitle('Draft release notes')).toBe('Draft release notes')
    expect(displayTitle('Draft - new layout')).toBe('Draft - new layout')
    expect(displayTitle('Draft: [Draft] Ship it')).toBe('Ship it')
    expect(pipelineState('SUCCESS')).toBe('success')
    expect(pipelineState('CANCELED')).toBe('failure')
    expect(pipelineState('MANUAL')).toBe('pending')
    expect(pipelineState(null)).toBe('none')
  })

  test('a missing glab binary is a typed capability refusal', async () => {
    const { run } = harness(() => ({
      stderr: 'the glab CLI is not installed on this machine',
      exitCode: 127,
    }))
    // The scripted runner cannot set spawnCode, so the stderr classifies.
    expect(errorCode(await run('dev.gitlab.account', {}))).toBeDefined()
  })

  test.each([101, 201])(
    'lists ordered, distinct account projects with %i available',
    async (available) => {
      const project = (index: number, overrides: Record<string, unknown> = {}) => ({
        path_with_namespace: `acme/platform/widgets-${index}`,
        web_url: `https://gitlab.com/acme/platform/widgets-${index}`,
        visibility: 'internal',
        last_activity_at: '2026-10-03T12:00:00.000Z',
        ...overrides,
      })
      const projects = Array.from({ length: available }, (_, index) =>
        project(
          index + 1,
          index === 0
            ? { forked_from_project: { id: 3 } }
            : index === 100
              ? { visibility: 'public' }
              : {}
        )
      )
      const { run, calls } = harness((path) => {
        if (!path.startsWith('projects?membership=true')) return undefined
        const params = new URLSearchParams(path.slice(path.indexOf('?') + 1))
        const page = Number(params.get('page'))
        const perPage = Number(params.get('per_page'))
        const offset = (page - 1) * perPage
        return json(projects.slice(offset, offset + perPage))
      })
      const items = valueOf<Record<string, unknown>[]>(
        await run('dev.gitlab.repositories', { limit: 150 })
      )
      const expectedCount = Math.min(available, 150)
      expect(items).toHaveLength(expectedCount)
      const names = items.map((item) => item.nameWithOwner)
      expect(names).toEqual(
        Array.from({ length: expectedCount }, (_, index) => `acme/platform/widgets-${index + 1}`)
      )
      expect(new Set(names).size).toBe(expectedCount)
      expect(items[0]).toMatchObject({
        nameWithOwner: 'acme/platform/widgets-1',
        visibility: 'internal',
        isFork: true,
      })
      expect(items[100]).toMatchObject({
        nameWithOwner: 'acme/platform/widgets-101',
        visibility: 'public',
        isFork: false,
      })
      const listCalls = calls.filter((call) => call.args[1]?.startsWith('projects?'))
      expect(listCalls.map((call) => call.args[1]?.replace(/^.*per_page=/, ''))).toEqual([
        '100&page=1',
        '100&page=2',
      ])
    }
  )

  test('every way git writes a GitLab remote names the same project', () => {
    for (const remote of [
      // GitLab's documented address for networks that block port 22.
      'ssh://git@altssh.gitlab.com:443/acme/widgets.git',
      'ssh://git@gitlab.com:22/acme/widgets.git',
      'gitlab.com:acme/widgets.git',
      'git@gitlab.com:acme/widgets.git/',
      'git@gitlab.com:/acme/widgets.git',
      'https://gitlab.com/acme/widgets.git/',
    ])
      expect(parseGitLabRemote(remote, ['gitlab.com']), remote).toEqual({
        host: 'gitlab.com',
        fullPath: 'acme/widgets',
      })
    expect(() => parseGitLabRemote('https://altssh.gitlab.com/a/b', ['gitlab.com'])).toThrow()
    expect(() => parseGitLabRemote('file:///srv/widgets.git', ['gitlab.com'])).toThrow()
  })
})

describe('merge request read models', () => {
  test('summaries map merge requests to the shared DTO', async () => {
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path === 'graphql' && queryOf(call).includes('mergeRequests('))
          return json({
            data: {
              project: {
                mergeRequests: {
                  pageInfo: { hasNextPage: true, endCursor: 'eyJpZCI6IjcifQ' },
                  nodes: [mrNode(), { ...mrNode({ iid: '8' }), diffHeadSha: null }],
                },
              },
            },
          })
        return undefined
      })
    )
    const page = valueOf<{ items: Record<string, unknown>[]; nextCursor?: string }>(
      await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open', limit: 25 })
    )
    // A merge request with no diff yet is skipped, not a decode failure.
    expect(page.items).toHaveLength(1)
    expect(page.nextCursor).toBeDefined()
    const summary = page.items[0]!
    expect(summary.id).toBe(MR_ID)
    expect(summary.title).toBe('Add widget support')
    expect(summary.draft).toBe(true)
    expect(summary.mergeState).toBe('blocked')
    expect(summary.reviewDecision).toBe('changes_requested')
    expect(summary.requiredApprovals).toBe(2)
    expect(summary.baseSha).toBe('c'.repeat(40))
    expect(summary.requestedReviewers).toEqual([{ login: 'octocat', kind: 'user' }])
    expect(summary.reviews).toEqual([
      { actor: { login: 'mika', kind: 'user', name: 'Mika' }, state: 'approved' },
      { actor: { login: 'rhea', kind: 'user', name: 'Rhea' }, state: 'changes_requested' },
    ])
    // allow_failure jobs count as passing; manual jobs as skipped.
    expect(summary.checks).toEqual({
      state: 'pending',
      passing: 2,
      failing: 0,
      running: 1,
      skipped: 1,
      total: 4,
    })
    expect(summary.mergeMethods).toEqual(['merge', 'squash'])
    const listing = calls.find((call) => queryOf(call).includes('mergeRequests('))!
    expect((bodyOf(listing).variables as Record<string, unknown>).state).toBe('opened')
  })

  test('a checkout whose GitLab remote is not named origin still lists its merge requests', async () => {
    const listing = baseResponder((path, call) =>
      path === 'graphql' && queryOf(call).includes('mergeRequests(')
        ? json({ data: { project: { mergeRequests: { pageInfo: {}, nodes: [mrNode()] } } } })
        : undefined
    )
    const request = { repoId: REPO_ID, state: 'open', limit: 25 }
    // A remote named `gitlab` (no origin at all).
    const named = harness(listing, { remoteName: 'gitlab' })
    expect(
      valueOf<{ items: unknown[] }>(await named.run('dev.gitlab.pullRequestSummaries', request))
        .items
    ).toHaveLength(1)
    // No remote in the checkout's config: the remote the repository was registered with.
    const registered = harness(listing, {
      remoteName: null,
      registeredRemote: `https://gitlab.com/${PROJECT}.git`,
    })
    expect(
      valueOf<{ items: unknown[] }>(
        await registered.run('dev.gitlab.pullRequestSummaries', request)
      ).items
    ).toHaveLength(1)
    // Nothing names a GitLab project: a typed refusal that says how to fix it.
    const none = harness(listing, { remoteName: null })
    const refused = await none.run('dev.gitlab.pullRequestSummaries', request)
    expect(errorCode(refused)).toBe('invalid_state')
    expect(refused.ok ? '' : refused.error.message).toContain('git remote add origin')
  })

  test('the summary reads behind-by from a compare against the target', async () => {
    const { run } = harness(baseResponder())
    const summary = valueOf<{ behindBy?: number; body?: string; repoId: string }>(
      await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID })
    )
    expect(summary.behindBy).toBe(2)
    expect(summary.body).toBe('Body')
    expect(summary.repoId).toBe(REPO_ID)
  })

  test('binds a merge request in a large repository registry without spawning git for every checkout', async () => {
    const shimRoot = mkdtempSync(join(tmpdir(), 'adea-gitshim-'))
    roots.push(shimRoot)
    const wrong = initRepo(join(shimRoot, 'wrong'))
    const target = initRepo(join(shimRoot, 'target'))
    git(wrong, ['remote', 'add', 'origin', 'git@gitlab.com:acme/other.git'])
    git(target, ['remote', 'add', 'origin', `git@gitlab.com:${PROJECT}.git`])
    const repos = Array.from({ length: 80 }, (_, index) => ({
      repoId: index === 79 ? REPO_ID : `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      canonicalRoot: index === 79 ? target : wrong,
      ...(index === 79 ? { remote: `https://gitlab.com/${PROJECT}.git` } : {}),
    }))
    const { run } = harness(baseResponder(), { listRepos: () => repos })
    const { result, spawns } = await countGitSpawns(shimRoot, async () => {
      const first = valueOf<{ repoId: string }>(
        await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID })
      )
      const warm = valueOf<{ repoId: string }>(
        await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID })
      )
      return { first, warm }
    })
    expect(result.first.repoId).toBe(REPO_ID)
    expect(result.warm.repoId).toBe(REPO_ID)
    // Each read verifies the registered candidate's origin once, never the other 79 checkouts.
    expect(spawns()).toBe(2)
  })

  test('a changed registered origin still falls back to the full registry scan', async () => {
    const shimRoot = mkdtempSync(join(tmpdir(), 'adea-gitshim-'))
    roots.push(shimRoot)
    const changed = initRepo(join(shimRoot, 'changed'))
    const actual = initRepo(join(shimRoot, 'actual'))
    git(changed, ['remote', 'add', 'origin', 'git@gitlab.com:acme/other.git'])
    git(actual, ['remote', 'add', 'origin', `git@gitlab.com:${PROJECT}.git`])
    const repos = [
      {
        repoId: '00000000-0000-4000-8000-0000000000aa',
        canonicalRoot: changed,
        remote: `https://gitlab.com/${PROJECT}.git`,
      },
      { repoId: '00000000-0000-4000-8000-0000000000bb', canonicalRoot: actual },
    ]
    const { run } = harness(baseResponder(), { listRepos: () => repos })
    const summary = valueOf<{ repoId: string }>(
      await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID })
    )
    expect(summary.repoId).toBe('00000000-0000-4000-8000-0000000000bb')
  })

  test('discussions become threads, comments, approvals and lifecycle events', async () => {
    const { run } = harness(
      baseResponder((path, call) => {
        if (path !== 'graphql') return undefined
        if (queryOf(call).includes('discussions('))
          return json({
            data: {
              project: {
                mergeRequest: {
                  discussions: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'gid://gitlab/Discussion/abcdef0123456789',
                        resolved: false,
                        resolvable: true,
                        notes: {
                          nodes: [
                            note(1, 'Does this throw?', {
                              position: {
                                newPath: 'src/a.ts',
                                oldPath: 'src/a.ts',
                                newLine: 4,
                                oldLine: null,
                              },
                            }),
                          ],
                        },
                      },
                      {
                        id: 'gid://gitlab/Discussion/1',
                        resolved: false,
                        resolvable: false,
                        notes: { nodes: [note(2, 'Looks good')] },
                      },
                      {
                        id: 'gid://gitlab/Discussion/2',
                        resolved: false,
                        resolvable: false,
                        notes: {
                          nodes: [note(3, 'approved this merge request', { system: true })],
                        },
                      },
                      {
                        id: 'gid://gitlab/Discussion/3',
                        resolved: false,
                        resolvable: false,
                        notes: {
                          nodes: [
                            note(4, 'marked this merge request as **ready**', { system: true }),
                          ],
                        },
                      },
                      {
                        id: 'gid://gitlab/Discussion/4',
                        resolved: false,
                        resolvable: false,
                        notes: { nodes: [note(5, 'added 1 commit', { system: true })] },
                      },
                    ],
                  },
                },
              },
            },
          })
        if (queryOf(call).includes('commits('))
          return json({
            data: {
              project: {
                mergeRequest: {
                  diffHeadSha: HEAD,
                  headPipeline: { status: 'SUCCESS' },
                  commits: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        sha: HEAD,
                        title: 'Add widgets',
                        authoredDate: '2026-10-03T09:00:00Z',
                        author: { username: 'juno' },
                        authorName: 'Juno',
                      },
                    ],
                  },
                },
              },
            },
          })
        return undefined
      })
    )
    const page = valueOf<{ items: { kind: string; [key: string]: unknown }[] }>(
      await run('dev.gitlab.timeline', { pullRequestId: MR_ID, limit: 100 })
    )
    expect(page.items.map((item) => item.kind)).toEqual([
      'commit',
      'thread',
      'comment',
      'review',
      'event',
    ])
    const thread = page.items.find((item) => item.kind === 'thread')!
    expect(thread).toMatchObject({
      id: 'abcdef0123456789',
      path: 'src/a.ts',
      line: 4,
      side: 'right',
      resolved: false,
    })
    expect(page.items.find((item) => item.kind === 'event')).toMatchObject({
      event: 'ready_for_review',
    })
    expect(page.items.find((item) => item.kind === 'commit')).toMatchObject({
      sha: HEAD,
      checks: 'success',
    })
  })

  test('checks read the head pipeline jobs, stage-qualified', async () => {
    const job = (id: number, status: string, extra: Record<string, unknown> = {}) => ({
      id: `gid://gitlab/Ci::Build/${id}`,
      name: `job-${id}`,
      status,
      allowFailure: false,
      startedAt: NOW,
      finishedAt: status === 'RUNNING' ? null : NOW,
      webPath: `/x/-/jobs/${id}`,
      failureMessage: null,
      stage: { name: 'test' },
      ...extra,
    })
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path === 'graphql' && queryOf(call).includes('headPipeline { jobs'))
          return json({
            data: {
              project: {
                mergeRequest: {
                  diffHeadSha: HEAD,
                  headPipeline: {
                    jobs: {
                      nodes: [
                        job(1, 'SUCCESS'),
                        job(2, 'FAILED', { failureMessage: 'script failure' }),
                        job(3, 'FAILED', { allowFailure: true }),
                        job(4, 'RUNNING'),
                        job(5, 'CANCELED'),
                        job(6, 'CANCELED', { allowFailure: true }),
                      ],
                    },
                  },
                },
              },
            },
          })
        return undefined
      })
    )
    const page = valueOf<{ items: Record<string, unknown>[] }>(
      await run('dev.gitlab.checks', { pullRequestId: MR_ID, sha: HEAD, limit: 100 })
    )
    expect(page.items.map((item) => [item.id, item.name, item.status, item.conclusion])).toEqual([
      ['1', 'test / job-1', 'completed', 'success'],
      ['2', 'test / job-2', 'completed', 'failure'],
      ['3', 'test / job-3', 'completed', 'neutral'],
      ['4', 'test / job-4', 'in_progress', undefined],
      ['5', 'test / job-5', 'completed', 'cancelled'],
      // Regression: a canceled job that may fail read as a failure in a pipeline GitLab passed.
      ['6', 'test / job-6', 'completed', 'neutral'],
    ])
    expect(page.items[1]!.title).toBe('script failure')
    // The head SHA never falls through to another pipeline for the commit.
    expect(calls.some((call) => queryOf(call).includes('pipelines(sha'))).toBe(false)
  })

  test('checks and rollups leave out superseded attempts and follow every page of jobs', async () => {
    // Regression: GitLab lists every attempt unless asked not to, so a job that failed and then
    // passed on a retry still counted as failing and blocked the merge.
    const job = (id: number) => ({
      id: `gid://gitlab/Ci::Build/${id}`,
      name: `job-${id}`,
      status: id === 101 ? 'FAILED' : 'SUCCESS',
      allowFailure: false,
      stage: { name: 'test' },
    })
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path !== 'graphql' || !queryOf(call).includes('mergeRequest(iid: $iid) { diffHeadSha'))
          return undefined
        const after = (bodyOf(call).variables as { after?: string | null }).after
        return json({
          data: {
            project: {
              mergeRequest: {
                diffHeadSha: HEAD,
                headPipeline: {
                  jobs: after
                    ? { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [job(101)] }
                    : {
                        pageInfo: { hasNextPage: true, endCursor: 'page2' },
                        nodes: Array.from({ length: 100 }, (_, index) => job(index + 1)),
                      },
                },
              },
            },
          },
        })
      })
    )
    const names: unknown[] = []
    let cursor: string | undefined
    do {
      const page = valueOf<{ items: { id: string }[]; nextCursor?: string }>(
        await run('dev.gitlab.checks', {
          pullRequestId: MR_ID,
          sha: HEAD,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })
      )
      names.push(...page.items.map((item) => item.id))
      cursor = page.nextCursor
    } while (cursor && names.length < 300)
    expect(names).toEqual(Array.from({ length: 101 }, (_, index) => String(index + 1)))
    valueOf(await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID }))
    const jobQueries = calls.map(queryOf).filter((query) => query.includes('jobs('))
    expect(jobQueries.length).toBeGreaterThan(1)
    for (const query of jobQueries) expect(query).toContain('jobs(retried: false')
  })

  test('only a status GitLab is still working out reads as unknown', async () => {
    // Regression: a merge request waiting for an approval, or refused for a locked path or a missing
    // Jira key, said "Checking mergeability" for good, and a merge was sent to be refused.
    const read = async (detailedMergeStatus: string) => {
      const { run } = harness((path, call) =>
        path === 'graphql' && queryOf(call).includes('mergeRequest(iid')
          ? json({
              data: {
                project: { mergeRequest: mrNode({ detailedMergeStatus, draft: false }) },
              },
            })
          : baseResponder()(path, call)
      )
      const summary = valueOf<{ mergeable: string; mergeState: string }>(
        await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID })
      )
      return [summary.mergeable, summary.mergeState]
    }
    for (const waiting of ['UNCHECKED', 'CHECKING', 'PREPARING', 'APPROVALS_SYNCING'])
      expect(await read(waiting)).toEqual(['unknown', 'unknown'])
    for (const refused of [
      'NOT_APPROVED',
      'CI_STILL_RUNNING',
      'COMMITS_STATUS',
      'EXTERNAL_STATUS_CHECKS',
      'JIRA_ASSOCIATION',
      'LOCKED_PATHS',
      'SECURITY_POLICIES_VIOLATIONS',
      'A_STATUS_ADDED_LATER',
    ])
      expect(await read(refused)).toEqual(['mergeable', 'blocked'])
    expect(await read('MERGEABLE')).toEqual(['mergeable', 'clean'])
  })

  test('a long conversation pages to its newest comment', async () => {
    // Regression: the first hundred items by age were kept and the rest dropped without a cursor,
    // so on a busy merge request the latest comments, the viewer's own included, never showed.
    const { run } = harness(
      baseResponder((path, call) => {
        if (path !== 'graphql') return undefined
        if (queryOf(call).includes('discussions('))
          return json({
            data: {
              project: {
                mergeRequest: {
                  discussions: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: Array.from({ length: 130 }, (_, index) => ({
                      id: `gid://gitlab/Discussion/${index + 1}`,
                      resolved: false,
                      resolvable: false,
                      notes: {
                        nodes: [
                          note(index + 1, `comment ${index + 1}`, {
                            createdAt: new Date(Date.parse(NOW) + index * 60_000).toISOString(),
                          }),
                        ],
                      },
                    })),
                  },
                },
              },
            },
          })
        if (queryOf(call).includes('commits('))
          return json({ data: { project: { mergeRequest: { commits: { nodes: [] } } } } })
        return undefined
      })
    )
    const bodies: string[] = []
    let cursor: string | undefined
    do {
      const page = valueOf<{ items: { body: string }[]; nextCursor?: string }>(
        await run('dev.gitlab.timeline', {
          pullRequestId: MR_ID,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })
      )
      expect(page.items.length).toBeLessThanOrEqual(100)
      bodies.push(...page.items.map((item) => item.body))
      cursor = page.nextCursor
    } while (cursor && bodies.length < 300)
    expect(bodies).toEqual(Array.from({ length: 130 }, (_, index) => `comment ${index + 1}`))
  })

  test('a thread GitLab left on an older version is outdated', async () => {
    // Regression: every thread said it was current, so after a push that rewrote its lines a
    // comment was drawn on whatever now has that line number.
    const position = (headSha: string) => ({
      newPath: 'src/a.ts',
      oldPath: 'src/a.ts',
      newLine: 4,
      oldLine: null,
      diffRefs: { headSha },
    })
    const thread = (id: number, headSha: string) => ({
      id: `gid://gitlab/Discussion/abcdef012345678${id}`,
      resolved: false,
      resolvable: true,
      notes: {
        // The second holds more notes than a page: it is read whole.
        pageInfo: { hasNextPage: id === 2 },
        nodes: [note(id, 'Why?', { position: position(headSha) })],
      },
    })
    const { run } = harness(
      baseResponder((path, call) => {
        if (path === 'graphql' && queryOf(call).includes('discussions('))
          return json({
            data: {
              project: {
                mergeRequest: {
                  diffHeadSha: HEAD,
                  discussions: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [thread(1, HEAD), thread(2, MOVED)],
                  },
                },
              },
            },
          })
        if (path === 'graphql' && queryOf(call).includes('commits('))
          return json({ data: { project: { mergeRequest: { commits: { nodes: [] } } } } })
        if (path.includes('/discussions/abcdef0123456782'))
          return json({
            id: 'abcdef0123456782',
            notes: [
              {
                id: 2,
                body: 'Why?',
                system: false,
                created_at: NOW,
                resolvable: true,
                resolved: false,
                author: { username: 'mika' },
                position: {
                  new_path: 'src/a.ts',
                  old_path: 'src/a.ts',
                  new_line: 4,
                  old_line: null,
                  head_sha: MOVED,
                },
              },
              {
                id: 9,
                body: 'Because.',
                system: false,
                created_at: NOW,
                resolvable: true,
                resolved: false,
                author: { username: 'mika' },
              },
            ],
          })
        return undefined
      })
    )
    const page = valueOf<{ items: { outdated: boolean; comments: { body: string }[] }[] }>(
      await run('dev.gitlab.timeline', { pullRequestId: MR_ID })
    )
    expect(page.items.map((item) => item.outdated)).toEqual([false, true])
    expect(page.items[1]!.comments.map((comment) => comment.body)).toEqual(['Why?', 'Because.'])
    // The same thread, read back after a write on it.
    expect(
      valueOf<{ outdated: boolean }>(
        await run('dev.gitlab.threadResolve', {
          pullRequestId: MR_ID,
          threadId: 'abcdef0123456782',
          resolved: false,
        })
      ).outdated
    ).toBe(true)
  })

  test('job logs drop section markers and terminal escapes', async () => {
    const { run } = harness(
      baseResponder((path) =>
        path === `${ENCODED}/jobs/42/trace`
          ? {
              stdout:
                'section_start:1700000000:build_script\r\u001b[0K\u001b[32;1m$ make\u001b[0;m\nok\nsection_end:1700000001:build_script\r\u001b[0K',
            }
          : undefined
      )
    )
    const log = valueOf<{ text: string; truncated: boolean }>(
      await run('dev.gitlab.checkLog', { pullRequestId: MR_ID, checkId: '42' })
    )
    expect(log.text).not.toContain('\u001b')
    expect(log.text).not.toContain('section_')
    expect(log.text).toContain('$ make')
    expect(
      errorCode(await run('dev.gitlab.checkLog', { pullRequestId: MR_ID, checkId: '4;2' }))
    ).toBe('identity_mismatch')
  })

  test('diffs map to changed files with counted lines', async () => {
    const { run } = harness(
      baseResponder((path) =>
        path.startsWith(`${ENCODED}/merge_requests/7/diffs`)
          ? json([
              {
                old_path: 'a.ts',
                new_path: 'a.ts',
                diff: '@@ -1,2 +1,2 @@\n-a\n+b\n+c\n',
                new_file: false,
                deleted_file: false,
                renamed_file: false,
              },
              {
                old_path: 'old.ts',
                new_path: 'new.ts',
                diff: '',
                new_file: false,
                deleted_file: false,
                renamed_file: true,
              },
            ])
          : undefined
      )
    )
    const page = valueOf<{ items: Record<string, unknown>[] }>(
      await run('dev.gitlab.files', { pullRequestId: MR_ID, limit: 100 })
    )
    expect(page.items[0]).toMatchObject({
      path: 'a.ts',
      status: 'modified',
      additions: 2,
      deletions: 1,
    })
    expect(page.items[1]).toMatchObject({
      path: 'new.ts',
      previousPath: 'old.ts',
      status: 'renamed',
    })
  })
})

describe('merge request writes', () => {
  test('comments ride stdin, never argv', async () => {
    const secret = 'a comment with --hostname evil.example and $(rm -rf)'
    const { run, calls } = harness(
      baseResponder((path, call) =>
        path === `${ENCODED}/merge_requests/7/notes` && methodOf(call) === 'POST'
          ? json({
              id: 99,
              body: secret,
              created_at: NOW,
              author: { username: 'dana', bot: false },
            })
          : undefined
      )
    )
    const item = valueOf<{ kind: string; body: string }>(
      await run('dev.gitlab.comment', { pullRequestId: MR_ID, body: secret })
    )
    expect(item).toMatchObject({ kind: 'comment', body: secret })
    const post = calls.find((call) => call.args[1] === `${ENCODED}/merge_requests/7/notes`)!
    expect(post.args.join(' ')).not.toContain('evil.example')
    expect(bodyOf(post).body).toBe(secret)
  })

  test('reviews refuse request-changes and bind approval to the head', async () => {
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path.endsWith('/approve') || path.endsWith('/discussions') || path.endsWith('/notes'))
          return methodOf(call) === 'POST' ? json({}) : undefined
        return undefined
      })
    )
    expect(
      errorCode(
        await run('dev.gitlab.submitReview', {
          pullRequestId: MR_ID,
          verdict: 'request_changes',
          body: 'No',
          expectedHeadSha: HEAD,
          comments: [],
        })
      )
    ).toBe('unsupported_capability')
    expect(
      errorCode(
        await run('dev.gitlab.submitReview', {
          pullRequestId: MR_ID,
          verdict: 'approve',
          body: '',
          expectedHeadSha: MOVED,
          comments: [],
        })
      )
    ).toBe('stale_version')
    const review = valueOf<{ state: string; author: { login: string } }>(
      await run('dev.gitlab.submitReview', {
        pullRequestId: MR_ID,
        verdict: 'approve',
        body: 'Ship it',
        expectedHeadSha: HEAD,
        comments: [{ path: 'src/a.ts', line: 4, side: 'right', body: 'nit' }],
      })
    )
    expect(review).toMatchObject({ state: 'approved', author: { login: 'dana' } })
    const approve = calls.find((call) => call.args[1]?.endsWith('/approve'))!
    expect(bodyOf(approve)).toEqual({ sha: HEAD })
    const inline = calls.find((call) => call.args[1]?.endsWith('/discussions'))!
    expect(bodyOf(inline).position).toMatchObject({
      head_sha: HEAD,
      base_sha: BASE,
      new_line: 4,
      new_path: 'src/a.ts',
    })
  })

  test('review comments name both lines of an unchanged row and both paths of a rename', async () => {
    // Regression: GitLab refuses a comment on an unchanged line unless it gets the old and the new
    // line, so commenting on any context row of a merge request failed the review.
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path.startsWith(`${ENCODED}/merge_requests/7/diffs?`))
          return json([
            { new_path: 'src/z.ts', old_path: 'src/z.ts', diff: '@@ -1 +1 @@\n-a\n+b\n' },
            {
              new_path: 'src/new.ts',
              old_path: 'src/old.ts',
              renamed_file: true,
              diff: '@@ -10,3 +12,3 @@\n keep\n-gone\n+came\n tail\n',
            },
          ])
        return methodOf(call) === 'POST' ? json({}) : undefined
      })
    )
    const comment = (line: number, side: string) => ({
      path: 'src/new.ts',
      line,
      side,
      body: `${side} ${line}`,
    })
    valueOf(
      await run('dev.gitlab.submitReview', {
        pullRequestId: MR_ID,
        verdict: 'comment',
        body: '',
        expectedHeadSha: HEAD,
        comments: [
          comment(14, 'right'),
          comment(13, 'right'),
          comment(11, 'left'),
          { path: 'src/gone.ts', line: 3, side: 'right', body: 'not in the diff' },
        ],
      })
    )
    const positions = calls
      .filter((call) => call.args[1]?.endsWith('/discussions'))
      .map((call) => bodyOf(call).position as Record<string, unknown>)
      .map(({ old_path, new_path, old_line, new_line }) => [old_path, new_path, old_line, new_line])
    expect(positions).toEqual([
      ['src/old.ts', 'src/new.ts', 12, 14],
      ['src/old.ts', 'src/new.ts', undefined, 13],
      ['src/old.ts', 'src/new.ts', 11, undefined],
      ['src/gone.ts', 'src/gone.ts', undefined, 3],
    ])
  })

  test('retrying a review that stopped halfway posts only what is missing', async () => {
    // Regression: comments, summary and approval are separate GitLab calls, and a failure keeps the
    // draft, so every retry posted the comments that had already landed again.
    let approvals: Response = { exitCode: 1, stderr: 'glab: 502 Bad Gateway (HTTP 502)' }
    let second: Response = { exitCode: 1, stderr: 'glab: 502 Bad Gateway (HTTP 502)' }
    const landed: string[] = []
    const { run } = harness(
      baseResponder((path, call) => {
        if (methodOf(call) !== 'POST' || path === 'graphql') return undefined
        const body = String(bodyOf(call).body ?? 'approval')
        const response = path.endsWith('/approve') ? approvals : body === 'two' ? second : json({})
        if (!response.exitCode) landed.push(body)
        return response
      })
    )
    const submit = async () =>
      errorCode(
        await run('dev.gitlab.submitReview', {
          pullRequestId: MR_ID,
          verdict: 'approve',
          body: 'Ship it',
          expectedHeadSha: HEAD,
          // The same words on the same line twice are two comments.
          comments: ['one', 'one', 'two'].map((body) => ({
            path: 'src/a.ts',
            line: 4,
            side: 'right',
            body,
          })),
        })
      )
    expect(await submit()).toBe('remote_unavailable')
    expect(landed).toEqual(['one', 'one'])
    second = json({})
    expect(await submit()).toBe('remote_unavailable')
    approvals = json({})
    expect(await submit()).toBeUndefined()
    expect(landed).toEqual(['one', 'one', 'two', 'Ship it', 'approval'])
    // A finished review is forgotten: the same words again are a new review.
    expect(await submit()).toBeUndefined()
    expect(landed).toHaveLength(10)
  })

  test('a review written later is posted even when it repeats one that stopped halfway', async () => {
    // Regression: what a failed review had posted was remembered until some review completed, so
    // the same words on the merge request days later were reported as sent and never posted.
    let at = Date.parse(NOW)
    const landed: string[] = []
    const { run } = harness(
      baseResponder((path, call) => {
        if (methodOf(call) !== 'POST' || path === 'graphql') return undefined
        if (path.endsWith('/approve')) return { exitCode: 1, stderr: 'glab: Forbidden (HTTP 403)' }
        landed.push(String(bodyOf(call).body))
        return json({})
      }),
      { now: () => at }
    )
    const submit = async (verdict: string) =>
      errorCode(
        await run('dev.gitlab.submitReview', {
          pullRequestId: MR_ID,
          verdict,
          body: 'Looks good',
          expectedHeadSha: HEAD,
          comments: [],
        })
      )
    expect(await submit('approve')).toBe('unauthorized')
    at += 24 * 60 * 60_000
    expect(await submit('comment')).toBeUndefined()
    expect(landed).toEqual(['Looks good', 'Looks good'])
  })

  test('metadata updates resolve usernames and refuse team reviewers', async () => {
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path.startsWith('users?username=octocat')) return json([{ id: 42 }])
        if (path === `${ENCODED}/merge_requests/7` && methodOf(call) === 'PUT')
          return json(mrRest())
        return undefined
      })
    )
    expect(
      errorCode(
        await run('dev.gitlab.metadataUpdate', {
          pullRequestId: MR_ID,
          reviewers: { add: ['acme/core'], remove: [] },
        })
      )
    ).toBe('unsupported_capability')
    valueOf(
      await run('dev.gitlab.metadataUpdate', {
        pullRequestId: MR_ID,
        reviewers: { add: ['octocat'], remove: [] },
        labels: { add: ['bug'], remove: ['area::frontend'] },
      })
    )
    const put = calls.find((call) => methodOf(call) === 'PUT')!
    expect(bodyOf(put)).toEqual({
      reviewer_ids: [41, 42],
      add_labels: 'bug',
      remove_labels: 'area::frontend',
    })
  })

  test('branch updates are rebase-only and re-prove the head', async () => {
    let head = HEAD
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path === `${ENCODED}/merge_requests/7/rebase` && methodOf(call) === 'PUT')
          return json({ rebase_in_progress: true })
        if (path === `${ENCODED}/merge_requests/7` && methodOf(call) === 'GET')
          return json(mrRest({ sha: head }))
        return undefined
      })
    )
    const mergePlan = valueOf<Plan>(
      await run('dev.gitlab.syncBranchPlan', {
        pullRequestId: MR_ID,
        expectedHeadSha: HEAD,
        method: 'merge',
      })
    )
    expect(mergePlan.blockers.map((blocker) => blocker.code)).toContain('unsupported_capability')
    const plan = valueOf<Plan>(
      await run('dev.gitlab.syncBranchPlan', {
        pullRequestId: MR_ID,
        expectedHeadSha: HEAD,
        method: 'rebase',
      })
    )
    expect(plan.blockers).toEqual([])
    head = MOVED
    expect(
      errorCode(
        await run('dev.gitlab.syncBranchCommit', { planId: plan.id, planDigest: plan.digest })
      )
    ).toBe('stale_version')
    head = HEAD
    valueOf(await run('dev.gitlab.syncBranchCommit', { planId: plan.id, planDigest: plan.digest }))
    expect(calls.some((call) => call.args[1] === `${ENCODED}/merge_requests/7/rebase`)).toBe(true)
    expect(
      errorCode(
        await run('dev.gitlab.syncBranchCommit', { planId: plan.id, planDigest: plan.digest })
      )
    ).toBe('plan_stale')
  })

  test('merges bind the planned head and remove the source branch', async () => {
    const { run, calls } = harness(
      baseResponder(
        (path, call) => {
          if (path === 'graphql' && queryOf(call).includes('mergeRequest(iid'))
            return json({
              data: {
                project: {
                  mergeRequest: mrNode({
                    draft: false,
                    title: 'Add widget support',
                    detailedMergeStatus: 'MERGEABLE',
                    approvalsLeft: 0,
                    reviewers: { nodes: [] },
                    headPipeline: {
                      status: 'SUCCESS',
                      jobs: { nodes: [{ status: 'SUCCESS', allowFailure: false }] },
                    },
                  }),
                },
              },
            })
          if (path === `${ENCODED}/merge_requests/7/merge`) return json({ state: 'merged' })
          if (path.startsWith(`${ENCODED}/repository/branches/`))
            return { stderr: 'HTTP 404 Not Found', exitCode: 1 }
          return undefined
        },
        { draft: false, title: 'Add widget support' }
      )
    )
    const plan = valueOf<Plan>(
      await run('dev.gitlab.mergePlan', {
        pullRequestId: MR_ID,
        expectedHeadSha: HEAD,
        method: 'squash',
        deleteBranch: true,
      })
    )
    expect(plan.blockers).toEqual([])
    const merged = valueOf<{ headBranchDeleted?: boolean }>(
      await run('dev.gitlab.mergeCommit', { planId: plan.id, planDigest: plan.digest })
    )
    expect(merged.headBranchDeleted).toBe(true)
    const merge = calls.find((call) => call.args[1] === `${ENCODED}/merge_requests/7/merge`)!
    expect(bodyOf(merge)).toEqual({ sha: HEAD, squash: true, should_remove_source_branch: true })
  })

  test('merge plans surface blockers from the merge request state', async () => {
    const { run } = harness(baseResponder())
    expect(
      errorCode(
        await run('dev.gitlab.mergePlan', {
          pullRequestId: MR_ID,
          expectedHeadSha: HEAD,
          method: 'merge',
        })
      )
    ).toBe('invalid_state')
  })

  test('a blocked merge, auto-merge or branch update plan cannot be committed', async () => {
    const { run, calls } = harness(
      baseResponder(
        (path, call) => {
          if (path === 'graphql' && queryOf(call).includes('mergeRequest(iid'))
            return json({
              data: {
                project: {
                  mergeRequest: mrNode({
                    draft: false,
                    title: 'Add widget support',
                    headPipeline: {
                      status: 'FAILED',
                      jobs: { nodes: [{ status: 'FAILED', allowFailure: false }] },
                    },
                  }),
                },
              },
            })
          if (methodOf(call) !== 'GET') return json({})
          return undefined
        },
        { draft: false, title: 'Add widget support' }
      )
    )
    for (const [pair, body, code] of [
      ['merge', { method: 'squash', deleteBranch: false }, 'invalid_state'],
      ['autoMerge', { enabled: false }, 'already_completed'],
      ['syncBranch', { method: 'merge' }, 'unsupported_capability'],
    ] as const) {
      const plan = valueOf<Plan>(
        await run(`dev.gitlab.${pair}Plan`, {
          pullRequestId: MR_ID,
          expectedHeadSha: HEAD,
          ...body,
        })
      )
      expect(plan.blockers[0]?.code).toBe(code)
      const commit = await run(`dev.gitlab.${pair}Commit`, {
        planId: plan.id,
        planDigest: plan.digest,
      })
      expect(errorCode(commit)).toBe(code)
    }
    expect(calls.filter((call) => call.args[1] !== 'graphql' && methodOf(call) !== 'GET')).toEqual(
      []
    )
  })

  test('draft toggles travel through the title prefix', async () => {
    const { run, calls } = harness(
      baseResponder((path, call) =>
        path === `${ENCODED}/merge_requests/7` && methodOf(call) === 'PUT'
          ? json(mrRest({ title: 'Add widget support', draft: false }))
          : undefined
      )
    )
    const detail = valueOf<{ version: number; draft: boolean; title: string }>(
      await run('dev.gitlab.pullRequest', { pullRequestId: MR_ID })
    )
    expect(detail).toMatchObject({ draft: true, title: 'Add widget support' })
    const plan = valueOf<Plan>(
      await run('dev.gitlab.updatePlan', {
        pullRequestId: MR_ID,
        expectedVersion: detail.version,
        patch: { draft: false },
      })
    )
    const updated = valueOf<{ draft: boolean }>(
      await run('dev.gitlab.updateCommit', { planId: plan.id, planDigest: plan.digest })
    )
    expect(updated.draft).toBe(false)
    const put = calls.find((call) => methodOf(call) === 'PUT')!
    expect(bodyOf(put)).toEqual({ title: 'Add widget support' })
  })

  test('a canceled job that may fail does not count as failing', async () => {
    // Regression: the merge box said the pipeline was failing on one GitLab had passed.
    const { run } = harness((path, call) => {
      if (path === 'graphql' && queryOf(call).includes('mergeRequest(iid'))
        return json({
          data: {
            project: {
              mergeRequest: mrNode({
                headPipeline: {
                  status: 'SUCCESS',
                  jobs: {
                    nodes: [
                      { status: 'SUCCESS', allowFailure: false },
                      { status: 'CANCELED', allowFailure: true },
                    ],
                  },
                },
              }),
            },
          },
        })
      return baseResponder()(path, call)
    })
    const summary = valueOf<{ checks: unknown }>(
      await run('dev.gitlab.pullRequestSummary', { pullRequestId: MR_ID })
    )
    expect(summary.checks).toMatchObject({ state: 'success', passing: 2, failing: 0 })
  })

  test('a merge that landed is reported even when the read after it fails', async () => {
    let landed = false
    const { run } = harness((path, call) => {
      if (path === `${ENCODED}/merge_requests/7/merge`) {
        landed = true
        return json({})
      }
      if (landed && path === `${ENCODED}/merge_requests/7`)
        return { stderr: 'HTTP 502: Bad Gateway', exitCode: 1 }
      if (path === 'graphql' && queryOf(call).includes('mergeRequest(iid'))
        return json({
          data: {
            project: {
              mergeRequest: mrNode({
                draft: false,
                title: 'Add widget support',
                detailedMergeStatus: 'MERGEABLE',
                reviewers: { nodes: [] },
                headPipeline: null,
              }),
            },
          },
        })
      return baseResponder()(path, call)
    })
    const plan = valueOf<{ id: string; digest: string }>(
      await run('dev.gitlab.mergePlan', {
        pullRequestId: MR_ID,
        method: 'merge',
        expectedHeadSha: HEAD,
        deleteBranch: false,
      })
    )
    const merged = valueOf<{ state: string }>(
      await run('dev.gitlab.mergeCommit', { planId: plan.id, planDigest: plan.digest })
    )
    expect(merged.state).toBe('merged')
  })

  test('a review whose author cannot be read posts nothing', async () => {
    // Regression: the account was read last, so its failure reported a posted review as failed
    // and trying again posted every comment twice.
    const { run, calls } = harness((path, call) => {
      if (path === 'user') return { stderr: 'HTTP 502: Bad Gateway', exitCode: 1 }
      if (methodOf(call) === 'POST' && path !== 'graphql') return json({ id: 1 })
      return baseResponder()(path, call)
    })
    const reply = await run('dev.gitlab.submitReview', {
      pullRequestId: MR_ID,
      expectedHeadSha: HEAD,
      verdict: 'comment',
      body: 'Looks fine',
      comments: [],
    })
    expect(reply.ok).toBe(false)
    expect(calls.filter((call) => methodOf(call) === 'POST' && call.args[1] !== 'graphql')).toEqual(
      []
    )
  })

  test('new merge requests open as drafts and reconcile an existing one', async () => {
    let existing: unknown[] = []
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path.startsWith(`${ENCODED}/merge_requests?state=opened`)) return json(existing)
        if (path === `${ENCODED}/merge_requests` && methodOf(call) === 'POST') return json(mrRest())
        return undefined
      })
    )
    const body = {
      repoId: REPO_ID,
      headRef: 'agent/juno/widgets',
      baseRef: 'main',
      title: 'Add widget support',
      body: 'Body',
      draft: true,
    }
    const created = valueOf<{ reconciled?: boolean; draft: boolean; id: string }>(
      await run('dev.gitlab.createPullRequest', body)
    )
    expect(created).toMatchObject({ reconciled: false, draft: true, id: MR_ID })
    const post = calls.find((call) => methodOf(call) === 'POST')!
    expect(bodyOf(post).title).toBe('Draft: Add widget support')
    existing = [mrRest()]
    const again = valueOf<{ reconciled?: boolean }>(await run('dev.gitlab.createPullRequest', body))
    expect(again.reconciled).toBe(true)
    expect(calls.filter((call) => methodOf(call) === 'POST')).toHaveLength(1)
    // Regression: a fork's merge request from a branch of the same name was handed back as this
    // one, and nothing was created.
    existing = [mrRest({ iid: 12, source_project_id: 99 })]
    const beside = valueOf<{ reconciled?: boolean; id: string }>(
      await run('dev.gitlab.createPullRequest', body)
    )
    expect(beside).toMatchObject({ reconciled: false, id: MR_ID })
    // Regression: a branch name git allows was refused as "not a simple branch name".
    existing = []
    valueOf(await run('dev.gitlab.createPullRequest', { ...body, headRef: 'fix/#123-añadir' }))
    expect(bodyOf(calls.findLast((call) => methodOf(call) === 'POST')!).source_branch).toBe(
      'fix/#123-añadir'
    )
  })

  test('re-runs retry only pipelines of this merge request branch', async () => {
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path === `${ENCODED}/jobs/5`)
          return json({ ref: 'agent/juno/widgets', pipeline: { id: 900 } })
        if (path === `${ENCODED}/jobs/6`) return json({ ref: 'main', pipeline: { id: 901 } })
        // Regression: a merge request pipeline's jobs carry the merge request's ref, not its
        // branch, so every project that runs those pipelines refused its own re-run.
        if (path === `${ENCODED}/jobs/7`)
          return json({ ref: 'refs/merge-requests/7/head', pipeline: { id: 900 } })
        if (path === `${ENCODED}/jobs/8`)
          return json({ ref: 'refs/merge-requests/70/head', pipeline: { id: 901 } })
        if (path === `${ENCODED}/pipelines/900/retry` && methodOf(call) === 'POST')
          return json({ id: 900 })
        return undefined
      })
    )
    expect(
      valueOf(await run('dev.gitlab.rerunFailedJobs', { pullRequestId: MR_ID, checkId: '5' }))
    ).toMatchObject({
      runId: '900',
    })
    valueOf(await run('dev.gitlab.rerunFailedJobs', { pullRequestId: MR_ID, checkId: '7' }))
    for (const checkId of ['6', '8'])
      expect(
        errorCode(await run('dev.gitlab.rerunFailedJobs', { pullRequestId: MR_ID, checkId }))
      ).toBe('identity_mismatch')
    expect(calls.some((call) => call.args[1] === `${ENCODED}/pipelines/901/retry`)).toBe(false)
  })

  test('thread replies are scoped to the merge request discussion', async () => {
    const discussion = {
      id: 'abcdef0123456789',
      notes: [
        {
          id: 1,
          body: 'Does this throw?',
          system: false,
          created_at: NOW,
          resolvable: true,
          resolved: false,
          author: { username: 'mika', name: 'Mika' },
          position: { new_path: 'src/a.ts', old_path: 'src/a.ts', new_line: 4, old_line: null },
        },
      ],
    }
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path === `${ENCODED}/merge_requests/7/discussions/abcdef0123456789`)
          return methodOf(call) === 'GET' ? json(discussion) : json({})
        if (path === `${ENCODED}/merge_requests/7/discussions/abcdef0123456789/notes`)
          return json({})
        return undefined
      })
    )
    const thread = valueOf<{ kind: string; path: string }>(
      await run('dev.gitlab.threadReply', {
        pullRequestId: MR_ID,
        threadId: 'abcdef0123456789',
        body: 'No',
      })
    )
    expect(thread).toMatchObject({ kind: 'thread', path: 'src/a.ts' })
    expect(
      errorCode(
        await run('dev.gitlab.threadReply', {
          pullRequestId: MR_ID,
          threadId: 'fedcba9876543210',
          body: 'No',
        })
      )
    ).toBe('not_found')
    expect(calls.some((call) => call.args[1]?.includes('fedcba9876543210/notes'))).toBe(false)
  })
})

describe('rate-limit resilience, caching and pacing', () => {
  test('caches repository branch/pipeline and pullRequestSummaries and invalidates on writes', async () => {
    let clock = 1_000_000
    let existing: unknown[] = []
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path === `${ENCODED}/repository/branches/main`) return json({ commit: { id: HEAD } })
        if (path === 'graphql' && queryOf(call).includes('pipelines(ref:'))
          return json({ data: { project: { pipelines: { nodes: [{ status: 'SUCCESS' }] } } } })
        if (path === 'graphql' && queryOf(call).includes('mergeRequests('))
          return json({
            data: {
              project: {
                mergeRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [mrNode()],
                },
              },
            },
          })
        if (path.startsWith(`${ENCODED}/merge_requests?state=opened`)) return json(existing)
        if (path === `${ENCODED}/merge_requests` && methodOf(call) === 'POST') return json(mrRest())
        return undefined
      }),
      { cacheTtlMs: 30_000, now: () => clock }
    )

    // First repository + summaries read populates project, branch, pipeline, and summaries cache.
    const firstRepo = valueOf<{ defaultBranchHead?: { sha: string; checks: string } }>(
      await run('dev.gitlab.repository', { repoId: REPO_ID })
    )
    expect(firstRepo.defaultBranchHead).toEqual({ sha: HEAD, checks: 'success' })
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    const afterFirstCount = calls.length
    // Project + branch + pipeline + MR list (settingsOf reuses cached project) = 4 glab calls.
    expect(afterFirstCount).toBe(4)

    // Repeated reads within TTL hit cache with zero extra glab calls.
    valueOf(await run('dev.gitlab.repository', { repoId: REPO_ID }))
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    expect(calls.length).toBe(afterFirstCount)

    // Explicit refresh clears project + branch + pipeline cache entries.
    valueOf(await run('dev.gitlab.repository', { repoId: REPO_ID, refresh: true }))
    expect(calls.length).toBe(afterFirstCount + 3)

    // Creating a merge request invalidates cached summaries so the next listing re-reads GitLab.
    valueOf(
      await run('dev.gitlab.createPullRequest', {
        repoId: REPO_ID,
        headRef: 'agent/juno/widgets',
        baseRef: 'main',
        title: 'Add widget support',
        body: 'Body',
        draft: true,
      })
    )
    const afterCreateCount = calls.length
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    expect(calls.length).toBe(afterCreateCount + 1)

    // Advancing past TTL expires cached entries.
    clock += 31_000
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    expect(calls.length).toBeGreaterThan(afterCreateCount + 1)

    // Regression: one that turned out to exist (opened elsewhere) opened, and the list went on
    // without it until its cached copy ran out.
    existing = [mrRest()]
    valueOf(
      await run('dev.gitlab.createPullRequest', {
        repoId: REPO_ID,
        headRef: 'agent/juno/widgets',
        baseRef: 'main',
        title: 'Add widget support',
        body: 'Body',
        draft: true,
      })
    )
    const afterFoundCount = calls.length
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    expect(calls.length).toBe(afterFoundCount + 1)
  })

  test('a long session of searches does not keep every reply', async () => {
    const { run, calls } = harness(
      (_args, call) =>
        queryOf(call).includes('projectMembers')
          ? json({ data: { project: { projectMembers: { nodes: [] } } } })
          : undefined,
      { cacheTtlMs: 30_000 }
    )
    const search = async (query: string) =>
      valueOf(await run('dev.gitlab.assignableUsers', { repoId: REPO_ID, query }))
    await search('first')
    await search('first')
    expect(calls.length).toBe(1)
    for (let index = 0; index < PROVIDER_CACHE_MAX; index += 1) await search(`person ${index}`)
    const before = calls.length
    // The newest replies are still served from memory; the oldest was dropped, not kept for good.
    await search(`person ${PROVIDER_CACHE_MAX - 1}`)
    expect(calls.length).toBe(before)
    await search('first')
    expect(calls.length).toBe(before + 1)
  })

  test('deduplicates concurrent in-flight reads for the same cache key', async () => {
    const bothAsked = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<void>()
    let invocations = 0
    const runGlab: GlabRunner = async (args) => {
      invocations += 1
      if (invocations === 2) bothAsked.resolve()
      await answered.promise
      const path = args[1] ?? ''
      if (path === ENCODED) return { stdout: JSON.stringify(projectRest), stderr: '', exitCode: 0 }
      return {
        stdout: JSON.stringify({
          data: {
            project: {
              mergeRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [mrNode()],
              },
            },
          },
        }),
        stderr: '',
        exitCode: 0,
      }
    }
    const { run } = harness(() => undefined, { cacheTtlMs: 30_000, runGlab })
    const first = run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' })
    const second = run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' })
    // Both callers share the same 2 in-flight requests (MR list + project settings).
    await bothAsked.promise
    answered.resolve()
    const [a, b] = await Promise.all([first, second])
    expect(valueOf<{ items: unknown[] }>(a).items).toHaveLength(1)
    expect(valueOf<{ items: unknown[] }>(b).items).toHaveLength(1)
    expect(invocations).toBe(2)
  })

  test('a list read that began before a write is neither cached nor shared after it', async () => {
    // Regression: a background sync's slow list landed after a comment or a merge and was served,
    // from before the write, for the next two minutes.
    let title = 'Before'
    let hold: Promise<void> | undefined
    const asked = Promise.withResolvers<void>()
    const listing = () =>
      json({
        data: { project: { mergeRequests: { pageInfo: {}, nodes: [mrNode({ title })] } } },
      })
    const respond = baseResponder((path, call) => {
      if (path.endsWith('/notes'))
        return json({ id: 9, body: 'hi', created_at: NOW, author: { username: 'dana' } })
      return path === 'graphql' && queryOf(call).includes('mergeRequests(') ? listing() : undefined
    })
    const { run } = harness(respond, {
      cacheTtlMs: 'default',
      runGlab: async (args, options) => {
        const answer = respond(args[1] ?? '', {
          args,
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
        })
        if (options?.stdin?.includes('mergeRequests(')) {
          asked.resolve()
          await hold
        }
        return { stdout: answer?.stdout ?? '', stderr: '', exitCode: answer ? 0 : 1 }
      },
    })
    const titles = async () =>
      valueOf<{ items: { title: string }[] }>(
        await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' })
      ).items.map((item) => item.title)
    let release = () => {}
    hold = new Promise((resolve) => (release = resolve))
    const slow = titles()
    // The list answered from GitLab's side before the write; only its reply is slow.
    await asked.promise
    title = 'After'
    valueOf(await run('dev.gitlab.comment', { pullRequestId: MR_ID, body: 'hi' }))
    hold = undefined
    expect(await titles()).toEqual(['After'])
    release()
    expect(await slow).toEqual(['Before'])
    expect(await titles()).toEqual(['After'])
  })

  test('a write leaves a read of anything it did not change cached and shared', async () => {
    // Regression: every write, and every project of a manual sync, dropped all reads in flight, so
    // unrelated ones were asked for a second time.
    const asked = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    let listings = 0
    const respond = baseResponder((path) =>
      path.endsWith('/notes')
        ? json({ id: 9, body: 'hi', created_at: NOW, author: { username: 'dana' } })
        : path.includes('/repository/branches?')
          ? json([{ name: 'main', commit: { id: HEAD }, protected: true }])
          : undefined
    )
    const { run } = harness(respond, {
      cacheTtlMs: 'default',
      runGlab: async (args, options) => {
        const answer = respond(args[1] ?? '', {
          args,
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
        })
        if (args[1]?.includes('/repository/branches?')) {
          listings += 1
          asked.resolve()
          await held.promise
        }
        return { stdout: answer?.stdout ?? '', stderr: '', exitCode: answer ? 0 : 1 }
      },
    })
    const branches = () => run('dev.gitlab.branches', { repoId: REPO_ID })
    const first = branches()
    await asked.promise
    valueOf(await run('dev.gitlab.comment', { pullRequestId: MR_ID, body: 'hi' }))
    const second = branches()
    held.resolve()
    valueOf(await first)
    valueOf(await second)
    valueOf(await branches())
    expect(listings).toBe(1)
  })

  test('refresh reads one merge request past the cache', async () => {
    // Regression: the flag was decoded and ignored, so refreshing a merge request answered from
    // the half-minute cache.
    let title = 'Before'
    const { run } = harness(
      baseResponder((path, call) =>
        path === 'graphql' && queryOf(call).includes('mergeRequest(iid')
          ? json({ data: { project: { mergeRequest: mrNode({ title }) } } })
          : undefined
      ),
      { cacheTtlMs: 'default' }
    )
    const read = async (refresh?: boolean) =>
      valueOf<{ title: string }>(
        await run('dev.gitlab.pullRequestSummary', {
          pullRequestId: MR_ID,
          ...(refresh ? { refresh } : {}),
        })
      ).title
    expect(await read()).toBe('Before')
    title = 'After'
    expect(await read()).toBe('Before')
    expect(await read(true)).toBe('After')
    expect(await read()).toBe('After')
  })

  test('bounds concurrent glab calls per host to avoid burst rate limits', async () => {
    let inFlightCount = 0
    let peakInFlight = 0
    const runGlab: GlabRunner = async () => {
      inFlightCount += 1
      peakInFlight = Math.max(peakInFlight, inFlightCount)
      await new Promise((resolve) => setTimeout(resolve, 15))
      inFlightCount -= 1
      return { stdout: JSON.stringify([]), stderr: '', exitCode: 0 }
    }
    const { run } = harness(() => undefined, { cacheTtlMs: 0, runGlab })
    await Promise.all([
      run('dev.gitlab.branches', { repoId: REPO_ID, limit: 10 }),
      run('dev.gitlab.branches', { repoId: REPO_ID, limit: 20 }),
      run('dev.gitlab.branches', { repoId: REPO_ID, limit: 30 }),
      run('dev.gitlab.branches', { repoId: REPO_ID, limit: 40 }),
      run('dev.gitlab.branches', { repoId: REPO_ID, limit: 50 }),
    ])
    expect(peakInFlight).toBeLessThanOrEqual(2)
  })

  test('honors 429 retry-after cooldown without spawning glab and serves stale cache when present', async () => {
    let clock = 5_000_000
    let rateLimited = false
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (rateLimited)
          return {
            stderr:
              'glab: HTTP 429 glab: rate limited by burst_traffic_per_user_free_plan, retry after 27s',
            exitCode: 1,
          }
        if (path === 'graphql' && queryOf(call).includes('mergeRequests('))
          return json({
            data: {
              project: {
                mergeRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [mrNode()],
                },
              },
            },
          })
        return undefined
      }),
      { cacheTtlMs: 30_000, now: () => clock }
    )

    // Warm summaries cache.
    expect(
      valueOf<{ items: unknown[] }>(
        await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' })
      ).items
    ).toHaveLength(1)

    // Advance past TTL and trigger a 429 on an uncached endpoint (account).
    clock += 31_000
    rateLimited = true
    const failed = await run('dev.gitlab.account', {})
    expect(errorCode(failed)).toBe('rate_limited')
    const callsAtLimit = calls.length

    // During the 27s cooldown:
    // 1. Uncached calls fail fast with rate_limited without spawning glab.
    clock += 5_000
    const blocked = await run('dev.gitlab.account', {})
    expect(errorCode(blocked)).toBe('rate_limited')
    expect(blocked.ok ? '' : blocked.error.message).toContain('22s')
    expect(calls.length).toBe(callsAtLimit)

    // 2. Previously cached summaries serve stale data without spawning glab.
    const staleSummaries = valueOf<{ items: unknown[] }>(
      await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' })
    )
    expect(staleSummaries.items).toHaveLength(1)
    expect(calls.length).toBe(callsAtLimit)

    // Once the 27s cooldown expires, requests resume normally.
    clock += 23_000
    rateLimited = false
    const recovered = valueOf<{ login: string }>(await run('dev.gitlab.account', {}))
    expect(recovered.login).toBe('dana')
    expect(calls.length).toBe(callsAtLimit + 1)
  })

  test('a number in a project, merge request or address is not read as an HTTP status', async () => {
    let stderr = ''
    const { run } = harness(() => ({ exitCode: 1, stderr }))
    const failure = async () => errorCode(await run('dev.gitlab.account', {}))
    // Offline, glab repeats the address it asked for.
    stderr =
      'Get "https://gitlab.com/api/v4/projects/acme%2Fw/merge_requests/401": dial tcp: lookup gitlab.com: no such host.'
    expect(await failure()).toBe('remote_unavailable')
    // A refusal with a list of reasons carries no status at all.
    stderr =
      'glab: map[message:[Another open merge request already exists for this source branch: !404]]+'
    expect(await failure()).toBe('invalid_state')
    for (const [text, code] of [
      ['glab: 401 Unauthorized (HTTP 401)', 'unauthenticated'],
      ['glab: HTTP 401', 'unauthenticated'],
      ['glab: 404 Project Not Found (HTTP 404)', 'not_found'],
      ['glab: 403 Forbidden (HTTP 403)', 'unauthorized'],
      ['glab: 500 Internal Server Error (HTTP 500)', 'remote_unavailable'],
      ['glab: 429 Too Many Requests (HTTP 429)', 'rate_limited'],
    ] as const) {
      stderr = text
      expect(await failure(), text).toBe(code)
    }
  })

  test('uses tiered default TTLs so account, project, repositories, and summaries stay warm across project switches', async () => {
    let clock = 10_000_000
    const { run, calls } = harness(
      baseResponder((path, call) => {
        if (path.startsWith('projects?membership=true'))
          return json([
            {
              path_with_namespace: PROJECT,
              web_url: `https://gitlab.com/${PROJECT}`,
              visibility: 'private',
              last_activity_at: NOW,
            },
          ])
        if (path === 'graphql' && queryOf(call).includes('mergeRequests('))
          return json({
            data: {
              project: {
                mergeRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [mrNode()],
                },
              },
            },
          })
        return undefined
      }),
      { cacheTtlMs: 'default', now: () => clock }
    )

    valueOf(await run('dev.gitlab.account', {}))
    valueOf(await run('dev.gitlab.repositories', { limit: 100 }))
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    const initialCalls = calls.length
    expect(initialCalls).toBe(4) // user + projects list + MR list + project settings

    // After 90s (well past the 30s short TTL), account, repositories, project, and summaries all stay cached.
    clock += 90_000
    valueOf(await run('dev.gitlab.account', {}))
    valueOf(await run('dev.gitlab.repositories', { limit: 100 }))
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    expect(calls.length).toBe(initialCalls)

    // After 2m+ (130s), list-tier reads (repositories + summaries) refresh while metadata-tier (account + project) stay cached.
    clock += 40_000
    valueOf(await run('dev.gitlab.account', {}))
    expect(calls.length).toBe(initialCalls)
    valueOf(await run('dev.gitlab.repositories', { limit: 100 }))
    expect(calls.length).toBe(initialCalls + 1)
    valueOf(await run('dev.gitlab.pullRequestSummaries', { repoId: REPO_ID, state: 'open' }))
    // Only MR_LIST_QUERY re-runs; project settings is still cached in the 5-minute metadata tier.
    expect(calls.length).toBe(initialCalls + 2)

    // After 5m+ total, account finally refreshes.
    clock += 180_000
    valueOf(await run('dev.gitlab.account', {}))
    expect(calls.length).toBe(initialCalls + 3)
  })

  test("a refreshed account read sees a new sign-in at once and drops the old account's projects", async () => {
    let login = 'dana'
    const { run, calls } = harness(
      baseResponder((path) => {
        if (path === 'user')
          return login
            ? json({ username: login })
            : { exitCode: 1, stderr: 'glab: 401 Unauthorized' }
        if (path.startsWith('projects?membership=true')) return json([])
        return undefined
      }),
      { cacheTtlMs: 'default', now: () => 10_000_000 }
    )
    const account = (body: { refresh?: boolean }) => run('dev.gitlab.account', body)
    expect(valueOf<{ login: string }>(await account({})).login).toBe('dana')
    valueOf(await run('dev.gitlab.repositories', { limit: 100 }))

    login = 'robin'
    // An ordinary read stays warm; the person's own check does not.
    expect(valueOf<{ login: string }>(await account({})).login).toBe('dana')
    expect(valueOf<{ login: string }>(await account({ refresh: true })).login).toBe('robin')
    const before = calls.length
    valueOf(await run('dev.gitlab.repositories', { limit: 100 }))
    expect(calls.length).toBe(before + 1)

    login = ''
    expect(errorCode(await account({ refresh: true }))).toBe('unauthenticated')
    expect(errorCode(await account({}))).toBe('unauthenticated')
  })
})

describe('GitLab failures', () => {
  test('an outage is an outage whatever number the merge request has', async () => {
    // Regression: glab quotes the request URL, so with the network down !401 read as signed out,
    // !404 as not found and !429 paused every GitLab read for the host.
    for (const iid of [401, 403, 404, 422, 429]) {
      const { run } = harness(() => ({
        exitCode: 1,
        stderr: `Get "https://gitlab.com/api/v4/${ENCODED}/merge_requests/${iid}": dial tcp: lookup gitlab.com: no such host`,
      }))
      expect(
        errorCode(await run('dev.gitlab.pullRequest', { pullRequestId: `gl:${PROJECT}!${iid}` }))
      ).toBe('remote_unavailable')
    }
  })

  test('refusals keep their codes, and a silent or failing server is unavailable', async () => {
    const code = async (response: Response) =>
      errorCode(
        await harness(() => response).run('dev.gitlab.pullRequest', { pullRequestId: MR_ID })
      )
    const failed = (stderr: string) => code({ exitCode: 1, stderr })
    expect(await failed('glab: 401 Unauthorized (HTTP 401)')).toBe('unauthenticated')
    expect(await failed('glab: 404 Project Not Found (HTTP 404)')).toBe('not_found')
    expect(await failed('glab: 403 Forbidden (HTTP 403)')).toBe('unauthorized')
    expect(await failed('glab: 409 Conflict (HTTP 409)')).toBe('invalid_state')
    expect(await failed('glab: 502 Bad Gateway (HTTP 502)')).toBe('remote_unavailable')
    // The bounded runner kills a glab that never answers; it exits on SIGTERM and says nothing.
    expect(await code({ exitCode: 143 })).toBe('timeout')
  })

  test('labels page past the first hundred', async () => {
    const { run } = harness((path, call) => {
      if (path !== 'graphql' || !call.stdin?.includes('labels(')) return undefined
      const second = JSON.parse(call.stdin).variables.after === 'page-2'
      return json({
        data: {
          project: {
            labels: {
              pageInfo: { hasNextPage: !second, endCursor: 'page-2' },
              nodes: [{ title: second ? 'zebra' : 'alpha', color: '#ff0000', description: null }],
            },
          },
        },
      })
    })
    type Page = { items: { name: string }[]; nextCursor?: string }
    const first = valueOf<Page>(await run('dev.gitlab.labels', { repoId: REPO_ID }))
    expect(first.items[0]!.name).toBe('alpha')
    // Regression: the rest of the labels were cut off with no word about it.
    const next = valueOf<Page>(
      await run('dev.gitlab.labels', { repoId: REPO_ID, cursor: first.nextCursor })
    )
    expect(next.items[0]!.name).toBe('zebra')
    expect(next.nextCursor).toBeUndefined()
  })
})
