// Machine-wide janitor (spec "Machine-wide janitor"): the closed scan
// universe, bounded sizing, and the explicit plan/commit cleanup pair over an
// in-memory filesystem. No test touches the real filesystem: every safety
// property — nothing disposed without a plan, nothing disposed on a changed
// identity, Trash as the default disposal, single-use plans — is asserted
// exactly against scripted fixtures.
import { describe, expect, test } from 'bun:test'

import type {
  DevOperation,
  JanitorCommitResult,
  JanitorScanReport,
} from '../../../packages/types/src/dev-runtime'
import { decodeDevReply, devOperationDecoders } from '../../../packages/types/src/dev-runtime'

/** Decodes a success value through the full reply envelope, the way the
 * transport does. */
function replyDecodes(operation: DevOperation, value: unknown): boolean {
  const reply = decodeDevReply({
    schemaVersion: 1,
    operation,
    requestId: '00000000-0000-4000-8000-000000000002',
    ok: true,
    value,
    observedAt: '2026-10-06T09:20:00.000Z',
  })
  return reply.ok
}
import { createJanitorAuthority } from '../shell/src/dev-runtime/resources/janitor'
import { createSlicedYield } from '../shell/src/dev-runtime/sliced-yield'
import {
  discoverRepositoryRoots,
  janitorExtraRoots,
  janitorPathLabel,
  janitorPlanDigest,
  janitorSectionRoots,
  janitorWorktreeCandidates,
  expandSearchFolders,
  mainRepositoryOfGitFile,
  measureBytes,
  normalizeSearchFolders,
  projectActivityMs,
  staleArtifactCandidates,
  STALE_ARTIFACT_MS,
  parseWorktreePorcelain,
  trashDestinationName,
  worktreePathAllowed,
  type JanitorFs,
  type JanitorFsEntry,
} from '../shell/src/dev-runtime/resources/janitor-model'

const HOME = '/Users/dev'
const NOW = 1_700_000_000_000

type FsNode = {
  kind: 'dir' | 'file' | 'socket'
  identity: { device: string; inode: string }
  bytes: number
  mtimeMs: number
  children?: Map<string, FsNode>
  symlinkTo?: string
}

/** In-memory filesystem: absolute paths resolve through the '/'-split tree. */
function fixtureFs(root: Map<string, FsNode>): JanitorFs {
  function resolve(path: string): FsNode | undefined {
    if (path === '' || path === '/') return undefined
    let node: FsNode | undefined
    let current: Map<string, FsNode> | undefined = root
    for (const segment of path.split('/').filter((part) => part.length > 0)) {
      if (!current) return undefined
      node = current.get(segment)
      if (!node) return undefined
      current = node.children
    }
    return node
  }
  function entryOf(path: string): JanitorFsEntry | undefined {
    const node = resolve(path)
    if (!node) return undefined
    return {
      isDirectory: node.kind === 'dir',
      isFile: node.kind === 'file',
      isSymbolicLink: node.symlinkTo !== undefined,
      identity: node.identity,
      bytes: node.bytes,
      mtimeMs: node.mtimeMs,
    }
  }
  return {
    lstat: entryOf,
    readdir(path) {
      const node = resolve(path)
      if (!node?.children) return []
      return [...node.children.keys()]
    },
    rename(from, to) {
      const node = resolve(from)
      if (!node) throw new Error(`ENOENT: ${from}`)
      const slash = to.lastIndexOf('/')
      const parent = resolve(to.slice(0, slash))
      if (!parent?.children) throw new Error('ENOTDIR: trash root missing')
      if (parent.children.has(to.slice(slash + 1))) throw new Error('EEXIST')
      const name = to.slice(slash + 1)
      const fromSlash = from.lastIndexOf('/')
      const fromParent = resolve(from.slice(0, fromSlash))
      fromParent?.children?.delete(from.slice(fromSlash + 1))
      parent.children.set(name, node)
    },
    removeRecursive(path) {
      const node = resolve(path)
      if (!node) throw new Error(`ENOENT: ${path}`)
      const slash = path.lastIndexOf('/')
      const parent = resolve(path.slice(0, slash))
      parent?.children?.delete(path.slice(slash + 1))
    },
  }
}

function dir(children: Record<string, FsNode> = {}, mtimeMs = NOW - 5_000): FsNode {
  return {
    kind: 'dir',
    identity: {
      device: 'd',
      inode: `ino-${JSON.stringify(Object.keys(children))}-x`,
    },
    bytes: 4096,
    mtimeMs,
    children: new Map(Object.entries(children)),
  }
}

function file(bytes: number, mtimeMs = NOW - 5_000): FsNode {
  return { kind: 'file', identity: { device: 'd', inode: `f${bytes}-${mtimeMs}` }, bytes, mtimeMs }
}

/** The standard fixture machine: DerivedData, Caches, Logs, Trash junk plus
 * one symlink and one stray file outside the Trash. */
function junkMachine(): Map<string, FsNode> {
  return new Map(
    Object.entries({
      Users: dir({
        dev: dir({
          Library: dir({
            Developer: dir({
              Xcode: dir({
                DerivedData: dir({
                  'MyApp-abc123': dir({
                    Build: dir({ Products: dir({ app: file(500) }) }),
                  }),
                  'OtherApp-def456': dir({ Index: dir({ store: file(250) }) }),
                  'link-not-followed': {
                    ...file(0),
                    symlinkTo: '/somewhere',
                  } as FsNode,
                }),
              }),
            }),
            Caches: dir({
              'com.apple.Safari': dir({ fsCachedData: dir({ blob: file(700) }) }),
              'stray-file.log': file(30),
            }),
            Logs: dir({ 'app-dir': dir({ 'app.log': file(120) }) }),
          }),
          '.Trash': dir({
            'old-download.zip': file(90_000),
            'moved-project': dir({ src: file(1_000) }),
          }),
        }),
      }),
    })
  )
}

const roots = janitorSectionRoots(HOME)

function authority(machine: Map<string, FsNode>, overrides: Record<string, unknown> = {}) {
  const created = createJanitorAuthority({
    scope: {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    },
    home: HOME,
    fs: fixtureFs(machine),
    now: () => NOW,
    randomId: (() => {
      let counter = 0
      return () => `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, '0')}`
    })(),
    registeredRoots: () => [],
    scanRoots: () => [],
    ...overrides,
  })
  return created
}

async function scanned(machine: Map<string, FsNode>, overrides: Record<string, unknown> = {}) {
  const janitor = authority(machine, overrides)
  const report = await janitor.scan()
  return { janitor, report }
}

describe('janitor scan: the closed universe', () => {
  test('lists first-level junk entries with stable ids, labels, and disposals', async () => {
    const { report } = await scanned(junkMachine())
    const bySection = (section: JanitorScanReport['items'][number]['section']) =>
      report.items.filter((item) => item.section === section)
    expect(
      bySection('derived_data')
        .map((item) => item.label)
        .toSorted()
    ).toEqual(['MyApp-abc123', 'OtherApp-def456'])
    // Outside the Trash only directories are junk entries: a stray file in
    // Caches is never listed, and an app's logs are its directory.
    expect(bySection('cache').map((item) => item.label)).toEqual(['com.apple.Safari'])
    expect(bySection('logs').map((item) => item.label)).toEqual(['app-dir'])
    expect(
      bySection('trash')
        .map((item) => item.label)
        .toSorted()
    ).toEqual(['moved-project', 'old-download.zip'])
    // Disposal follows the section: junk moves to the Trash, Trash entries empty.
    expect(bySection('derived_data').every((item) => item.disposal === 'trash')).toBe(true)
    expect(bySection('trash').every((item) => item.disposal === 'trash_empty')).toBe(true)
    // Paths are home-abbreviated; the absolute path never leaves the host.
    const safari = bySection('cache').find((item) => item.label === 'com.apple.Safari')
    expect(safari?.pathLabel).toBe('~/Library/Caches/com.apple.Safari')
    expect(JSON.stringify(report)).not.toContain(HOME)
    // Ids are stable across scans.
    const again = await (await scanned(junkMachine())).janitor.scan()
    expect(again.items.map((item) => item.id).toSorted()).toEqual(
      report.items.map((item) => item.id).toSorted()
    )
  })

  test('the reply decodes through the strict janitor decoder', async () => {
    const { report } = await scanned(junkMachine())
    expect(replyDecodes('dev.resources.janitorScan', report)).toBe(true)
  })

  test('very long names are shortened, so the list still decodes', async () => {
    const machine = junkMachine()
    const home = machine.get('Users')!.children!.get('dev')!.children!
    const deep = Array.from({ length: 5 }, (_, index) => String(index).repeat(120))
    let nested = dir({ '.git': file(44) })
    for (const name of deep.toReversed()) nested = dir({ [name]: nested })
    home.set('code', nested)
    home.set('.cache', dir({ ['c'.repeat(255)]: dir({ blob: file(8) }) }))
    const { janitor, report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/main'],
      gitWorktreeList: () =>
        `worktree /Users/dev/main\n\nworktree /Users/dev/code/${deep.join('/')}\n`,
      gitWorktreeLock: () => undefined,
      gitWorktreeRepair: () => undefined,
    })
    expect(replyDecodes('dev.resources.janitorScan', report)).toBe(true)
    const cache = report.items.find((item) => item.label.startsWith('~/.cache'))!
    expect(cache.label).toHaveLength(256)
    const worktree = report.items.find((item) => item.section === 'worktree')!
    expect(worktree.pathLabel).toHaveLength(512)
    const plan = await janitor.plan({
      itemIds: [cache.id, worktree.id],
      expectedGeneration: report.observationGeneration,
    })
    expect(replyDecodes('dev.resources.janitorPlan', plan)).toBe(true)
  })

  test('worktree facts, the new sections, and the discovery note decode; bad ones fail closed', async () => {
    const { report } = await scanned(junkMachine())
    const base = report.items[0]!
    const worktree = {
      ...base,
      id: 'jn-wt',
      section: 'worktree',
      worktree: {
        registered: false,
        repoLabel: 'proj-a',
        changes: 'uncommitted',
        unpushedCommits: 3,
      },
    }
    const wide = {
      ...report,
      items: [
        worktree,
        { ...base, id: 'jn-dc', section: 'dev_cache' },
        { ...base, id: 'jn-xc', section: 'xcode' },
        { ...base, id: 'jn-tp', section: 'temp' },
      ],
      discovery: { repositoriesChecked: 12, truncated: false },
    }
    expect(replyDecodes('dev.resources.janitorScan', wide)).toBe(true)
    const bad = (mutate: (value: typeof wide) => unknown) => {
      try {
        return replyDecodes('dev.resources.janitorScan', mutate(structuredClone(wide)))
      } catch {
        return false // The strict decoder refuses a malformed reply by throwing.
      }
    }
    expect(
      bad((value) => ({
        ...value,
        items: [{ ...worktree, worktree: { ...worktree.worktree, changes: 'maybe' } }],
      }))
    ).toBe(false)
    expect(
      bad((value) => ({
        ...value,
        items: [{ ...worktree, worktree: { ...worktree.worktree, unpushedCommits: -1 } }],
      }))
    ).toBe(false)
    expect(bad((value) => ({ ...value, discovery: { repositoriesChecked: 1 } }))).toBe(false)
    expect(bad((value) => ({ ...value, discovery: { ...value.discovery, extra: true } }))).toBe(
      false
    )
  })

  test('symlinks and the quarantine trash never become items', async () => {
    const machine = junkMachine()
    const derived = ((machine.get('Users') as FsNode).children as Map<string, FsNode>)
      .get('dev')!
      .children!.get('Library')!
      .children!.get('Developer')!
      .children!.get('Xcode')!
      .children!.get('DerivedData')!.children as Map<string, FsNode>
    derived.set('.adea-worktree-trash', dir({ 'wt-1-abc': dir() }))
    const { report } = await scanned(machine)
    expect(report.items.some((item) => item.label.includes('adea'))).toBe(false)
    expect(report.items.some((item) => item.label === 'link-not-followed')).toBe(false)
  })
})

describe('janitor worktree discovery', () => {
  const porcelain = [
    'worktree /Users/dev/projects/primary',
    'HEAD abc',
    'branch refs/heads/main',
    '',
    'worktree /Users/dev/elsewhere/feature',
    'branch refs/heads/feature',
    '',
    'worktree /Users/dev/elsewhere/scratch',
    'branch refs/heads/scratch',
    '',
    'worktree /Users/dev/elsewhere/pinned',
    'branch refs/heads/pinned',
    'locked',
    '',
    'worktree /Users/dev/elsewhere/stale',
    'branch refs/heads/stale',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n')

  test('unregistered worktrees are candidates: stale prunes, healthy trashes, locked never', () => {
    const candidates = janitorWorktreeCandidates({
      entries: parseWorktreePorcelain(porcelain),
      root: '/Users/dev/projects/primary',
      registeredRoots: ['/Users/dev/elsewhere/feature'],
      home: HOME,
    })
    // The registered root and the primary checkout never appear; the locked
    // worktree is the user's own pin and never appears either.
    expect(candidates.map((candidate) => candidate.canonicalPath).toSorted()).toEqual(
      ['/Users/dev/elsewhere/stale', '/Users/dev/elsewhere/scratch'].toSorted()
    )
    const stale = candidates.find((candidate) => candidate.disposal === 'prune')
    expect(stale?.canonicalPath).toBe('/Users/dev/elsewhere/stale')
    expect(stale?.branchLabel).toBe('stale')
    expect(stale?.prunableReason).toContain('non-existent')
    expect(stale?.pathLabel).toBe('~/elsewhere/stale')
    const healthy = candidates.find((candidate) => candidate.disposal === 'trash')
    expect(healthy?.canonicalPath).toBe('/Users/dev/elsewhere/scratch')
    expect(healthy?.branchLabel).toBe('scratch')
    expect(healthy?.prunableReason).toBeUndefined()
  })

  test('a worktree locked with a reason is pinned too, like the checkouts Adea prepares', () => {
    const [, prepared] = parseWorktreePorcelain(
      [
        'worktree /Users/dev/projects/primary',
        'branch refs/heads/main',
        '',
        'worktree /Users/dev/worktrees/.adea-prepared/a1',
        'detached',
        'locked adea-prepared',
        '',
      ].join('\n')
    )
    expect(prepared?.locked).toBe(true)
  })

  test('porcelain parsing never mistakes path text for attributes', () => {
    const hostile = parseWorktreePorcelain(
      [
        'worktree /tmp/repo',
        'branch refs/heads/main',
        '',
        'worktree /tmp/evil prunable bare locked detached',
        '',
      ].join('\n')
    )
    expect(hostile).toHaveLength(2)
    expect(hostile[1]?.path).toBe('/tmp/evil prunable bare locked detached')
    expect(hostile[1]?.prunable).toBeUndefined()
    expect(hostile[1]?.bare).toBe(false)
  })

  test('scan offers prune candidates under the configured roots', async () => {
    const { report } = await scanned(junkMachine(), {
      scanRoots: () => ['/Users/dev/projects/primary'],
      gitWorktreeList: (root: string) => (root === '/Users/dev/projects/primary' ? porcelain : ''),
    })
    const worktrees = report.items.filter((item) => item.section === 'worktree')
    // Only the stale entry lists: the healthy scratch checkout has no
    // directory on this machine, so the scan proves it away; a trash item is
    // never a nonexistent path.
    expect(worktrees).toHaveLength(1)
    expect(worktrees[0]?.disposal).toBe('prune')
    expect(worktrees[0]?.worktree?.registered).toBe(false)
  })

  test('scan lists a healthy unregistered worktree as a Trash item', async () => {
    const machine = junkMachine()
    const elsewhere = machine.get('Users')!.children!.get('dev')!.children!
    elsewhere.set('elsewhere', dir({ scratch: dir({ 'some-file': file(10), '.git': file(40) }) }))
    const { report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/projects/primary'],
      gitWorktreeList: (root: string) => (root === '/Users/dev/projects/primary' ? porcelain : ''),
    })
    const worktrees = report.items.filter((item) => item.section === 'worktree')
    expect(worktrees.map((item) => item.label).toSorted()).toEqual(['scratch', 'stale'])
    const scratch = worktrees.find((item) => item.label === 'scratch')
    expect(scratch?.disposal).toBe('trash')
    expect(scratch?.worktree?.registered).toBe(false)
    expect(scratch?.worktree?.prunableReason).toBeUndefined()
  })
})

describe('janitor measure: bounded, honest sizes', () => {
  test('sums subtree bytes without following symlinks or crossing kinds', async () => {
    const fs = fixtureFs(junkMachine())
    const outcome = await measureBytes(
      fs,
      `${roots.derived_data}/MyApp-abc123`,
      { deadlineMs: NOW + 1_000, maxEntries: 1_000, maxDepth: 12 },
      () => NOW
    )
    expect(outcome).toEqual({ state: 'measured', bytes: 4096 + 4096 + 500 })
  })

  test('a missing or symlinked root is unreadable, never zero', async () => {
    const fs = fixtureFs(junkMachine())
    expect(
      await measureBytes(
        fs,
        `${roots.derived_data}/gone`,
        { deadlineMs: NOW, maxEntries: 10, maxDepth: 4 },
        () => NOW
      )
    ).toEqual({ state: 'unreadable' })
  })

  test('an exhausted budget reports stale without a fabricated size', async () => {
    const fs = fixtureFs(junkMachine())
    const outcome = await measureBytes(
      fs,
      `${roots.derived_data}/MyApp-abc123`,
      { deadlineMs: NOW - 1, maxEntries: 1_000, maxDepth: 12 },
      () => NOW
    )
    expect(outcome.state).toBe('stale')
  })

  test('measure fills sizes and the fresh cache short-circuits', async () => {
    const { janitor, report } = await scanned(junkMachine())
    const target = report.items.find((item) => item.label === 'old-download.zip')
    expect(target?.state).toBe('discovered')
    const first = await janitor.measure([target!.id])
    expect(first.items[0]?.state).toBe('measured')
    expect(first.items[0]?.bytes).toBe('90000')
    expect(replyDecodes('dev.resources.janitorMeasure', first)).toBe(true)
    // Unknown ids read as absent.
    const unknown = await janitor.measure(['jn-does-not-exist'])
    expect(unknown.items).toHaveLength(0)
  })

  test('a scan that finishes during a measure keeps its own list', async () => {
    const machine = junkMachine()
    const home = machine.get('Users')!.children!.get('dev')!.children!
    home.set('code', dir({ wt: dir({ '.git': file(44) }) }))
    let listing = 'worktree /Users/dev/code/main\n\nworktree /Users/dev/code/wt\n'
    const asked = Promise.withResolvers<void>()
    const facts = Promise.withResolvers<{ changes: 'clean' }>()
    const { janitor, report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/code/main'],
      gitWorktreeList: () => listing,
      gitWorktreeFacts: () => {
        asked.resolve()
        return facts.promise
      },
    })
    const item = report.items.find((candidate) => candidate.section === 'worktree')!
    const measuring = janitor.measure([item.id])
    await asked.promise
    listing = 'worktree /Users/dev/code/main\n'
    const rescan = await janitor.scan()
    expect(rescan.items.some((candidate) => candidate.id === item.id)).toBe(false)
    facts.resolve({ changes: 'clean' })
    expect((await measuring).items).toEqual([])
    await expect(
      janitor.plan({ itemIds: [item.id], expectedGeneration: rescan.observationGeneration })
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('janitor plan/commit: explicit, proven, recoverable', () => {
  async function planned(machine = junkMachine()) {
    const { janitor, report } = await scanned(machine)
    const target = report.items.find((item) => item.label === 'MyApp-abc123')!
    await janitor.measure([target.id])
    const plan = await janitor.plan({
      itemIds: [target.id],
      expectedGeneration: report.observationGeneration,
    })
    return { janitor, report, target, plan }
  }

  test('plan refuses to exist before a scan, on a stale generation, or for an unknown id', async () => {
    const janitor = authority(junkMachine())
    await expect(janitor.plan({ itemIds: ['jn-x'], expectedGeneration: 1 })).rejects.toMatchObject({
      code: 'invalid_state',
    })
    const { janitor: scannedJanitor, report } = await scanned(junkMachine())
    await expect(
      scannedJanitor.plan({ itemIds: [report.items[0]!.id], expectedGeneration: 99 })
    ).rejects.toMatchObject({ code: 'stale_generation' })
    await expect(
      scannedJanitor.plan({
        itemIds: ['jn-unknown'],
        expectedGeneration: report.observationGeneration,
      })
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  test('the plan names its items, sums measured bytes, and carries a sha256 digest', async () => {
    const { plan } = await planned()
    expect(plan.items).toHaveLength(1)
    expect(plan.totalBytes).toBe(String(4096 + 4096 + 500))
    expect(plan.plan.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.plan.resource).toEqual({
      kind: 'janitor_plan',
      id: plan.plan.id,
      generation: plan.plan.resource.generation,
    })
    expect(replyDecodes('dev.resources.janitorPlan', plan)).toBe(true)
  })

  test('the commit moves junk into the Trash and never touches anything else', async () => {
    const machine = junkMachine()
    const { janitor, plan, target } = await planned(machine)
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes).toEqual([
      { itemId: target.id, outcome: 'trashed', detail: '~/.Trash/MyApp-abc123' },
    ])
    expect(replyDecodes('dev.resources.janitorCommit', result)).toBe(true)
    const derived = ((machine.get('Users') as FsNode).children as Map<string, FsNode>)
      .get('dev')!
      .children!.get('Library')!
      .children!.get('Developer')!
      .children!.get('Xcode')!
      .children!.get('DerivedData')!.children as Map<string, FsNode>
    const trash = ((machine.get('Users') as FsNode).children as Map<string, FsNode>)
      .get('dev')!
      .children!.get('.Trash')!.children as Map<string, FsNode>
    expect(derived.has('MyApp-abc123')).toBe(false)
    expect(trash.has('MyApp-abc123')).toBe(true)
  })

  test('a changed identity is skipped, not disposed', async () => {
    const machine = junkMachine()
    const { janitor, plan } = await planned(machine)
    // Replace the entry with a different directory before the commit.
    const derived = ((machine.get('Users') as FsNode).children as Map<string, FsNode>)
      .get('dev')!
      .children!.get('Library')!
      .children!.get('Developer')!
      .children!.get('Xcode')!
      .children!.get('DerivedData')!.children as Map<string, FsNode>
    derived.set('MyApp-abc123', dir({ replaced: file(1) }, NOW - 1))
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes[0]?.outcome).toBe('skipped')
    expect(derived.has('MyApp-abc123')).toBe(true)
  })

  test('the plan is single use and defends its binding and digest', async () => {
    const { janitor, plan } = await planned()
    await expect(
      janitor.commit(
        { planId: plan.plan.id, planDigest: plan.plan.digest },
        { ...plan.plan.resource, kind: 'process' }
      )
    ).rejects.toMatchObject({ code: 'identity_mismatch' })
    await expect(
      janitor.commit(
        { planId: plan.plan.id, planDigest: plan.plan.digest },
        { ...plan.plan.resource, generation: plan.plan.resource.generation + 1 }
      )
    ).rejects.toMatchObject({ code: 'stale_generation' })
    await expect(
      janitor.commit({ planId: plan.plan.id, planDigest: `${'0'.repeat(64)}` }, plan.plan.resource)
    ).rejects.toMatchObject({ code: 'invalid_state' })
    const first = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(first.outcomes[0]?.outcome).toBe('trashed')
    await expect(
      janitor.commit({ planId: plan.plan.id, planDigest: plan.plan.digest }, plan.plan.resource)
    ).rejects.toMatchObject({ code: 'plan_stale' })
  })

  test('a rescan makes an earlier plan stale', async () => {
    const { janitor, plan } = await planned()
    await janitor.scan()
    await expect(
      janitor.commit({ planId: plan.plan.id, planDigest: plan.plan.digest }, plan.plan.resource)
    ).rejects.toMatchObject({ code: 'stale_generation' })
  })

  test('emptying the Trash is permanent and only reaches Trash entries', async () => {
    const machine = junkMachine()
    const { janitor, report } = await scanned(machine)
    const entry = report.items.find((item) => item.label === 'old-download.zip')!
    const plan = await janitor.plan({
      itemIds: [entry.id],
      expectedGeneration: report.observationGeneration,
    })
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes).toEqual([{ itemId: entry.id, outcome: 'emptied' }])
    const trash = ((machine.get('Users') as FsNode).children as Map<string, FsNode>)
      .get('dev')!
      .children!.get('.Trash')!.children as Map<string, FsNode>
    expect(trash.has('old-download.zip')).toBe(false)
  })

  test('a quick clean removes caches and logs for good, and nothing else', async () => {
    const machine = junkMachine()
    const { janitor, report } = await scanned(machine)
    const cache = report.items.find((item) => item.label === 'com.apple.Safari')!
    const log = report.items.find((item) => item.section === 'logs')!
    const plan = await janitor.plan({
      itemIds: [cache.id, log.id],
      expectedGeneration: report.observationGeneration,
      quickClean: true,
    })
    expect(plan.plan.steps.map((step) => step.kind)).toEqual(['delete', 'delete'])
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes).toEqual([
      { itemId: cache.id, outcome: 'deleted' },
      { itemId: log.id, outcome: 'deleted' },
    ])
    const home = ((machine.get('Users') as FsNode).children as Map<string, FsNode>).get('dev')!
    const library = home.children!.get('Library')!.children as Map<string, FsNode>
    expect(library.get('Caches')!.children!.has('com.apple.Safari')).toBe(false)
    // Removed for good: nothing landed in the Trash.
    expect([...(home.children!.get('.Trash')!.children as Map<string, FsNode>).keys()]).toEqual([
      'old-download.zip',
      'moved-project',
    ])
  })

  test('a quick clean refuses anything that is not rebuildable junk', async () => {
    const { janitor, report } = await scanned(junkMachine())
    const trashEntry = report.items.find((item) => item.label === 'old-download.zip')!
    await expect(
      janitor.plan({
        itemIds: [trashEntry.id],
        expectedGeneration: report.observationGeneration,
        quickClean: true,
      })
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })

  test('a quick clean plan binds its mode in the digest', async () => {
    const { janitor, report } = await scanned(junkMachine())
    const cache = report.items.find((item) => item.label === 'com.apple.Safari')!
    const quick = await janitor.plan({
      itemIds: [cache.id],
      expectedGeneration: report.observationGeneration,
      quickClean: true,
    })
    const trash = await janitor.plan({
      itemIds: [cache.id],
      expectedGeneration: report.observationGeneration,
    })
    expect(quick.plan.digest).not.toBe(trash.plan.digest)
  })

  test('a Trash removal that fails after it starts reports failed, not emptied', async () => {
    const machine = junkMachine()
    // The real removal runs off the event loop and settles later.
    const fs: JanitorFs = {
      ...fixtureFs(machine),
      removeRecursive: () => Promise.reject(new Error('EBUSY')),
    }
    const { janitor, report } = await scanned(machine, { fs })
    const entry = report.items.find((item) => item.label === 'old-download.zip')!
    const plan = await janitor.plan({
      itemIds: [entry.id],
      expectedGeneration: report.observationGeneration,
    })
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes).toEqual([
      expect.objectContaining({ itemId: entry.id, outcome: 'failed' }),
    ])
  })

  test('prune runs only while the worktree directory stays gone', async () => {
    const machine = junkMachine()
    const dev = ((machine.get('Users') as FsNode).children as Map<string, FsNode>).get('dev')!
    dev.children!.set('elsewhere', dir())
    const porcelain = [
      'worktree /Users/dev/projects/primary',
      'branch refs/heads/main',
      '',
      'worktree /Users/dev/elsewhere/stale',
      'branch refs/heads/stale',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
    const pruned: string[] = []
    const { janitor, report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/projects/primary'],
      gitWorktreeList: () => porcelain,
      gitWorktreePrune: (root: string) => {
        pruned.push(root)
      },
    })
    const item = report.items.find((entry) => entry.section === 'worktree')!
    const plan = await janitor.plan({
      itemIds: [item.id],
      expectedGeneration: report.observationGeneration,
    })
    // The directory reappeared: the prune is refused.
    const elsewhere = dev.children!.get('elsewhere')!.children as Map<string, FsNode>
    elsewhere.set('stale', dir())
    const refused = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(refused.outcomes[0]?.outcome).toBe('skipped')
    expect(pruned).toEqual([])
    // Gone again: the prune runs against the repository root.
    elsewhere.delete('stale')
    const plan2 = await janitor.plan({
      itemIds: [item.id],
      expectedGeneration: report.observationGeneration,
    })
    const done = (await janitor.commit(
      { planId: plan2.plan.id, planDigest: plan2.plan.digest },
      plan2.plan.resource
    )) as JanitorCommitResult
    expect(done.outcomes[0]?.outcome).toBe('pruned')
    expect(pruned).toEqual(['/Users/dev/projects/primary'])
  })

  test('a worktree in a folder that may not be opened is not taken for a deleted one', async () => {
    const machine = junkMachine()
    const dev = machine.get('Users')!.children!.get('dev')!
    dev.children!.set('closed', dir())
    const porcelain = [
      'worktree /Users/dev/projects/primary',
      'branch refs/heads/main',
      '',
      'worktree /Users/dev/closed/work',
      'branch refs/heads/work',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
    const files = fixtureFs(machine)
    let open = true
    const pruned: string[] = []
    const { janitor, report } = await scanned(machine, {
      fs: {
        ...files,
        readdir: (path) => {
          if (path === '/Users/dev/closed' && !open) throw new Error('EACCES')
          return files.readdir(path)
        },
      },
      scanRoots: () => ['/Users/dev/projects/primary'],
      gitWorktreeList: () => porcelain,
      gitWorktreePrune: (root: string) => {
        pruned.push(root)
      },
    })
    const item = report.items.find((entry) => entry.section === 'worktree')!
    const plan = await janitor.plan({
      itemIds: [item.id],
      expectedGeneration: report.observationGeneration,
    })
    open = false
    const refused = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(refused.outcomes[0]).toMatchObject({ outcome: 'skipped' })
    expect(pruned).toEqual([])
    const rescan = await janitor.scan()
    expect(rescan.items.some((entry) => entry.section === 'worktree')).toBe(false)
  })

  test('a failed Trash move leaves the item in place and reports the failure', async () => {
    const machine = junkMachine()
    // A cross-device rename cannot move: the item fails and stays in place.
    const inner = fixtureFs(machine)
    const janitor = authority(machine, {
      fs: {
        ...inner,
        rename() {
          throw new Error('EXDEV: cross-device link not permitted')
        },
      },
    })
    const report = await janitor.scan()
    const target = report.items.find((item) => item.label === 'MyApp-abc123')!
    await janitor.measure([target.id])
    const plan = await janitor.plan({
      itemIds: [target.id],
      expectedGeneration: report.observationGeneration,
    })
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes[0]?.outcome).toBe('failed')
    const derived = ((machine.get('Users') as FsNode).children as Map<string, FsNode>)
      .get('dev')!
      .children!.get('Library')!
      .children!.get('Developer')!
      .children!.get('Xcode')!
      .children!.get('DerivedData')!.children as Map<string, FsNode>
    expect(derived.has('MyApp-abc123')).toBe(true)
  })

  test('destination naming deduplicates without overwriting', () => {
    expect(trashDestinationName(['a', 'b'], 'a')).toBe('a-2')
    expect(trashDestinationName(['a', 'a-2'], 'a')).toBe('a-3')
    expect(trashDestinationName([], 'a')).toBe('a')
    // One name on a Mac disk: a rename onto it would replace the other file.
    expect(trashDestinationName(['report.txt'], 'Report.txt')).toBe('Report.txt-2')
    expect(trashDestinationName(['cafe\u0301'], 'caf\u00e9')).toBe('caf\u00e9-2')
  })

  test('the plan digest binds identities and disposal', () => {
    const facts = [
      { id: 'jn-a', disposal: 'trash' as const, identity: { device: '1', inode: '2' } },
      { id: 'jn-b', disposal: 'trash_empty' as const, identity: { device: '1', inode: '3' } },
    ]
    const reordered = facts.toReversed()
    expect(janitorPlanDigest(facts, 4)).toBe(janitorPlanDigest(reordered, 4))
    expect(janitorPlanDigest(facts, 4)).not.toBe(janitorPlanDigest(facts, 5))
    expect(
      janitorPlanDigest([{ ...facts[0]!, identity: { device: '1', inode: '9' } }], 4)
    ).not.toBe(janitorPlanDigest([facts[0]!], 4))
  })

  test('display paths abbreviate only the configured home', () => {
    expect(janitorPathLabel(HOME, `${HOME}/x/y`)).toBe('~/x/y')
    expect(janitorPathLabel(HOME, '/Elsewhere/x')).toBe('/Elsewhere/x')
  })
})

describe('janitor home-wide discovery', () => {
  const entry = (kind: 'dir' | 'file'): JanitorFsEntry => ({
    isDirectory: kind === 'dir',
    isFile: kind === 'file',
    isSymbolicLink: false,
    identity: { device: 'd', inode: 'i' },
    bytes: 1,
    mtimeMs: NOW - 5_000,
  })

  /** A scripted tree: directories map to their child names; `files` carry text. */
  function scripted(dirs: Record<string, readonly string[]>, files: Record<string, string> = {}) {
    const fs: JanitorFs = {
      lstat: (path) => (path in dirs ? entry('dir') : path in files ? entry('file') : undefined),
      readdir: (path) => dirs[path] ?? [],
      rename() {},
      removeRecursive() {},
      readText: (path) => files[path],
    }
    return fs
  }
  const limits = { maxDepth: 4, maxEntries: 1000, maxRepositories: 50, deadlineMs: NOW + 5_000 }

  test('a linked worktree names its main repository; submodules and junk read as absent', () => {
    expect(mainRepositoryOfGitFile('gitdir: /Users/dev/code/app/.git/worktrees/fix-1\n')).toBe(
      '/Users/dev/code/app'
    )
    expect(
      mainRepositoryOfGitFile('gitdir: /Users/dev/code/app/.git/modules/sub\n')
    ).toBeUndefined()
    expect(mainRepositoryOfGitFile('gitdir: relative/.git/worktrees/x')).toBeUndefined()
    expect(mainRepositoryOfGitFile('not a pointer')).toBeUndefined()
  })

  test('finds repositories at depth, resolves worktree pointers, and skips protected folders', async () => {
    const fs = scripted(
      {
        [HOME]: ['Developer', 'Documents', '.cache', '.codex', 'Library'],
        [`${HOME}/Developer`]: ['app', 'nested'],
        [`${HOME}/Developer/app`]: [],
        [`${HOME}/Developer/app/.git`]: [],
        [`${HOME}/Developer/nested`]: ['org'],
        [`${HOME}/Developer/nested/org`]: ['lib'],
        [`${HOME}/Developer/nested/org/lib`]: [],
        [`${HOME}/Developer/nested/org/lib/.git`]: [],
        [`${HOME}/Documents`]: ['hidden-repo'],
        [`${HOME}/Documents/hidden-repo`]: [],
        [`${HOME}/Documents/hidden-repo/.git`]: [],
        [`${HOME}/.cache`]: ['tool'],
        [`${HOME}/.cache/tool`]: [],
        [`${HOME}/.cache/tool/.git`]: [],
        [`${HOME}/.codex`]: ['worktrees'],
        [`${HOME}/.codex/worktrees`]: ['abc'],
        [`${HOME}/.codex/worktrees/abc`]: ['app'],
        [`${HOME}/.codex/worktrees/abc/app`]: [],
        [`${HOME}/Library`]: [],
        // The main repository of the agent worktree lives outside the search.
        [`/srv/elsewhere/orphan`]: [],
        [`/srv/elsewhere/orphan/.git`]: [],
      },
      {
        [`${HOME}/.codex/worktrees/abc/app/.git`]:
          'gitdir: /srv/elsewhere/orphan/.git/worktrees/abc\n',
      }
    )
    const found = await discoverRepositoryRoots(fs, HOME, [HOME], limits, () => NOW)
    expect(found.truncated).toBe(false)
    expect(found.repositories).toEqual([
      `${HOME}/Developer/app`,
      `${HOME}/Developer/nested/org/lib`,
      '/srv/elsewhere/orphan',
    ])
  })

  test('the search reports truncation when a bound stops it', async () => {
    const fs = scripted({
      [HOME]: ['a', 'b'],
      [`${HOME}/a`]: ['x'],
      [`${HOME}/b`]: [],
    })
    expect(
      (await discoverRepositoryRoots(fs, HOME, [HOME], { ...limits, maxEntries: 1 }, () => NOW))
        .truncated
    ).toBe(true)
    expect(
      (await discoverRepositoryRoots(fs, HOME, [HOME], limits, () => NOW + 10_000)).truncated
    ).toBe(true)
  })

  test('a worktree path is never the home, its ancestor, Library, or the Trash', () => {
    for (const bad of [
      HOME,
      '/Users',
      '/',
      `${HOME}/Library`,
      `${HOME}/Library/Caches/x`,
      `${HOME}/.Trash/old`,
      `${HOME}/code/../Documents`,
      'relative/path',
    ]) {
      expect(worktreePathAllowed(HOME, bad)).toBe(false)
    }
    expect(worktreePathAllowed(HOME, `${HOME}/Developer/.worktrees/x`)).toBe(true)
    expect(worktreePathAllowed(HOME, '/Volumes/Work/wt')).toBe(true)
  })

  test('only a directory carrying a .git pointer file is offered as a Trash worktree', async () => {
    const machine = junkMachine()
    const dev = machine.get('Users')!.children!.get('dev')!.children!
    dev.set('elsewhere', dir({ scratch: dir({ 'some-file': file(10) }) }))
    const text = [
      'worktree /Users/dev/projects/primary',
      'branch refs/heads/main',
      '',
      'worktree /Users/dev/elsewhere/scratch',
      'branch refs/heads/scratch',
      '',
    ].join('\n')
    const { report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/projects/primary'],
      gitWorktreeList: () => text,
    })
    // No `.git` pointer: whatever Git lists there is not a worktree checkout.
    expect(report.items.filter((item) => item.section === 'worktree')).toHaveLength(0)
  })

  test('a checkout Adea registered is never junk, nor is a folder that holds one', async () => {
    const old = NOW - 10 * 86_400_000
    const machine = junkMachine()
    machine.set(
      'tmp-root',
      dir({
        'agent-checkout': dir({ 'a.txt': file(1) }, old),
        holder: dir({ nested: dir({ 'b.txt': file(2) }, old) }, old),
        leftovers: dir({ 'c.txt': file(3, old) }, old),
      })
    )
    const { report } = await scanned(machine, {
      tmpRoot: '/tmp-root',
      registeredRoots: () => ['/tmp-root/agent-checkout', '/tmp-root/holder/nested'],
    })
    const temp = report.items.filter((item) => item.section === 'temp')
    expect(temp.map((item) => item.label)).toEqual(['leftovers'])
  })

  test('temp entries a program still uses, mounted disks and checkouts are not offered', async () => {
    const old = NOW - 10 * 86_400_000
    const mounted = dir({ 'photo.jpg': file(4, old) }, old)
    mounted.identity.device = 'usb'
    const machine = junkMachine()
    machine.set(
      'tmp-root',
      dir({
        leftovers: dir({ 'c.txt': file(3, old) }, old),
        // The folder is old; the log inside is written right now.
        server: dir({ logs: dir({ 'out.log': file(5) }, old) }, old),
        'tmux-501': dir({ default: { ...file(6, old), kind: 'socket' } }, old),
        'mysql.sock': { ...file(7, old), kind: 'socket' },
        usb: mounted,
        holder: dir({ usb: mounted }, old),
        clone: dir({ app: dir({ '.git': dir({}, old) }, old) }, old),
      })
    )
    const { report } = await scanned(machine, { tmpRoot: '/tmp-root' })
    const temp = report.items.filter((item) => item.section === 'temp')
    expect(temp.map((item) => item.label)).toEqual(['leftovers'])
  })

  test('a disk mounted inside a cache folder is not offered', async () => {
    const machine = junkMachine()
    const home = machine.get('Users')!.children!.get('dev')!.children!
    const mounted = () => {
      const disk = dir({ 'photo.jpg': file(4) })
      disk.identity.device = 'usb'
      return disk
    }
    home.set('.cache', dir({ remote: mounted(), tool: dir({ blob: file(8) }) }))
    home.get('Library')!.children!.get('Caches')!.children!.set('remote', mounted())
    const { report } = await scanned(machine)
    const paths = report.items.map((item) => item.pathLabel)
    expect(paths).toContain('~/.cache/tool')
    expect(paths.filter((path) => path.endsWith('/remote'))).toEqual([])
  })

  test('a temp folder written to after the scan is skipped, not deleted', async () => {
    const old = NOW - 10 * 86_400_000
    const machine = junkMachine()
    const inner = dir({ 'c.txt': file(3, old) }, old)
    machine.set('tmp-root', dir({ leftovers: dir({ inner }, old) }))
    const { janitor, report } = await scanned(machine, { tmpRoot: '/tmp-root' })
    const item = report.items.find((candidate) => candidate.section === 'temp')!
    const plan = await janitor.plan({
      itemIds: [item.id],
      expectedGeneration: report.observationGeneration,
      quickClean: true,
    })
    inner.children!.set('c.txt', file(3))
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes).toEqual([
      { itemId: item.id, outcome: 'skipped', detail: 'used since the scan' },
    ])
    expect(machine.get('tmp-root')!.children!.has('leftovers')).toBe(true)
  })

  test('a worktree is not offered while it holds a registered one or is one in other letter case', async () => {
    const machine = junkMachine()
    const home = machine.get('Users')!.children!.get('dev')!.children!
    const same = dir({ '.git': file(41), same: file(1) })
    home.set(
      'code',
      dir({
        outer: dir({ '.git': file(42), '.worktrees': dir({ inner: dir({ '.git': file(43) }) }) }),
        // One folder under two spellings, as on a case-insensitive disk.
        Feature: same,
        feature: same,
        free: dir({ '.git': file(44), 'x.txt': file(5) }),
      })
    )
    const { report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/code/main'],
      registeredRoots: () => ['/Users/dev/code/outer/.worktrees/inner', '/Users/dev/code/Feature'],
      gitWorktreeList: () =>
        ['main', 'outer', 'feature', 'free']
          .map((name) => `worktree /Users/dev/code/${name}\nbranch refs/heads/${name}\n`)
          .join('\n'),
    })
    const worktrees = report.items.filter((item) => item.section === 'worktree')
    expect(worktrees.map((item) => item.label)).toEqual(['free'])
  })

  test('a worktree Adea started using after the scan is skipped', async () => {
    const machine = junkMachine()
    const home = machine.get('Users')!.children!.get('dev')!.children!
    home.set('code', dir({ wt: dir({ '.git': file(44) }) }))
    const registered: string[] = []
    const { janitor, report } = await scanned(machine, {
      scanRoots: () => ['/Users/dev/code/main'],
      registeredRoots: () => registered,
      gitWorktreeList: () =>
        'worktree /Users/dev/code/main\n\nworktree /Users/dev/code/wt\nbranch refs/heads/wt\n',
      gitWorktreeLock: () => undefined,
      gitWorktreeRepair: () => undefined,
    })
    const item = report.items.find((candidate) => candidate.section === 'worktree')!
    const plan = await janitor.plan({
      itemIds: [item.id],
      expectedGeneration: report.observationGeneration,
    })
    registered.push('/Users/dev/code/wt')
    const result = await janitor.commit(
      { planId: plan.plan.id, planDigest: plan.plan.digest },
      plan.plan.resource
    )
    expect(result.outcomes).toEqual([
      { itemId: item.id, outcome: 'skipped', detail: 'ADEA uses this checkout' },
    ])
    expect(home.get('code')!.children!.has('wt')).toBe(true)
  })

  test('extra roots are fixed paths and shared temp skips system and recent entries', () => {
    const extras = janitorExtraRoots(HOME, '/tmp-root')
    expect(extras.every((extra) => extra.root.startsWith(HOME) || extra.root === '/tmp-root')).toBe(
      true
    )
    const temp = extras.find((extra) => extra.section === 'temp')
    expect(temp?.minAgeMs).toBeGreaterThanOrEqual(86_400_000)
    expect(temp?.skipPrefixes).toContain('com.apple.')
  })

  test('worktree Trash preserves Git metadata and never auto-prunes', async () => {
    async function run(otherStale: boolean, failure?: string) {
      const machine = junkMachine()
      const dev = machine.get('Users')!.children!.get('dev')!.children!
      dev.set('elsewhere', dir({ scratch: dir({ '.git': file(40) }) }))
      const fs = fixtureFs(machine)
      const header = ['worktree /Users/dev/projects/primary', 'branch refs/heads/main', '']
      const scratch = ['worktree /Users/dev/elsewhere/scratch', 'branch refs/heads/scratch', '']
      const offline = [
        'worktree /Volumes/Offline/wt',
        'branch refs/heads/offline',
        'prunable gitdir file points to non-existent location',
        '',
      ]
      const calls: string[] = []
      let lockOwner: string | undefined
      const { janitor, report } = await scanned(machine, {
        fs: {
          ...fs,
          rename(from: string, to: string) {
            calls.push('rename')
            if (failure === 'lock replaced') {
              // Another Git user unlocked our lock and installed their own
              // before the rename failed. Git unlock has no owner token.
              lockOwner = 'other'
              throw new Error('EXDEV')
            }
            if (failure === 'rename') throw new Error('EXDEV')
            fs.rename(from, to)
            if (failure === 'changed after move') {
              dev.get('.Trash')!.children!.set(to.slice(to.lastIndexOf('/') + 1), dir())
            }
            if (failure === 'uncertain rename') throw new Error('outcome uncertain')
          },
        },
        scanRoots: () => ['/Users/dev/projects/primary'],
        gitWorktreeList: () => [...header, ...scratch, ...(otherStale ? offline : [])].join('\n'),
        gitWorktreePrune: () => {
          calls.push('prune')
        },
        gitWorktreeLock:
          failure === 'unavailable'
            ? undefined
            : () => {
                calls.push('lock')
                if (failure === 'lock') throw new Error('already locked')
                lockOwner = 'janitor'
                if (failure === 'changed') {
                  dev
                    .get('elsewhere')!
                    .children!.set('scratch', dir({ '.git': file(40), replaced: file(1) }))
                }
                if (failure === 'collision') {
                  dev.get('.Trash')!.children!.set('primary-scratch', dir())
                }
              },
        gitWorktreeRepair: () => {
          calls.push('repair')
          if (failure === 'repair') throw new Error('repair failed')
        },
      })
      const item = report.items.find((candidate) => candidate.section === 'worktree')!
      const planned = await janitor.plan({
        itemIds: [item.id],
        expectedGeneration: report.observationGeneration,
      })
      const result = await janitor.commit(
        { planId: planned.plan.id, planDigest: planned.plan.digest },
        planned.plan.resource
      )
      return { outcome: result.outcomes[0], calls, fs, lockOwner }
    }
    for (const otherStale of [false, true]) {
      const done = await run(otherStale)
      expect(done.outcome?.outcome).toBe('trashed')
      expect(done.outcome?.detail).toContain('Git recovery lock retained')
      expect(done.calls).toEqual(['lock', 'rename', 'repair'])
    }
    // A newly added user lock or an unavailable protection seam must leave
    // the checkout alone; neither path owns a lock it can release.
    for (const failure of ['unavailable', 'lock']) {
      const refused = await run(false, failure)
      expect(refused.outcome?.outcome).toBe('failed')
      expect(refused.calls).toEqual(failure === 'lock' ? ['lock'] : [])
      expect(refused.fs.lstat('/Users/dev/elsewhere/scratch')).toBeDefined()
      if (failure === 'lock') expect(refused.outcome?.detail).toContain('a lock may remain')
    }
    const changed = await run(false, 'changed')
    expect(changed.outcome?.outcome).toBe('skipped')
    expect(changed.calls).toEqual(['lock'])
    expect(changed.outcome?.detail).toContain('Git recovery lock may remain')

    const collision = await run(false, 'collision')
    expect(collision.outcome?.outcome).toBe('trashed')
    expect(collision.calls).toEqual(['lock', 'rename', 'repair'])
    expect(collision.fs.readdir('/Users/dev/.Trash/primary-scratch')).toEqual([])
    expect(collision.outcome?.detail).not.toBe(
      '~/.Trash/primary-scratch · Git recovery lock retained'
    )

    const failed = await run(false, 'rename')
    expect(failed.outcome?.outcome).toBe('failed')
    expect(failed.calls).toEqual(['lock', 'rename'])
    expect(failed.outcome?.detail).toContain('Git recovery lock may remain')
    expect(failed.fs.lstat('/Users/dev/elsewhere/scratch')).toBeDefined()

    const replaced = await run(false, 'lock replaced')
    expect(replaced.outcome?.outcome).toBe('failed')
    expect(replaced.lockOwner).toBe('other')
    expect(replaced.calls).toEqual(['lock', 'rename'])

    const uncertain = await run(false, 'uncertain rename')
    expect(uncertain.outcome?.outcome).toBe('failed')
    expect(uncertain.calls).toEqual(['lock', 'rename'])
    expect(uncertain.outcome?.detail).toContain('Git recovery lock may remain')

    const movedChanged = await run(false, 'changed after move')
    expect(movedChanged.outcome?.outcome).toBe('failed')
    expect(movedChanged.calls).toEqual(['lock', 'rename'])
    expect(movedChanged.outcome?.detail).toContain('Git recovery lock may remain')

    const repairFailed = await run(false, 'repair')
    expect(repairFailed.outcome?.outcome).toBe('trashed')
    expect(repairFailed.calls).toEqual(['lock', 'rename', 'repair'])
    expect(repairFailed.outcome?.detail).toContain('Git links need repair')
  })
})

describe('janitor stale artifacts and search folders', () => {
  const DAY = 86_400_000
  const at = (kind: 'dir' | 'file', agoDays: number): JanitorFsEntry => ({
    isDirectory: kind === 'dir',
    isFile: kind === 'file',
    isSymbolicLink: false,
    identity: { device: 'd', inode: `i-${agoDays}-${kind}` },
    bytes: 1,
    mtimeMs: NOW - agoDays * DAY,
  })
  /** project root with a .git dir; entries are `path -> [kind, days since change]`. */
  function project(
    entries: Record<string, readonly ['dir' | 'file', number]>,
    children: Record<string, string[]> = {}
  ) {
    const fs: JanitorFs = {
      lstat: (path) => {
        const found = entries[path]
        return found ? at(found[0], found[1]) : undefined
      },
      readdir: (path) => children[path] ?? [],
      rename() {},
      removeRecursive() {},
      readText: () => undefined,
    }
    return fs
  }
  const root = '/Users/dev/code/app'

  test('a project untouched for a month offers its old artifacts, monorepo children included', () => {
    const fs = project(
      {
        [`${root}/.git`]: ['dir', 90],
        [`${root}/.git/index`]: ['file', 60],
        [`${root}/.git/HEAD`]: ['file', 70],
        [root]: ['dir', 65],
        [`${root}/node_modules`]: ['dir', 80],
        [`${root}/dist`]: ['dir', 10], // changed recently: in use.
        [`${root}/apps`]: ['dir', 90],
        [`${root}/apps/web/node_modules`]: ['dir', 75],
      },
      { [`${root}/apps`]: ['web', '.hidden'] }
    )
    const found = staleArtifactCandidates(fs, root, () => NOW)
    expect(found.map((item) => item.relativePath)).toEqual([
      'node_modules',
      'apps/web/node_modules',
    ])
    // Last used is the newer of the folder and the project, never the folder alone.
    expect(Math.round((NOW - (found[0]?.lastUsedMs ?? 0)) / DAY)).toBe(60)
  })

  test('an active project, an unreadable one, or a symlinked folder offers nothing', () => {
    const active = project({
      [`${root}/.git`]: ['dir', 1],
      [`${root}/.git/index`]: ['file', 2],
      [`${root}/node_modules`]: ['dir', 200],
    })
    expect(staleArtifactCandidates(active, root, () => NOW)).toEqual([])
    const unreadable = project({ [`${root}/node_modules`]: ['dir', 200] })
    expect(projectActivityMs(unreadable, root)).toBeUndefined()
    expect(staleArtifactCandidates(unreadable, root, () => NOW)).toEqual([])
    const linked: JanitorFs = {
      ...project({ [`${root}/.git`]: ['dir', 90], [`${root}/.git/index`]: ['file', 90] }),
      lstat: (path) =>
        path === `${root}/node_modules`
          ? { ...at('dir', 90), isSymbolicLink: true }
          : path === `${root}/.git`
            ? at('dir', 90)
            : path === `${root}/.git/index`
              ? at('file', 90)
              : undefined,
    }
    expect(staleArtifactCandidates(linked, root, () => NOW)).toEqual([])
    expect(STALE_ARTIFACT_MS).toBe(30 * DAY)
  })

  test('search folders are stored home-abbreviated, bounded, deduplicated, and never unsafe', () => {
    const stored = normalizeSearchFolders(
      [
        '~/Work',
        '/Users/dev/Work/', // same folder, spelled absolute
        '/Volumes/Data/code',
        '../escape',
        '/Users/dev/../other',
        'relative/path',
        '/',
        '/Users', // an ancestor of the home
        '/Volumes', // a single top-level folder
        '~',
        42,
        'a\0b',
      ],
      HOME
    )
    expect(stored).toEqual(['~/Work', '/Volumes/Data/code', '~'])
    expect(normalizeSearchFolders('nope', HOME)).toEqual([])
    expect(
      normalizeSearchFolders(
        Array.from({ length: 40 }, (_, index) => `~/folder-${index}`),
        HOME
      )
    ).toHaveLength(16)
    expect(expandSearchFolders(stored, HOME)).toEqual([
      '/Users/dev/Work',
      '/Volumes/Data/code',
      '/Users/dev',
    ])
  })

  test('the new section and the folder preference decode; a malformed list fails closed', async () => {
    const { report } = await scanned(junkMachine())
    const item = { ...report.items[0]!, id: 'jn-ba', section: 'build_artifacts' }
    expect(replyDecodes('dev.resources.janitorScan', { ...report, items: [item] })).toBe(true)
    const prefs = {
      coverage: 'machine',
      includeAutomationApps: true,
      recognizedHarnesses: ['Codex'],
      portRange: { from: 1024, to: 65_535 },
      alerts: {
        residentBytesAbove: '1073741824',
        growthBytes: '104857600',
        growthWindowSeconds: 600,
        notify: 'badge',
        snoozeSeconds: 3600,
      },
      cleanup: {
        mode: 'ask',
        serverIdleSeconds: 14_400,
        suggestMergedWorktreesAfterSeconds: 259_200,
        quarantineRetentionSeconds: 604_800,
        retainedDataRetentionSeconds: 1_209_600,
      },
      protectedExecutables: ['postgres'],
      sampling: { visibleSeconds: 2, backgroundSeconds: 60 },
      version: 1,
      updatedAt: '2026-11-03T00:00:00.000Z',
    }
    expect(replyDecodes('dev.resources.preferences', prefs)).toBe(true)
    expect(
      replyDecodes('dev.resources.preferences', { ...prefs, janitorSearchFolders: ['~/Work'] })
    ).toBe(true)
    expect(() =>
      replyDecodes('dev.resources.preferences', { ...prefs, janitorSearchFolders: [7] })
    ).toThrow()
  })
})

describe('janitor responsiveness: phased, cooperative, cancellable', () => {
  const PORCELAIN = [
    `worktree ${HOME}/Developer/app`,
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    `worktree ${HOME}/Developer/wt/feature`,
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feature',
    '',
  ].join('\n')

  function repoMachine(): Map<string, FsNode> {
    const machine = junkMachine()
    const developer = dir({
      app: dir({ '.git': dir() }),
      wt: dir({ feature: dir({ '.git': file(30) }) }),
    })
    machine.get('Users')?.children?.get('dev')?.children?.set('Developer', developer)
    return machine
  }

  function deferred() {
    let release: () => void = () => {}
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { promise, release }
  }

  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

  test('the request carries an optional, closed phase', () => {
    const decoder = devOperationDecoders['dev.resources.janitorScan']
    expect(() => decoder.request({})).not.toThrow()
    for (const phase of ['all', 'junk', 'repositories', 'stop']) {
      expect(() => decoder.request({ phase })).not.toThrow()
    }
    expect(() => decoder.request({ phase: 'everything' })).toThrow()
  })

  test('the junk phase answers alone; repositories stream in on the same generation', async () => {
    const janitor = authority(repoMachine(), {
      searchRoots: () => [HOME],
      gitWorktreeList: async () => PORCELAIN,
    })
    const first = await janitor.scan('junk')
    expect(first.items.some((item) => item.section === 'worktree')).toBe(false)
    expect(first.items.length).toBeGreaterThan(0)
    expect(first.discovery).toBeUndefined()

    // A plan made from the first results survives the repository phase.
    const junk = first.items.find((item) => item.label === 'old-download.zip')
    expect(junk).toBeDefined()
    const planned = await janitor.plan({
      itemIds: [(junk as { id: string }).id],
      expectedGeneration: first.observationGeneration,
    })

    const second = await janitor.scan('repositories')
    expect(second.observationGeneration).toBe(first.observationGeneration)
    expect(second.items.filter((item) => item.section === 'worktree')).toHaveLength(1)
    expect(second.items.length).toBeGreaterThan(first.items.length)
    expect(second.discovery).toEqual({ repositoriesChecked: 1, truncated: false })
    expect(replyDecodes('dev.resources.janitorScan', second)).toBe(true)

    const done = await janitor.commit(
      { planId: planned.plan.id, planDigest: planned.plan.digest },
      { kind: 'janitor_plan', id: planned.plan.id, generation: first.observationGeneration }
    )
    expect(done.outcomes.map((outcome) => outcome.outcome)).toEqual(['emptied'])
  })

  test('a repositories request with no junk scan yet runs the whole scan', async () => {
    const janitor = authority(repoMachine(), {
      searchRoots: () => [HOME],
      gitWorktreeList: async () => PORCELAIN,
    })
    const report = await janitor.scan('repositories')
    expect(report.items.some((item) => item.section === 'worktree')).toBe(true)
    expect(report.items.some((item) => item.label === 'old-download.zip')).toBe(true)
  })

  test('a newer scan supersedes a repository search still running', async () => {
    const gate = deferred()
    const janitor = authority(repoMachine(), {
      searchRoots: () => [HOME],
      gitWorktreeList: async () => {
        await gate.promise
        return PORCELAIN
      },
    })
    await janitor.scan('junk')
    const stale = janitor.scan('repositories')
    await tick()
    const fresh = await janitor.scan('junk')
    gate.release()
    const late = await stale
    // The superseded search applied nothing: the sheet never sees worktrees
    // from a scan the owner has already replaced.
    expect(late.items.some((item) => item.section === 'worktree')).toBe(false)
    expect(late.observationGeneration).toBe(fresh.observationGeneration)
  })

  test('stop ends the search, keeps what it found, and says the list is partial', async () => {
    const gate = deferred()
    const janitor = authority(repoMachine(), {
      searchRoots: () => [HOME],
      gitWorktreeList: async () => {
        await gate.promise
        return PORCELAIN
      },
    })
    await janitor.scan('junk')
    const running = janitor.scan('repositories')
    await tick()
    const stopping = janitor.scan('stop')
    gate.release()
    const stopped = await stopping
    const settled = await running
    expect(settled.discovery?.truncated).toBe(true)
    expect(settled.items.some((item) => item.section === 'worktree')).toBe(true)
    expect(stopped.items.length).toBeGreaterThan(0)
    // Stopping with nothing running is a plain read of the current state.
    expect((await janitor.scan('stop')).items).toHaveLength(settled.items.length)
  })

  test('the walks hand the event loop back on a time slice, not per call', async () => {
    let clock = 0
    let pauses = 0
    const yieldNow = createSlicedYield(
      () => clock,
      8,
      async () => {
        pauses += 1
      }
    )
    await yieldNow()
    clock = 7
    await yieldNow()
    expect(pauses).toBe(0)
    clock = 8
    await yieldNow()
    expect(pauses).toBe(1)
    clock = 10
    await yieldNow()
    expect(pauses).toBe(1)
    clock = 16
    await yieldNow()
    expect(pauses).toBe(2)
  })

  test('sizing a large tree yields repeatedly and still sums every byte', async () => {
    const files: Record<string, FsNode> = {}
    for (let index = 0; index < 600; index += 1) files[`f${index}`] = file(10)
    const fs = fixtureFs(new Map(Object.entries({ big: dir(files) })))
    let clock = 0
    let pauses = 0
    const outcome = await measureBytes(
      fs,
      '/big',
      { deadlineMs: 1_000_000, maxEntries: 100_000, maxDepth: 12 },
      () => {
        clock += 1
        return clock
      },
      {
        yieldNow: createSlicedYield(
          () => clock,
          8,
          async () => {
            pauses += 1
          }
        ),
      }
    )
    expect(outcome).toEqual({ state: 'measured', bytes: 600 * 10 })
    expect(pauses).toBeGreaterThan(3)
  })

  test('discovery stops at once when its owner aborts it, reporting a partial list', async () => {
    const fs = fixtureFs(repoMachine())
    const result = await discoverRepositoryRoots(
      fs,
      HOME,
      [HOME],
      { maxDepth: 4, maxEntries: 1_000, maxRepositories: 50, deadlineMs: NOW + 5_000 },
      () => NOW,
      { aborted: () => true }
    )
    expect(result.truncated).toBe(true)
    expect(result.repositories).toEqual([])
  })
})
