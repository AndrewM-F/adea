// Machine-wide janitor, end to end over a REAL filesystem and REAL git: a
// throwaway home holds repositories and linked worktrees that Adea never
// created and never registered (a plain checkout, hidden agent-worktree
// folders, a repository nested several levels down), plus developer-tool
// caches, Xcode leftovers and stale temp entries. The flow under test is the
// owner's: scan the machine, read the safe preview (size, uncommitted work,
// unpushed commits), plan, confirm, and find everything recoverable in the
// Trash with Git's registry left consistent. Nothing here touches the real
// home: every path lives under one mkdtemp directory.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import {
  createJanitorAuthority,
  pruneJanitorWorktree,
  readJanitorIgnoredPaths,
  readJanitorWorktreeFacts,
} from '../shell/src/dev-runtime/resources/janitor'
import { runGitChecked } from '../shell/src/dev-runtime/worktrees/git-run'
import type { JanitorItem } from '../../../packages/types/src/dev-runtime'

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

let home = ''

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
    }
  )
}

function initRepository(path: string): void {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q', '-b', 'main')
  // readJanitorIgnoredPaths runs Git with the real process environment, so
  // keep the developer's global excludes out of these fixture repositories.
  git(path, 'config', '--local', 'core.excludesFile', join(home, '.gitignore-empty'))
  writeFileSync(join(path, 'README.md'), 'fixture\n')
  git(path, 'add', '.')
  git(path, 'commit', '-q', '-m', 'initial')
}

function addWorktree(repo: string, path: string, branch: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  git(repo, 'worktree', 'add', '-q', '-b', branch, path)
}

function populate(path: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(path, name, '..'), { recursive: true })
    writeFileSync(join(path, name), text)
  }
}

/** Two days after the fixture was written: the system sets the time an entry
 * arrived in a folder, so a leftover can only be made by reading it later. */
const later = () => Date.now() + 2 * 86_400_000

function authority(extraSearchFolders: readonly string[] = [], now = later) {
  return createJanitorAuthority({
    now,
    scope: SCOPE,
    home,
    tmpRoot: join(home, 'tmp'),
    registeredRoots: () => [],
    scanRoots: () => [],
    searchRoots: () => [home, ...extraSearchFolders],
    gitWorktreeList: (root) =>
      runGitChecked(['worktree', 'list', '--porcelain'], { cwd: root }).then((r) => r.stdout),
    gitWorktreePrune: pruneJanitorWorktree,
    gitWorktreeLock: (root, path, reason) =>
      runGitChecked(['worktree', 'lock', '--reason', reason, '--', path], { cwd: root }).then(
        () => undefined
      ),
    gitWorktreeRepair: (root, path) =>
      runGitChecked(['worktree', 'repair', '--', path], { cwd: root }).then(() => undefined),
    gitWorktreeFacts: readJanitorWorktreeFacts,
    gitIgnoredPaths: readJanitorIgnoredPaths,
  })
}

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-janitor-flow-')))
  mkdirSync(join(home, '.Trash'), { recursive: true })
  writeFileSync(join(home, '.gitignore-empty'), '')

  // A plain checkout with two linked worktrees in a hidden sibling folder, one
  // dirty with an extra commit and one clean — the owner's own Mac layout.
  initRepository(join(home, 'Developer', 'proj-a'))
  addWorktree(
    join(home, 'Developer', 'proj-a'),
    join(home, 'Developer', '.worktrees', 'a-feature'),
    'feature/a'
  )
  populate(join(home, 'Developer', '.worktrees', 'a-feature'), { 'scratch.txt': 'uncommitted\n' })
  const feature = join(home, 'Developer', '.worktrees', 'a-feature')
  writeFileSync(join(feature, 'proof.txt'), 'staged-only-version\n')
  git(feature, 'add', 'proof.txt')
  writeFileSync(join(feature, 'proof.txt'), 'unstaged-version\n')
  git(
    join(home, 'Developer', '.worktrees', 'a-feature'),
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'local only',
    '--only'
  )
  addWorktree(
    join(home, 'Developer', 'proj-a'),
    join(home, 'Developer', '.worktrees', 'a-clean'),
    'clean-a'
  )

  // A repository four levels down with an agent worktree under a hidden folder.
  initRepository(join(home, 'Developer', 'work', 'org', 'proj-b'))
  addWorktree(
    join(home, 'Developer', 'work', 'org', 'proj-b'),
    join(home, '.codex', 'worktrees', 'abc', 'proj-b'),
    'agent-b'
  )

  // Documents is protected: never searched, so its worktree must not surface.
  initRepository(join(home, 'Documents', 'proj-c'))
  addWorktree(join(home, 'Documents', 'proj-c'), join(home, 'Documents', 'wt-c'), 'c')

  // Developer-tool, Xcode, Library cache, and shared-temp leftovers.
  populate(home, {
    '.npm/_cacache/content-v2/a': 'x'.repeat(2048),
    '.cache/puppeteer/chrome': 'x'.repeat(4096),
    'Library/Caches/com.example.app/blob': 'x'.repeat(1024),
    'Library/Developer/Xcode/Archives/2024-01-01/App.xcarchive/Info.plist': 'x',
    'tmp/old-build/out.bin': 'x'.repeat(512),
    'tmp/fresh-build/out.bin': 'x',
  })
  const old = new Date(Date.now() - 3 * 86_400_000)
  utimesSync(join(home, 'tmp', 'old-build', 'out.bin'), old, old)
  utimesSync(join(home, 'tmp', 'old-build'), old, old)
  const fresh = new Date(later())
  utimesSync(join(home, 'tmp', 'fresh-build', 'out.bin'), fresh, fresh)
  utimesSync(join(home, 'tmp', 'fresh-build'), fresh, fresh)

  // An abandoned project: dependencies and build output Git ignores, plus a
  // build folder it does NOT ignore. Everything, the project's own Git state
  // included, is two months old.
  const stale = join(home, 'Developer', 'old-proj')
  initRepository(stale)
  writeFileSync(join(stale, '.gitignore'), 'node_modules/\ndist/\n')
  git(stale, 'add', '.gitignore')
  git(stale, 'commit', '-q', '-m', 'ignore build output')
  populate(stale, {
    'node_modules/dep/index.js': 'x'.repeat(8192),
    'dist/bundle.js': 'x'.repeat(2048),
    'build/kept.txt': 'not ignored',
    'apps/web/node_modules/dep/index.js': 'x'.repeat(1024),
  })
  const twoMonths = new Date(Date.now() - 60 * 86_400_000)
  for (const path of [
    'node_modules',
    'dist',
    'build',
    'apps/web/node_modules',
    'apps/web',
    'apps',
    '.git/index',
    '.git/HEAD',
    '.',
  ]) {
    utimesSync(join(stale, path), twoMonths, twoMonths)
  }

  // A busy project: same ignored folders, but its Git state is fresh.
  const busy = join(home, 'Developer', 'busy-proj')
  initRepository(busy)
  writeFileSync(join(busy, '.gitignore'), 'node_modules/\n')
  populate(busy, { 'node_modules/dep/index.js': 'x' })
  utimesSync(join(busy, 'node_modules'), twoMonths, twoMonths)
})

afterAll(() => {
  if (home) rmSync(home, { recursive: true, force: true })
})

function bySection(items: readonly JanitorItem[], section: JanitorItem['section']) {
  return items.filter((item) => item.section === section)
}

describe('janitor flow: junk anywhere, previewed, confirmed, recoverable', () => {
  test('the scan finds worktrees Adea never registered and the wider junk universe', async () => {
    const report = await authority().scan()

    const worktrees = bySection(report.items, 'worktree')
    expect(worktrees.map((item) => item.pathLabel).toSorted()).toEqual([
      '~/.codex/worktrees/abc/proj-b',
      '~/Developer/.worktrees/a-clean',
      '~/Developer/.worktrees/a-feature',
    ])
    // The protected Documents worktree is never searched, so never offered.
    expect(report.items.some((item) => item.pathLabel.includes('Documents'))).toBe(false)
    expect(worktrees.every((item) => item.disposal === 'trash')).toBe(true)
    expect(worktrees.find((item) => item.label === 'feature/a')?.worktree?.repoLabel).toBe('proj-a')
    expect(report.discovery).toEqual({ repositoriesChecked: 4, truncated: false })

    expect(
      bySection(report.items, 'dev_cache')
        .map((item) => item.label)
        .toSorted()
    ).toEqual(['npm cache', '~/.cache · puppeteer'])
    expect(bySection(report.items, 'xcode').map((item) => item.label)).toEqual([
      'Archives · 2024-01-01',
    ])
    expect(bySection(report.items, 'cache').map((item) => item.label)).toEqual(['com.example.app'])
    // Only the stale temp entry is offered.
    expect(bySection(report.items, 'temp').map((item) => item.label)).toEqual(['old-build'])
  })

  test('files unpacked or moved into the temp folder today are not offered', async () => {
    // Old change times, as an archive or a moved folder keeps them.
    const report = await authority([], Date.now).scan('junk')
    expect(bySection(report.items, 'cache')).toHaveLength(1)
    expect(bySection(report.items, 'temp')).toEqual([])
  })

  test('the preview reads uncommitted work and unpushed commits before anything runs', async () => {
    const janitor = authority()
    const report = await janitor.scan()
    const worktrees = bySection(report.items, 'worktree')
    const page = await janitor.measure(worktrees.map((item) => item.id))
    const facts = (path: string) => page.items.find((item) => item.pathLabel === path)?.worktree
    expect(facts('~/Developer/.worktrees/a-feature')?.changes).toBe('uncommitted')
    expect(facts('~/Developer/.worktrees/a-feature')?.unpushedCommits).toBeGreaterThanOrEqual(1)
    expect(facts('~/Developer/.worktrees/a-clean')?.changes).toBe('clean')
    for (const item of page.items) expect(item.bytes).toBeDefined()
  })

  test('plan, confirm, and recover: Trash preserves worktree Git recovery state', async () => {
    const janitor = authority()
    const report = await janitor.scan()
    const pick = (path: string) =>
      report.items.find((item) => item.pathLabel === path) as JanitorItem
    const chosen = [
      pick('~/Developer/.worktrees/a-feature'),
      pick('~/Developer/.worktrees/a-clean'),
      pick('~/.codex/worktrees/abc/proj-b'),
      bySection(report.items, 'dev_cache').find(
        (item) => item.label === 'npm cache'
      ) as JanitorItem,
      bySection(report.items, 'temp').find((item) => item.label === 'old-build') as JanitorItem,
    ]
    await janitor.measure(chosen.map((item) => item.id))
    const planned = await janitor.plan({
      itemIds: chosen.map((item) => item.id),
      expectedGeneration: report.observationGeneration,
    })
    expect(planned.items).toHaveLength(5)
    expect(planned.totalBytes).toBeDefined()
    // Nothing moved yet: planning is read-only.
    expect(existsSync(join(home, 'Developer', '.worktrees', 'a-feature'))).toBe(true)
    const feature = join(home, 'Developer', '.worktrees', 'a-feature')
    const beforeHead = git(feature, 'rev-parse', 'HEAD')
    const beforeReflog = git(feature, 'reflog', 'show', 'HEAD', '--format=%H %gs')
    const beforeIndex = readFileSync(git(feature, 'rev-parse', '--git-path', 'index').trim())

    const result = await janitor.commit(
      { planId: planned.plan.id, planDigest: planned.plan.digest },
      planned.plan.resource
    )
    expect(result.outcomes.map((outcome) => outcome.outcome)).toEqual([
      'trashed',
      'trashed',
      'trashed',
      'trashed',
      'trashed',
    ])
    const trash = readdirSync(join(home, '.Trash')).toSorted()
    expect(trash).toEqual([
      'abc-proj-b',
      'npm cache',
      'old-build',
      'proj-a-a-clean',
      'proj-a-a-feature',
    ])
    // The uncommitted file travelled with its worktree and is recoverable.
    expect(existsSync(join(home, '.Trash', 'proj-a-a-feature', 'scratch.txt'))).toBe(true)
    expect(existsSync(join(home, 'Developer', '.worktrees', 'a-feature'))).toBe(false)
    expect(
      result.outcomes.filter((outcome) => outcome.detail?.includes('Git recovery lock retained'))
    ).toHaveLength(3)

    // Linked admin directories remain locked and point at Trash. Neither an
    // immediate prune nor GC may lose the index's staged-only contents.
    const listed = git(join(home, 'Developer', 'proj-a'), 'worktree', 'list', '--porcelain')
    expect(listed.match(/^worktree /gm)).toHaveLength(3)
    expect(listed.match(/^locked /gm)).toHaveLength(2)
    git(join(home, 'Developer', 'proj-a'), 'worktree', 'prune', '--expire', 'now')
    git(join(home, 'Developer', 'proj-a'), 'gc', '--prune=now')
    const recovered = join(home, '.Trash', 'proj-a-a-feature')
    expect(git(recovered, 'show', ':proof.txt')).toBe('staged-only-version\n')
    expect(readFileSync(join(recovered, 'proof.txt'), 'utf8')).toBe('unstaged-version\n')
    expect(git(recovered, 'rev-parse', 'HEAD')).toBe(beforeHead)
    expect(git(recovered, 'reflog', 'show', 'HEAD', '--format=%H %gs')).toBe(beforeReflog)
    expect(readFileSync(git(recovered, 'rev-parse', '--git-path', 'index').trim())).toEqual(
      beforeIndex
    )
    expect(git(join(home, 'Developer', 'proj-a'), 'branch', '--list', 'feature/a')).toContain(
      'feature/a'
    )
    // The protected Documents worktree and primaries were never touched.
    expect(existsSync(join(home, 'Documents', 'wt-c'))).toBe(true)
    expect(existsSync(join(home, 'Developer', 'proj-a', 'README.md'))).toBe(true)

    // A rescan reports no leftovers for what was cleaned.
    const again = await authority().scan()
    expect(bySection(again.items, 'worktree')).toHaveLength(0)
    expect(bySection(again.items, 'dev_cache').map((item) => item.label)).toEqual([
      '~/.cache · puppeteer',
    ])
    expect(bySection(again.items, 'temp')).toHaveLength(0)
    // What was cleaned now sits in the Trash section, where it can be emptied.
    expect(
      bySection(again.items, 'trash')
        .map((item) => item.label)
        .toSorted()
    ).toEqual(trash)
  })

  test('a plan is bounded and the scan refuses nothing silently', async () => {
    const janitor = authority()
    const report = await janitor.scan()
    expect(report.items.length).toBeGreaterThan(0)
    const ids = Array.from({ length: 101 }, () => report.items[0]!.id)
    await expect(
      janitor.plan({ itemIds: ids, expectedGeneration: report.observationGeneration })
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })
})

describe('janitor flow: one stale registration', () => {
  test('pruning one entry keeps the stale ones nobody picked', async () => {
    const repo = join(home, 'stale-repo')
    try {
      initRepository(repo)
      for (const name of ['gone', 'unplugged-drive']) {
        addWorktree(repo, join(home, 'volume', name), name)
        rmSync(join(home, 'volume', name), { recursive: true })
      }
      const janitor = authority()
      const report = await janitor.scan()
      const item = report.items.find((candidate) => candidate.pathLabel === '~/volume/gone')!
      expect(item.disposal).toBe('prune')
      const planned = await janitor.plan({
        itemIds: [item.id],
        expectedGeneration: report.observationGeneration,
      })
      const result = await janitor.commit(
        { planId: planned.plan.id, planDigest: planned.plan.digest },
        planned.plan.resource
      )
      expect(result.outcomes[0]?.outcome).toBe('pruned')
      const left = git(repo, 'worktree', 'list', '--porcelain')
      expect(left).not.toContain('volume/gone')
      expect(left).toContain('volume/unplugged-drive')
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(join(home, 'volume'), { recursive: true, force: true })
    }
  })
})

describe('janitor flow: detached and staged-only recovery', () => {
  test.each(['absolute', 'relative'])(
    '%s Git pointer survives Trash, GC and restore',
    async (mode) => {
      const repo = join(home, `recovery-${mode}`)
      const checkout = join(home, `recover-${mode}`)
      const trashed = join(home, '.Trash', `recovery-${mode}-recover-${mode}`)
      try {
        initRepository(repo)
        addWorktree(repo, checkout, `recovery-${mode}`)
        git(checkout, 'checkout', '--detach')
        git(checkout, 'commit', '-q', '--allow-empty', '-m', 'detached history')
        const reflogOnly = git(checkout, 'rev-parse', 'HEAD').trim()
        git(checkout, 'reset', '--hard', 'HEAD~1')
        writeFileSync(join(checkout, 'proof.txt'), 'staged-only-version\n')
        git(checkout, 'add', 'proof.txt')
        writeFileSync(join(checkout, 'proof.txt'), 'unstaged-version\n')
        const admin = git(checkout, 'rev-parse', '--absolute-git-dir').trim()
        if (mode === 'relative') {
          writeFileSync(join(checkout, '.git'), `gitdir: ${relative(checkout, admin)}\n`)
        }
        const head = git(checkout, 'rev-parse', 'HEAD')
        const reflog = git(checkout, 'reflog', 'show', 'HEAD', '--format=%H %gs')
        const index = readFileSync(join(admin, 'index'))
        const janitor = authority()
        const report = await janitor.scan()
        const item = report.items.find((candidate) => candidate.pathLabel === `~/recover-${mode}`)!
        const planned = await janitor.plan({
          itemIds: [item.id],
          expectedGeneration: report.observationGeneration,
        })
        const result = await janitor.commit(
          { planId: planned.plan.id, planDigest: planned.plan.digest },
          planned.plan.resource
        )
        expect(result.outcomes[0]?.outcome).toBe('trashed')
        expect(result.outcomes[0]?.detail).not.toContain('need repair')
        git(repo, 'worktree', 'prune', '--expire', 'now')
        git(repo, 'gc', '--prune=now')
        expect(git(trashed, 'show', ':proof.txt')).toBe('staged-only-version\n')
        expect(git(trashed, 'rev-parse', 'HEAD')).toBe(head)
        expect(git(trashed, 'reflog', 'show', 'HEAD', '--format=%H %gs')).toBe(reflog)
        expect(git(trashed, 'cat-file', '-t', reflogOnly)).toBe('commit\n')
        expect(readFileSync(join(admin, 'index'))).toEqual(index)
        expect(existsSync(join(admin, 'locked'))).toBe(true)

        // Restoring the directory is not enough for relative pointers. Repair
        // its registration, verify recovery, and explicitly release the lock.
        renameSync(trashed, checkout)
        git(repo, 'worktree', 'repair', '--', checkout)
        expect(git(checkout, 'show', ':proof.txt')).toBe('staged-only-version\n')
        expect(readFileSync(join(checkout, 'proof.txt'), 'utf8')).toBe('unstaged-version\n')
        expect(git(checkout, 'status', '--porcelain')).toContain('AM proof.txt')
        expect(git(checkout, 'reflog', 'show', 'HEAD', '--format=%H %gs')).toBe(reflog)
        git(repo, 'worktree', 'unlock', '--', checkout)
        expect(existsSync(join(admin, 'locked'))).toBe(false)
      } finally {
        for (const path of [checkout, trashed, repo]) rmSync(path, { recursive: true, force: true })
      }
    }
  )
})

describe('janitor flow: stale dependencies and build output', () => {
  test('only old, Git-ignored folders of untouched projects are offered, with last-used age', async () => {
    const report = await authority().scan()
    const artifacts = bySection(report.items, 'build_artifacts')
    expect(artifacts.map((item) => item.pathLabel).toSorted()).toEqual([
      '~/Developer/old-proj/apps/web/node_modules',
      '~/Developer/old-proj/dist',
      '~/Developer/old-proj/node_modules',
    ])
    // `build` is not ignored by Git, and busy-proj's Git state is fresh.
    expect(artifacts.some((item) => item.pathLabel.endsWith('/build'))).toBe(false)
    expect(artifacts.some((item) => item.pathLabel.includes('busy-proj'))).toBe(false)
    expect(artifacts.every((item) => item.disposal === 'trash')).toBe(true)
    expect(artifacts[0]?.label).toContain('Developer/old-proj')
    // Last used reads about two months ago, not "just now".
    for (const item of artifacts) {
      expect(Date.now() - Date.parse(item.modifiedAt as string)).toBeGreaterThan(59 * 86_400_000)
    }
    const janitor = authority()
    const rescanned = await janitor.scan()
    const page = await janitor.measure(
      bySection(rescanned.items, 'build_artifacts').map((item) => item.id)
    )
    for (const item of page.items) expect(item.bytes).toBeDefined()
  })

  test('trashing a stale folder is recoverable; one used since the scan is skipped', async () => {
    const janitor = authority()
    const report = await janitor.scan()
    const pick = (suffix: string) =>
      bySection(report.items, 'build_artifacts').find((item) =>
        item.pathLabel.endsWith(suffix)
      ) as JanitorItem
    const dist = pick('/old-proj/dist')
    const modules = pick('/old-proj/node_modules')
    const planned = await janitor.plan({
      itemIds: [dist.id, modules.id],
      expectedGeneration: report.observationGeneration,
    })
    // Something installs into node_modules between the plan and the confirm.
    const now = new Date()
    utimesSync(join(home, 'Developer', 'old-proj', 'node_modules'), now, now)
    const result = await janitor.commit(
      { planId: planned.plan.id, planDigest: planned.plan.digest },
      planned.plan.resource
    )
    const outcome = (id: string) => result.outcomes.find((entry) => entry.itemId === id)
    expect(outcome(dist.id)?.outcome).toBe('trashed')
    expect(outcome(modules.id)).toMatchObject({
      outcome: 'skipped',
      detail: 'used since the scan',
    })
    expect(existsSync(join(home, 'Developer', 'old-proj', 'dist'))).toBe(false)
    expect(existsSync(join(home, 'Developer', 'old-proj', 'node_modules', 'dep'))).toBe(true)
    expect(readdirSync(join(home, '.Trash')).some((name) => name.includes('dist'))).toBe(true)
    // Tracked source is untouched.
    expect(existsSync(join(home, 'Developer', 'old-proj', '.gitignore'))).toBe(true)
  })

  // The administrator can enter every folder, so there this proves nothing.
  test('a folder this user may not enter does not fail the scan', async () => {
    const closed = join(home, 'closed')
    mkdirSync(closed, { mode: 0o000 })
    try {
      const report = await authority().scan()
      expect(report.discovery?.repositoriesChecked).toBeGreaterThan(0)
    } finally {
      rmdirSync(closed)
    }
  })

  test('a folder the owner adds is searched too, so its worktrees surface', async () => {
    const before = await authority().scan()
    expect(before.items.some((item) => item.pathLabel.includes('Documents'))).toBe(false)
    const after = await authority([join(home, 'Documents')]).scan()
    expect(bySection(after.items, 'worktree').map((item) => item.pathLabel)).toContain(
      '~/Documents/wt-c'
    )
    expect(after.discovery?.repositoriesChecked).toBeGreaterThan(
      before.discovery?.repositoriesChecked ?? 0
    )
  })
})

describe('janitor flow: a large home stays responsive', () => {
  let big = ''

  beforeAll(() => {
    big = realpathSync(mkdtempSync(join(tmpdir(), 'adea-janitor-big-')))
    mkdirSync(join(big, '.Trash'), { recursive: true })
    // Many repository-shaped folders (only `.git` directories: git rejects
    // them, which the scan must shrug off) and one deep, wide cache.
    for (let index = 0; index < 120; index += 1) {
      mkdirSync(join(big, 'Developer', `proj-${index}`, '.git'), { recursive: true })
    }
    initRepository(join(big, 'Developer', 'real'))
    addWorktree(join(big, 'Developer', 'real'), join(big, 'Developer', 'real-wt'), 'wt')
    for (let outer = 0; outer < 60; outer += 1) {
      const folder = join(big, '.cache', 'huge', `d${outer}`)
      mkdirSync(folder, { recursive: true })
      for (let inner = 0; inner < 250; inner += 1) writeFileSync(join(folder, `f${inner}`), 'x')
    }
    // Writing and removing ~15,000 fixture files outruns the 5 s default hook
    // timeout on a loaded CI runner. The responsiveness checks below are what
    // this suite measures; the fixture setup and cleanup are not.
  }, 60_000)

  afterAll(() => {
    if (big) rmSync(big, { recursive: true, force: true })
  }, 60_000)

  function bigAuthority() {
    return createJanitorAuthority({
      scope: SCOPE,
      home: big,
      tmpRoot: join(big, 'tmp'),
      registeredRoots: () => [],
      scanRoots: () => [],
      searchRoots: () => [big],
      gitWorktreeList: (root) =>
        runGitChecked(['worktree', 'list', '--porcelain'], { cwd: root }).then((r) => r.stdout),
      gitWorktreePrune: () => Promise.resolve(),
      gitWorktreeFacts: readJanitorWorktreeFacts,
      gitIgnoredPaths: readJanitorIgnoredPaths,
    })
  }

  /** Counts event-loop turns that happen while `work` runs; a synchronous
   * stall would leave the count at zero. */
  async function turnsDuring<T>(work: () => Promise<T>): Promise<{ value: T; turns: number }> {
    let turns = 0
    const state = { running: true }
    const ticker = (async () => {
      while (state.running) {
        turns += 1
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    })()
    const value = await work()
    state.running = false
    await ticker
    return { value, turns }
  }

  test('the junk list arrives first; worktrees follow without freezing the host', async () => {
    const janitor = bigAuthority()
    const first = await janitor.scan('junk')
    expect(bySection(first.items, 'worktree')).toHaveLength(0)
    expect(bySection(first.items, 'dev_cache').length).toBeGreaterThan(0)

    const { value: second, turns } = await turnsDuring(() => janitor.scan('repositories'))
    expect(second.observationGeneration).toBe(first.observationGeneration)
    expect(bySection(second.items, 'worktree').map((item) => item.pathLabel)).toEqual([
      '~/Developer/real-wt',
    ])
    expect(second.discovery?.truncated).toBe(false)
    // The search of 120+ candidate repositories (real git per root) kept
    // handing the loop back.
    expect(turns).toBeGreaterThan(1)
  })

  test('sizing a 15,000-file cache yields to the event loop and is exact', async () => {
    const janitor = bigAuthority()
    const scanned = await janitor.scan('junk')
    const huge = scanned.items.find((item) => item.pathLabel === '~/.cache/huge')
    expect(huge).toBeDefined()
    const { value: page, turns } = await turnsDuring(() =>
      janitor.measure([(huge as JanitorItem).id])
    )
    expect(page.items[0]?.state).toBe('measured')
    expect(Number(page.items[0]?.bytes)).toBeGreaterThan(15_000)
    expect(turns).toBeGreaterThan(2)
  })

  test('stop mid-search keeps the junk list and ends promptly', async () => {
    const janitor = bigAuthority()
    await janitor.scan('junk')
    const running = janitor.scan('repositories')
    const stopped = await janitor.scan('stop')
    const settled = await running
    expect(settled.discovery?.truncated).toBe(true)
    expect(stopped.items.some((item) => item.section === 'dev_cache')).toBe(true)
  })
})
