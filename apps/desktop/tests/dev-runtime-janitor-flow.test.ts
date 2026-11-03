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
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createJanitorAuthority,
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

function authority() {
  return createJanitorAuthority({
    scope: SCOPE,
    home,
    tmpRoot: join(home, 'tmp'),
    registeredRoots: () => [],
    scanRoots: () => [],
    searchRoots: () => [home],
    gitWorktreeList: (root) =>
      runGitChecked(['worktree', 'list', '--porcelain'], { cwd: root }).then((r) => r.stdout),
    gitWorktreePrune: (root) =>
      runGitChecked(['worktree', 'prune'], { cwd: root }).then(() => undefined),
    gitWorktreeFacts: readJanitorWorktreeFacts,
  })
}

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-janitor-flow-')))
  mkdirSync(join(home, '.Trash'), { recursive: true })

  // A plain checkout with two linked worktrees in a hidden sibling folder, one
  // dirty with an extra commit and one clean — the owner's own Mac layout.
  initRepository(join(home, 'Developer', 'proj-a'))
  addWorktree(
    join(home, 'Developer', 'proj-a'),
    join(home, 'Developer', '.worktrees', 'a-feature'),
    'feature/a'
  )
  populate(join(home, 'Developer', '.worktrees', 'a-feature'), { 'scratch.txt': 'uncommitted\n' })
  git(
    join(home, 'Developer', '.worktrees', 'a-feature'),
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'local only'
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
  utimesSync(join(home, 'tmp', 'old-build'), old, old)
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
    expect(report.discovery).toEqual({ repositoriesChecked: 2, truncated: false })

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

  test('plan, confirm, and recover: worktrees land in the Trash and Git forgets them', async () => {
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
      result.outcomes.filter((outcome) => outcome.detail?.includes('unregistered from Git'))
    ).toHaveLength(3)

    // Git's registry is consistent: only the primary checkouts remain, and the
    // branch (with its local-only commit) is still in the repository.
    const listed = git(join(home, 'Developer', 'proj-a'), 'worktree', 'list', '--porcelain')
    expect(listed.match(/^worktree /gm)).toHaveLength(1)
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
