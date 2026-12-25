// Worktree service integration over disposable repositories: create-from-
// updated-base (never touching the primary checkout), name/path collisions
// and retirement, external adoption, archive losslessness, lease-bound
// cleanup preflight/commit with journal recovery, and the fingerprint-gated
// refresh.
import { afterAll, describe, expect, test } from 'bun:test'
import { planWorktreeCleanup } from '../../../packages/dev-view/src/sidebar/dev-nav-actions'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNewProjectFolder } from '../shell/src/dev-runtime/projects/create-new'
import { createRepoRegistryStore } from '../shell/src/dev-runtime/repos/registry-store'
import { ensureManagedWorktreeBase } from '../shell/src/dev-runtime/repos/managed'
import { ensureWorktreeBaseDir } from '../shell/src/dev-runtime/worktrees/base-dir'
import { registerWorktreeRuntime } from '../shell/src/dev-runtime/worktrees/register'
import { isSafeWorktreeBaseDir } from '../shell/src/dev-runtime/worktrees/identity'
import { WorktreeError } from '../shell/src/dev-runtime/worktrees/errors'
import { WORKTREE_NAME_POOL } from '../shell/src/dev-runtime/worktrees/name-pool'
import { normalizeWorktreeName } from '../shell/src/dev-runtime/worktrees/retired-names'
import { INDEX_SETTLE_MS } from '../shell/src/dev-runtime/worktrees/prepared-pool'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { workflowDigest } from '../shell/src/dev-runtime/worktrees/bootstrap'
import { createCleanupJournal } from '../shell/src/dev-runtime/worktrees/journal'
import { quarantineWorktree } from '../shell/src/dev-runtime/worktrees/trash'
import { createWorktreeService as createRestartedWorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { registerTaskFolderRuntime } from '../shell/src/dev-runtime/task-folders/register'
import { until } from '../../../packages/dev-view/tests/until'
import { git, initRepo, projectIdA, scope, fixture, approved } from './worktree-fixtures'

const scratchRoots: string[] = []
afterAll(() => {
  for (const dir of scratchRoots) rmSync(dir, { recursive: true, force: true })
})

function scratch(prefix = 'adea-service-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchRoots.push(dir)
  return dir
}

/** The primary checkout is a record too (ADR 0011); creation tests count
 *  only the worktrees they made. */
function managedAndExternal<T extends { kind: string }>(records: readonly T[]): T[] {
  return records.filter((record) => record.kind !== 'primary')
}

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    return (error as WorktreeError).code ?? ''
  }
  return ''
}

describe('repository registration', () => {
  test('registers a git repo through an authorized bookmark; folders register too', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      expect(repo.kind).toBe('git')
      expect(repo.canonicalRoot).toBe(f.repoPath)

      // A folder project registers as kind folder (registration, not create).
      const folder = join(f.workspace, 'notes')
      mkdirSync(folder)
      const bookmark = f.roots.mint({
        scope,
        label: 'Notes',
        kind: 'directory',
        absolutePath: folder,
        approval: approved(),
      })
      const folderRepo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: folder,
        bookmarkId: bookmark.id,
      })
      expect(folderRepo.kind).toBe('folder')
    } finally {
      f.cleanup()
    }
  })

  test('registered roots cover every workspace, folder projects included', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const elsewhere = { ...scope, workspaceId: '00000000-0000-4000-8000-0000000000ee' }
      const folder = join(f.workspace, 'notes')
      mkdirSync(folder)
      const bookmark = f.roots.mint({
        scope: elsewhere,
        label: 'Notes',
        kind: 'directory',
        absolutePath: folder,
        approval: approved(undefined, elsewhere),
      })
      await f.service.registerRepo({
        scope: elsewhere,
        projectId: projectIdA,
        absolutePath: folder,
        bookmarkId: bookmark.id,
      })
      expect(f.service.registeredRoots().toSorted()).toEqual(
        [repo.canonicalRoot, folder].toSorted()
      )
    } finally {
      f.cleanup()
    }
  })

  test('a repo path outside the bookmark is unauthorized', async () => {
    const f = fixture()
    try {
      const outside = scratch('adea-outside-')
      const strayRepo = initRepo(join(outside, 'stray'))
      expect(
        await codeOf(() =>
          f.service.registerRepo({
            scope,
            projectId: projectIdA,
            absolutePath: strayRepo,
            bookmarkId: f.bookmarkId,
          })
        )
      ).toBe('unauthorized_root')
    } finally {
      f.cleanup()
    }
  })
})

describe('worktree base authorization', () => {
  test('a plain authorized folder above the repository hosts its worktrees', async () => {
    const f = fixture()
    try {
      // The app derives a root's kind from `.git`: a folder that only holds repositories is a
      // `directory` root, and must still be able to cover the worktrees made beside them.
      const parent = scratch('adea-plain-parent-')
      const primary = initRepo(join(parent, 'primary'))
      const bookmark = f.roots.mint({
        scope,
        label: 'Parent folder',
        kind: 'directory',
        absolutePath: parent,
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: primary,
        bookmarkId: bookmark.id,
      })
      const baseDir = join(parent, 'adea-worktrees', 'primary')
      mkdirSync(baseDir, { recursive: true })
      const result = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: baseDir,
      })
      expect(existsSync(result.worktree.canonicalRoot)).toBe(true)
      expect(result.worktree.canonicalRoot.startsWith(realpathSync(baseDir))).toBe(true)
    } finally {
      f.cleanup()
    }
  })
})

describe('a repository with no commits', () => {
  test('a worktree create says there is no commit yet and what to do', async () => {
    const f = fixture()
    try {
      const empty = join(f.workspace, 'empty')
      mkdirSync(empty)
      expect(Bun.spawnSync(['git', 'init', '-q', '-b', 'main', empty]).exitCode).toBe(0)
      const bookmark = f.roots.mint({
        scope,
        label: 'Empty',
        kind: 'repository',
        absolutePath: empty,
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: empty,
        bookmarkId: bookmark.id,
      })
      const base = join(f.workspace, 'trees')
      mkdirSync(base)
      const refused = await f.service
        .createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'HEAD',
          worktreeBaseDir: base,
        })
        .then(
          () => undefined,
          (error: unknown) => error as WorktreeError
        )
      expect(refused?.code).toBe('base_not_found')
      expect(refused?.message).toContain('no commits yet')
    } finally {
      f.cleanup()
    }
  })
})

describe('a computer without git', () => {
  test('a worktree create and a new project say git is missing', async () => {
    const f = fixture()
    const repo = await f.registerRepo()
    const base = join(f.workspace, 'trees')
    mkdirSync(base)
    const projectsRoot = join(f.workspace, 'projects')
    const saved = { path: process.env.PATH, home: process.env.HOME }
    // No git on PATH nor in the folders under the home the runner also searches.
    process.env.PATH = base
    process.env.HOME = base
    try {
      const created = f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'HEAD',
        worktreeBaseDir: base,
      })
      await expect(created).rejects.toThrow('Git is not installed')
      const project = createNewProjectFolder('First', { projectsRoot })
      await expect(project).rejects.toThrow('Git is not installed')
      expect(existsSync(join(projectsRoot, 'first'))).toBe(false)
    } finally {
      process.env.PATH = saved.path
      process.env.HOME = saved.home
      f.cleanup()
    }
  })
})

// Mac check R11 (Nov 28): a repository added on its own has no authorized folder above it, so
// `dev.worktree.create` refused and New session quietly used the main checkout. Its worktrees now
// live in Adea's own owner-only folder; the repository itself still has to be authorized.
describe('the app-owned worktree base', () => {
  test('hosts the worktrees of a repository authorized on its own', async () => {
    const f = fixture()
    try {
      const alone = realpathSync(initRepo(join(scratch('adea-alone-'), 'alone')))
      const bookmark = f.roots.mint({
        scope,
        label: 'Alone',
        kind: 'repository',
        absolutePath: alone,
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: alone,
        bookmarkId: bookmark.id,
      })
      const baseDir = ensureManagedWorktreeBase(f.dataDir, repo.id)
      const result = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: baseDir,
      })
      expect(result.worktree.canonicalRoot.startsWith(baseDir)).toBe(true)
      expect(existsSync(join(result.worktree.canonicalRoot, '.git'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test("is refused once the repository's own folder access is revoked", async () => {
    const f = fixture()
    try {
      const alone = realpathSync(initRepo(join(scratch('adea-alone-'), 'alone')))
      const bookmark = f.roots.mint({
        scope,
        label: 'Alone',
        kind: 'repository',
        absolutePath: alone,
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: alone,
        bookmarkId: bookmark.id,
      })
      const baseDir = ensureManagedWorktreeBase(f.dataDir, repo.id)
      const current = f.roots.list({ scope }).items.find((entry) => entry.id === bookmark.id)!
      f.roots.revoke({ scope, bookmarkId: bookmark.id, expectedVersion: current.version })
      expect(
        await codeOf(() =>
          f.service.createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: baseDir,
          })
        )
      ).toBe('unauthorized_root')
    } finally {
      f.cleanup()
    }
  })
})

describe('the derived worktree base directory', () => {
  test('is created in the project by default, so the first session on a project can start', () => {
    const f = fixture()
    try {
      const parent = scratch('adea-base-parent-')
      const primary = initRepo(join(parent, 'primary'))
      f.roots.mint({
        scope,
        label: 'Parent folder',
        kind: 'directory',
        absolutePath: parent,
        approval: approved(),
      })
      const base = ensureWorktreeBaseDir({
        roots: f.roots,
        scope,
        repoCanonicalRoot: realpathSync(primary),
      })
      // By default inside the project, listed in its info/exclude so status stays clean.
      expect(base).toBe(join(realpathSync(primary), '.adea', 'worktrees'))
      expect(existsSync(base)).toBe(true)
      expect(readFileSync(join(primary, '.git', 'info', 'exclude'), 'utf8')).toContain('/.adea/')
      // Asking again is fine and returns the same directory.
      expect(
        ensureWorktreeBaseDir({ roots: f.roots, scope, repoCanonicalRoot: realpathSync(primary) })
      ).toBe(base)
    } finally {
      f.cleanup()
    }
  })

  test('home puts worktrees in ~/.adea/worktrees/<project>; a custom folder in <folder>/<project>', () => {
    const f = fixture()
    try {
      const parent = scratch('adea-base-parent-')
      const home = scratch('adea-base-home-')
      const primary = initRepo(join(parent, 'primary'))
      f.roots.mint({
        scope,
        label: 'Parent folder',
        kind: 'directory',
        absolutePath: parent,
        approval: approved(),
      })
      const repoCanonicalRoot = realpathSync(primary)
      expect(
        ensureWorktreeBaseDir({
          roots: f.roots,
          scope,
          repoCanonicalRoot,
          location: { location: 'home', folder: '' },
          home,
        })
      ).toBe(join(home, '.adea', 'worktrees', 'primary'))
      const trees = join(realpathSync(parent), 'trees')
      mkdirSync(trees)
      expect(
        ensureWorktreeBaseDir({
          roots: f.roots,
          scope,
          repoCanonicalRoot,
          location: { location: 'custom', folder: trees },
        })
      ).toBe(join(trees, 'primary'))
      // A custom folder no grant covers falls back to the project.
      expect(
        ensureWorktreeBaseDir({
          roots: f.roots,
          scope,
          repoCanonicalRoot,
          location: { location: 'custom', folder: scratch('adea-base-elsewhere-') },
        })
      ).toBe(join(repoCanonicalRoot, '.adea', 'worktrees'))
    } finally {
      f.cleanup()
    }
  })

  test("a project's .adea/worktrees is the only base admitted inside the checkout", () => {
    expect(isSafeWorktreeBaseDir('/w/app/.adea/worktrees', '/w/app', 'linux', '/home/u')).toBe(true)
    expect(isSafeWorktreeBaseDir('/w/app/.adea', '/w/app', 'linux', '/home/u')).toBe(false)
    expect(isSafeWorktreeBaseDir('/w/app/src/worktrees', '/w/app', 'linux', '/home/u')).toBe(false)
    expect(
      isSafeWorktreeBaseDir('C:\\w\\app\\.adea\\worktrees', 'C:\\w\\app', 'win32', 'C:\\Users\\u')
    ).toBe(true)
  })

  test("worktrees are created in the project's .adea/worktrees", async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      // The folder was removed and authorized again after more than a listing page of others.
      f.roots.revoke({ scope, bookmarkId: f.bookmarkId, expectedVersion: 1 })
      for (let index = 0; index < 100; index++) {
        const folder = join(f.dataDir, `older-${index}`)
        mkdirSync(folder)
        f.roots.authorize({ scope, absolutePath: folder })
      }
      f.roots.authorize({ scope, absolutePath: f.repoPath })
      const baseDir = ensureWorktreeBaseDir({
        roots: f.roots,
        scope,
        repoCanonicalRoot: f.repoPath,
      })
      const result = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: baseDir,
      })
      expect(result.worktree.canonicalRoot.startsWith(join(f.repoPath, '.adea', 'worktrees'))).toBe(
        true
      )
      // The primary checkout's status stays clean.
      const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: f.repoPath })
      expect(status.stdout.toString()).toBe('')
    } finally {
      f.cleanup()
    }
  })

  // The grant check read only the first page of approved folders, so a folder approved after the
  // first hundred gave its project no worktrees, and a custom worktree folder was ignored.
  test('a folder approved after a hundred others still holds worktrees', async () => {
    const f = fixture()
    try {
      const folders = scratch('adea-base-many-')
      for (let index = 0; index < 100; index += 1) {
        const absolutePath = join(folders, `folder-${index}`)
        mkdirSync(absolutePath)
        f.roots.authorize({ scope, absolutePath })
      }
      const repo = await f.registerRepo()
      const trees = realpathSync(scratch('adea-base-trees-'))
      f.roots.authorize({ scope, absolutePath: trees })
      const worktreeBaseDir = ensureWorktreeBaseDir({
        roots: f.roots,
        scope,
        repoCanonicalRoot: f.repoPath,
        location: { location: 'custom', folder: trees },
      })
      expect(worktreeBaseDir.startsWith(trees)).toBe(true)
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir,
      })
      expect(worktree.canonicalRoot.startsWith(trees)).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test("nothing is created through a project's .adea that leads into another project", () => {
    const f = fixture()
    try {
      const parent = realpathSync(scratch('adea-base-parent-'))
      const primary = realpathSync(initRepo(join(parent, 'primary')))
      const other = join(parent, 'other')
      mkdirSync(join(other, 'kept'), { recursive: true })
      // Both projects are under a folder the person authorized.
      f.roots.mint({
        scope,
        label: 'Parent folder',
        kind: 'directory',
        absolutePath: parent,
        approval: approved(),
      })
      const base = () =>
        ensureWorktreeBaseDir({ roots: f.roots, scope, repoCanonicalRoot: primary })
      const refused = expect.objectContaining({ code: 'unauthorized_root' })

      symlinkSync(other, join(primary, '.adea'))
      expect(base).toThrow(refused)
      expect(existsSync(join(other, 'worktrees'))).toBe(false)

      rmSync(join(primary, '.adea'))
      mkdirSync(join(primary, '.adea'))
      symlinkSync(other, join(primary, '.adea', 'worktrees'))
      expect(base).toThrow(refused)
    } finally {
      f.cleanup()
    }
  })

  test('a create asks about listed secret-like files before it makes anything, then copies the ticked ones', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const handlers = new Map<string, (command: never) => unknown>()
      registerWorktreeRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: (command: never) => unknown) =>
            handlers.set(operation, handler),
        } as never,
        dataDir: f.dataDir,
        scope,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        vault: {} as never,
        service: f.service,
      })
      const create = async (branchName: string, includeApprovals?: string[]) =>
        (await handlers.get('dev.worktree.create')!({
          body: {
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            branchName,
            ...(includeApprovals ? { includeApprovals } : {}),
          },
          idempotencyKey: randomUUID(),
        } as never)) as { worktree: { canonicalRoot: string }; secretFilesLeftOut?: string[] }
      writeFileSync(join(f.repoPath, '.worktreeinclude'), '.env.production\ndev.key\n')
      writeFileSync(join(f.repoPath, '.env.production'), 'SECRET=1\n')
      writeFileSync(join(f.repoPath, 'dev.key'), 'KEY\n')

      await expect(create('asked')).rejects.toMatchObject({
        message: expect.stringContaining('.env.production'),
        remediation: {
          action: 'choose_secret_files',
          parameters: { '0': '.env.production', '1': 'dev.key' },
        },
      })
      await expect(create('asked', ['README.md'])).rejects.toMatchObject({ code: 'invalid_state' })
      // Neither refusal left a worktree, a branch or a record behind.
      expect(managedAndExternal(f.service.listWorktrees({ scope }))).toEqual([])
      expect(git(f.repoPath, ['branch', '--list', 'asked']).stdout.trim()).toBe('')

      const made = await create('asked', ['dev.key'])
      expect(made.secretFilesLeftOut).toEqual(['.env.production'])
      expect(existsSync(join(made.worktree.canonicalRoot, 'dev.key'))).toBe(true)
      expect(existsSync(join(made.worktree.canonicalRoot, '.env.production'))).toBe(false)
      expect((await create('none', [])).secretFilesLeftOut).toEqual(['.env.production', 'dev.key'])
      expect((await create('all', ['.env.production', 'dev.key'])).secretFilesLeftOut).toBe(
        undefined
      )
    } finally {
      f.cleanup()
    }
  })

  test("a project whose .adea is a link gets its worktree in ADEA's own folder, and is told", async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const handlers = new Map<string, (command: never) => unknown>()
      const runtime = registerWorktreeRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: (command: never) => unknown) =>
            handlers.set(operation, handler),
        } as never,
        dataDir: f.dataDir,
        scope,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        vault: {} as never,
        service: f.service,
      })
      const create = async (branchName: string) =>
        (await handlers.get('dev.worktree.create')!({
          body: { repoId: repo.id, projectId: projectIdA, baseRef: 'main', branchName },
          idempotencyKey: randomUUID(),
        } as never)) as { worktree: { canonicalRoot: string }; projectFolderLinked?: true }
      const elsewhere = scratch('adea-linked-elsewhere-')
      symlinkSync(elsewhere, join(f.repoPath, '.adea'))

      const linked = await create('linked')
      expect(linked.projectFolderLinked).toBe(true)
      expect(linked.worktree.canonicalRoot).toStartWith(
        ensureManagedWorktreeBase(f.dataDir, repo.id)
      )
      expect(readdirSync(elsewhere)).toEqual([])
      // A sandbox's host worktree has no such folder: it is refused with the reason.
      expect(() => runtime.baseDirFor({ id: '', canonicalRoot: repo.canonicalRoot })).toThrow(
        expect.objectContaining({ message: expect.stringContaining('.adea folder is a link') })
      )

      rmSync(join(f.repoPath, '.adea'))
      expect((await create('plain')).projectFolderLinked).toBeUndefined()
    } finally {
      f.cleanup()
    }
  })

  test("a project's .adea that is a symlink into the checkout is refused", async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      mkdirSync(join(f.repoPath, 'src', 'worktrees'), { recursive: true })
      symlinkSync(join(f.repoPath, 'src'), join(f.repoPath, '.adea'))
      const error = await f.service
        .createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: join(f.repoPath, '.adea', 'worktrees'),
        })
        .then(
          () => undefined,
          (failure: unknown) => failure
        )
      expect((error as { code?: string } | undefined)?.code).toBe('dangerous_path')
    } finally {
      f.cleanup()
    }
  })

  test('refuses a repository with no authorized folder above it, and creates nothing', () => {
    const f = fixture()
    try {
      const outside = scratch('adea-base-outside-')
      const stray = initRepo(join(outside, 'stray'))
      let code = ''
      try {
        ensureWorktreeBaseDir({ roots: f.roots, scope, repoCanonicalRoot: realpathSync(stray) })
      } catch (error) {
        code = (error as { code?: string }).code ?? ''
      }
      expect(code).toBe('unauthorized_root')
      expect(existsSync(join(outside, 'adea-worktrees'))).toBe(false)
    } finally {
      f.cleanup()
    }
  })
})

describe('the primary checkout record (ADR 0011)', () => {
  test('registering a git repo yields exactly one primary record with the inspected branch', async () => {
    const f = fixture()
    try {
      git(f.repoPath, ['checkout', '-q', '-b', 'feature/sidebar'])
      const head = git(f.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      const repo = await f.registerRepo()
      // Re-registration (another project) never mints a second primary.
      await f.service.registerRepo({
        scope,
        projectId: '00000000-0000-4000-8000-00000000bbbb',
        absolutePath: f.repoPath,
        bookmarkId: f.bookmarkId,
      })
      const primaries = f.service
        .listWorktrees({ scope, repoId: repo.id })
        .filter((record) => record.kind === 'primary')
      expect(primaries).toHaveLength(1)
      const primary = primaries[0]!
      expect(primary.canonicalRoot).toBe(f.repoPath)
      expect(primary.headRef).toBe('refs/heads/feature/sidebar')
      expect(primary.branchRef).toBe('refs/heads/feature/sidebar')
      expect(primary.headSha).toBe(head)
      expect(primary.lifecycle).toBe('ready')
      expect(primary.projectId).toBe(projectIdA)
      // The primary is never adoptable as an external worktree.
      expect(
        await codeOf(() =>
          f.service.adoptWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            worktreePath: f.repoPath,
          })
        )
      ).toBe('invalid_state')

      // A branch switch is picked up by the fingerprint-gated refresh.
      git(f.repoPath, ['checkout', '-q', '-b', 'feature/next'])
      await f.service.refreshRepo({ scope, repoId: repo.id })
      const refreshed = f.service.getWorktree(scope, primary.id)
      expect(refreshed.headRef).toBe('refs/heads/feature/next')
      expect(refreshed.version).toBe(primary.version + 1)
      expect(refreshed.generation).toBe(primary.generation)
    } finally {
      f.cleanup()
    }
  })

  test('a branch switched in a terminal is what the project checkout lists', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const listed = async () => {
        await f.service.followCheckouts()
        return f.service.listWorktrees({ scope, repoId: repo.id })[0]!
      }
      const before = await listed()
      git(f.repoPath, ['checkout', '-q', '-b', 'feature/next'])
      expect((await listed()).headRef).toBe('refs/heads/feature/next')
      git(f.repoPath, ['commit', '-q', '--allow-empty', '-m', 'more'])
      const sha = git(f.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      const moved = await listed()
      expect(moved).toMatchObject({ headSha: sha, generation: before.generation })
      // Nothing moved: nothing is written, also once the tip is packed away.
      git(f.repoPath, ['pack-refs', '--all'])
      expect((await listed()).version).toBe(moved.version)
      git(f.repoPath, ['checkout', '-q', '--detach'])
      const detached = await listed()
      expect(detached.headRef).toBeUndefined()
      expect(detached.headSha).toBe(sha)
      expect((await listed()).version).toBe(detached.version)
    } finally {
      f.cleanup()
    }
  })

  test('a worktree of a repository without commits says that it has none', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      git(f.repoPath, ['checkout', '-q', '--orphan', 'empty'])
      const refused = (baseRef: string, branchName: string) =>
        f.service
          .createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef,
            branchName,
            worktreeBaseDir: join(f.dataDir, 'workspace'),
          })
          .then(
            () => '',
            (error) => (error as WorktreeError).message
          )
      expect(await refused('HEAD', 'adea/one')).toContain('has no commits yet')
      git(f.repoPath, ['checkout', '-q', '-f', 'main'])
      expect(await refused('no-such-branch', 'adea/two')).toBe('base ref not found: no-such-branch')
    } finally {
      f.cleanup()
    }
  })

  test('two starts at once on a new project make one primary record', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const store = join(f.dataDir, 'dev-runtime', 'worktrees', 'worktrees.json')
      rmSync(store)
      const ensure = () => f.service.ensurePrimaryWorktree({ scope, repoId: repo.id })
      const [first, second] = await Promise.all([ensure(), ensure()])
      expect(second!.id).toBe(first!.id)
      expect(f.service.listWorktrees({ scope, repoId: repo.id })).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })

  test('a project folder replaced and added again gives its primary record the new folder', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const [before] = f.service.listWorktrees({ scope, repoId: repo.id })
      renameSync(f.repoPath, join(f.root, 'old'))
      initRepo(f.repoPath)
      const { identity } = directoryIdentity(f.repoPath)
      // What adding the folder again records on the repository.
      createRepoRegistryStore(f.dataDir).upsert({ ...repo, rootIdentity: identity })
      const after = await f.service.ensurePrimaryWorktree({ scope, repoId: repo.id })
      expect(after).toMatchObject({ id: before!.id, rootIdentity: { inode: identity.inode } })
    } finally {
      f.cleanup()
    }
  })

  test('a missing project folder is named as missing', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      rmSync(f.repoPath, { recursive: true })
      await expect(
        f.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: f.workspace,
        })
      ).rejects.toMatchObject({
        code: 'not_found',
        message: `Project folder is missing: ${f.repoPath}`,
      })
    } finally {
      f.cleanup()
    }
  })

  test('a folder registration has a primary worktree record without a branch, and no worktrees', async () => {
    const f = fixture()
    try {
      const folder = join(f.workspace, 'notes')
      mkdirSync(folder)
      const bookmark = f.roots.mint({
        scope,
        label: 'Notes',
        kind: 'directory',
        absolutePath: folder,
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: folder,
        bookmarkId: bookmark.id,
      })
      const [checkout, ...others] = f.service.listWorktrees({ scope, repoId: repo.id })
      expect(others).toEqual([])
      expect(checkout).toMatchObject({ kind: 'primary', canonicalRoot: realpathSync(folder) })
      expect(checkout?.headRef ?? checkout?.headSha).toBeUndefined()
      await expect(
        f.service.createWorktree({
          scope,
          projectId: projectIdA,
          repoId: repo.id,
          baseRef: 'HEAD',
          worktreeBaseDir: f.workspace,
        })
      ).rejects.toMatchObject({
        code: 'invalid_state',
        message: 'This folder is not a Git repository of its own, so it has no worktrees.',
      })
    } finally {
      f.cleanup()
    }
  })

  test('the primary refuses archive, cleanup, merge-back, and rename with typed codes', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const primary = f.service
        .listWorktrees({ scope, repoId: repo.id })
        .find((record) => record.kind === 'primary')!
      expect(
        await codeOf(() =>
          f.service.archiveWorktree({
            scope,
            worktreeId: primary.id,
            expectedGeneration: primary.generation,
          })
        )
      ).toBe('invalid_state')
      expect(
        await codeOf(() =>
          f.service.planCleanup({
            scope,
            worktreeId: primary.id,
            expectedGeneration: primary.generation,
            selectedSteps: ['quarantine_worktree'],
          })
        )
      ).toBe('invalid_state')
      expect(
        await codeOf(() =>
          f.service.merge.plan({
            scope,
            worktreeId: primary.id,
            expectedGeneration: primary.generation,
            targetRef: 'main',
            commitMessage: 'merge',
          })
        )
      ).toBe('invalid_state')
      expect(
        await codeOf(() =>
          f.service.resumeCleanup({ scope, worktreeId: primary.id, jobId: 'job-1' })
        )
      ).toBe('invalid_state')
      expect(
        await codeOf(() =>
          f.service.renameWorktree({
            scope,
            worktreeId: primary.id,
            expectedVersion: primary.version,
            title: 'Main',
          })
        )
      ).toBe('invalid_state')
      // Nothing moved.
      expect(f.service.getWorktree(scope, primary.id)).toEqual(primary)
      // Leases still work: terminals and harnesses run in the primary.
      const lease = f.service.leases.acquire({
        scope,
        worktreeId: primary.id,
        expectedGeneration: primary.generation,
        ownerKind: 'terminal',
        ownerId: 'terminal:primary',
      })
      expect(lease.worktreeId).toBe(primary.id)
    } finally {
      f.cleanup()
    }
  })

  test('rename sets a local title on managed worktrees under the expected version', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      expect(worktree.kind).toBe('managed')
      const renamed = f.service.renameWorktree({
        scope,
        worktreeId: worktree.id,
        expectedVersion: worktree.version,
        title: '  Fix the login flow  ',
      })
      expect(renamed.title).toBe('Fix the login flow')
      expect(renamed.version).toBe(worktree.version + 1)
      expect(renamed.generation).toBe(worktree.generation)
      expect(
        await codeOf(() =>
          f.service.renameWorktree({
            scope,
            worktreeId: worktree.id,
            expectedVersion: worktree.version,
            title: 'stale',
          })
        )
      ).toBe('stale_version')
      expect(
        await codeOf(() =>
          f.service.renameWorktree({
            scope,
            worktreeId: worktree.id,
            expectedVersion: renamed.version,
            title: 'bad\u0007title',
          })
        )
      ).toBe('invalid_state')
      const cleared = f.service.renameWorktree({
        scope,
        worktreeId: worktree.id,
        expectedVersion: renamed.version,
        title: '',
      })
      expect(cleared.title).toBeUndefined()
    } finally {
      f.cleanup()
    }
  })

  test('diffSummary counts tracked changes against the base or HEAD, counts only', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const primary = f.service
        .listWorktrees({ scope, repoId: repo.id })
        .find((record) => record.kind === 'primary')!
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      // Managed: a committed change plus an unstaged edit, both vs the base.
      writeFileSync(join(worktree.canonicalRoot, 'new.txt'), 'one\ntwo\n')
      git(worktree.canonicalRoot, ['add', 'new.txt'])
      git(worktree.canonicalRoot, ['commit', '-qm', 'add new'])
      writeFileSync(join(worktree.canonicalRoot, 'README.md'), 'changed\n')
      // Primary: an unstaged edit vs HEAD.
      writeFileSync(join(f.repoPath, 'README.md'), '# fixture\nmore\n')
      const summaries = await f.service.diffSummary({
        scope,
        worktreeIds: [worktree.id, primary.id, worktree.id],
      })
      expect(summaries).toEqual([
        { worktreeId: worktree.id, added: 3, removed: 1, filesChanged: 2 },
        { worktreeId: primary.id, added: 1, removed: 0, filesChanged: 1 },
      ])
      expect(
        await codeOf(() =>
          f.service.diffSummary({ scope, worktreeIds: ['00000000-0000-4000-8000-0000000000ff'] })
        )
      ).toBe('not_found')
      expect(
        await codeOf(() =>
          f.service.diffSummary({
            scope,
            worktreeIds: Array.from({ length: 51 }, () => worktree.id),
          })
        )
      ).toBe('limit_exceeded')
    } finally {
      f.cleanup()
    }
  })
})

describe('diffSummary fan-out', () => {
  test('runs at most four checkouts at once and answers in request order', async () => {
    const f = fixture()
    const realSpawn = Bun.spawn
    const diffs = { running: 0, peak: 0, started: 0 }
    try {
      const repo = await f.registerRepo()
      const primary = f.service
        .listWorktrees({ scope, repoId: repo.id })
        .find((record) => record.kind === 'primary')!
      const managed: string[] = []
      for (let at = 0; at < 5; at += 1) {
        const { worktree } = await f.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: f.workspace,
        })
        writeFileSync(join(worktree.canonicalRoot, 'README.md'), `# fixture\nedit ${at}\n`)
        managed.push(worktree.id)
      }
      Bun.spawn = ((command: unknown, ...rest: unknown[]) => {
        const argv = Array.isArray(command) ? command.map(String) : []
        const proc = (realSpawn as (...args: unknown[]) => ReturnType<typeof realSpawn>)(
          command,
          ...rest
        )
        if (argv.includes('--numstat')) {
          diffs.started += 1
          diffs.running += 1
          diffs.peak = Math.max(diffs.peak, diffs.running)
          void proc.exited.finally(() => {
            diffs.running -= 1
          })
        }
        return proc
      }) as unknown as typeof Bun.spawn
      const requested = [...managed.slice(0, 3), primary.id, ...managed.slice(3)]
      const summaries = await f.service.diffSummary({ scope, worktreeIds: requested })
      expect(summaries).toEqual(
        requested.map((worktreeId) =>
          worktreeId === primary.id
            ? { worktreeId, added: 0, removed: 0, filesChanged: 0 }
            : { worktreeId, added: 1, removed: 0, filesChanged: 1 }
        )
      )
      expect(diffs.started).toBe(6)
      // Four workers start their first diff together, so the bound is reached and never passed.
      expect(diffs.peak).toBe(4)
    } finally {
      Bun.spawn = realSpawn
      f.cleanup()
    }
  }, 60_000)
})

describe('create worktree from an updated base', () => {
  test('happy path: isolated worktree + terminal lease, primary untouched', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const primaryHead = git(f.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      const result = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
        idempotencyKey: 'create-1',
      })
      expect(result.worktree.lifecycle).toBe('ready')
      expect(result.worktree.provenance).toBe('adea')
      expect(result.worktree.baseSha).toBe(primaryHead)
      expect(result.worktree.branchRef).toBe(`refs/heads/adea/${result.name}`)
      // Startup terminal lease exists.
      expect(f.service.leases.list(result.worktree.id)).toHaveLength(1)
      // The primary checkout was never touched.
      expect(git(f.repoPath, ['rev-parse', 'HEAD']).stdout.trim()).toBe(primaryHead)
      expect(git(f.repoPath, ['status', '--porcelain']).stdout.trim()).toBe('')
    } finally {
      f.cleanup()
    }
  })

  test('updateBase fetches the configured remote; the base carries the new commit', async () => {
    const dir = scratch('adea-service-remote-')
    try {
      // origin: bare; seed: clone that advances origin; primary: stale clone.
      const origin = join(dir, 'origin.git')
      git(dir, ['init', '--bare', '-b', 'main', origin])
      const seed = join(dir, 'seed')
      git(dir, ['clone', '-q', origin, seed])
      writeFileSync(join(seed, 'README.md'), '# fixture\n')
      git(seed, ['add', '.'])
      git(seed, ['commit', '-qm', 'initial'])
      git(seed, ['push', '-q', 'origin', 'main'])
      mkdirSync(join(dir, 'workspace'))
      const primary = join(dir, 'workspace', 'primary')
      git(dir, ['clone', '-q', origin, primary])
      git(primary, ['config', 'core.hooksPath', '/dev/null'])

      const f = fixture()
      const wsBookmark = f.roots.mint({
        scope,
        label: 'Remote workspace',
        kind: 'repository',
        absolutePath: join(dir, 'workspace'),
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: primary,
        bookmarkId: wsBookmark.id,
        remote: 'origin',
      })

      // Advance origin from the seed clone; the primary knows nothing yet.
      writeFileSync(join(seed, 'upstream.txt'), 'new upstream commit\n')
      git(seed, ['add', '.'])
      git(seed, ['commit', '-qm', 'upstream work'])
      git(seed, ['push', '-q', 'origin', 'main'])
      const upstreamSha = git(seed, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()

      const result = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'origin/main',
        worktreeBaseDir: join(dir, 'workspace'),
        updateBase: true,
      })
      expect(result.worktree.baseSha).toBe(upstreamSha)
      f.cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    // This case seeds a clone, pushes from a second clone, and fetches with
    // `updateBase` — several real git subprocesses. `bun test` runs every file
    // on one shared thread, so under the file's other git work it exceeds
    // bun's 5s default and was reported as a red that never reproduced in
    // isolation (1.8s alone). A generous explicit timeout keeps the signal
    // honest without weakening the default for the rest of the suite.
  }, 30_000)

  // adea#343: offline, or a dead forge, never blocks Worktree mode. The worktree starts from the
  // local base and the result names the remote it may be behind.
  test('an unreachable remote starts the worktree from the local base', async () => {
    const dir = scratch('adea-service-badremote-')
    try {
      const primary = initRepo(join(dir, 'workspace', 'primary'))
      git(primary, ['remote', 'add', 'origin', join(dir, 'no-such-forge.git')])
      const localSha = git(primary, ['rev-parse', 'main']).stdout.trim()
      const f = fixture()
      const wsBookmark = f.roots.mint({
        scope,
        label: 'WS',
        kind: 'repository',
        absolutePath: join(dir, 'workspace'),
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: primary,
        bookmarkId: wsBookmark.id,
        remote: 'origin',
      })
      // The default (no updateBase) fetches too: the New session path.
      const local = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        branchName: 'adea/offline-one',
        worktreeBaseDir: join(dir, 'workspace'),
      })
      expect(local.worktree.baseSha).toBe(localSha)
      expect(local.baseNotUpdated).toEqual({ remote: 'origin' })
      // A remote-tracking base the fetch never brought starts from the local branch.
      const tracking = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'origin/main',
        branchName: 'adea/offline-two',
        worktreeBaseDir: join(dir, 'workspace'),
        updateBase: true,
      })
      expect(tracking.worktree.baseSha).toBe(localSha)
      expect(tracking.baseNotUpdated).toEqual({ remote: 'origin' })
      // A base that exists nowhere still refuses typed, and creates nothing more.
      const code = await f.service
        .createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'origin/no-such-branch',
          branchName: 'adea/offline-three',
          worktreeBaseDir: join(dir, 'workspace'),
        })
        .then(
          () => '',
          (error) => (error as WorktreeError).code
        )
      expect(code).toBe('base_not_found')
      expect(managedAndExternal(f.service.listWorktrees({ scope, repoId: repo.id }))).toHaveLength(
        2
      )
      f.cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('an idempotency key prevents duplicate worktrees after a retry', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const input = {
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
        idempotencyKey: 'retry-safe',
      }
      const first = await f.service.createWorktree(input)
      const second = await f.service.createWorktree(input)
      expect(second.worktree.id).toBe(first.worktree.id)
      expect(managedAndExternal(f.service.listWorktrees({ scope, repoId: repo.id }))).toHaveLength(
        1
      )
    } finally {
      f.cleanup()
    }
  })

  test('collisions: existing paths and branches refuse typed', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      // Path collision with an existing sibling.
      mkdirSync(join(f.workspace, 'take-my-name'))
      expect(
        await codeOf(() =>
          f.service.createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: f.workspace,
            destinationName: 'take-my-name',
          })
        )
      ).toBe('path_collision')
      rmSync(join(f.workspace, 'take-my-name'), { recursive: true, force: true })

      // Branch collision (retirement refusal is covered end-to-end in the
      // complete-and-clean suite: the cleaned name is retired and reuse
      // refuses with name_collision).
      git(f.repoPath, ['branch', 'adea/explicit'])
      expect(
        await codeOf(() =>
          f.service.createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: f.workspace,
            destinationName: 'explicit',
          })
        )
      ).toBe('name_collision')

      // A branch and a branch below it can't both exist: the message names the one in the way.
      for (const branchName of ['adea/explicit/more', 'adea'])
        await expect(
          f.service.createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: f.workspace,
            branchName,
          })
        ).rejects.toMatchObject({
          code: 'name_collision',
          message: expect.stringContaining('beside the branch "adea/explicit"'),
        })
    } finally {
      f.cleanup()
    }
  })

  test('a new checkout has its index refreshed once the files have aged', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const service = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        settleIndexMs: INDEX_SETTLE_MS,
      })
      const { worktree } = await service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      const written = () => {
        const index = join(f.repoPath, '.git', 'worktrees', worktree.name, 'index')
        return Math.floor(statSync(index).mtimeMs / 1_000)
      }
      const file = statSync(join(worktree.canonicalRoot, 'README.md')).mtimeMs
      // Written in a later second than every file, so git trusts their times.
      await until(() => written() > Math.floor(file / 1_000), 'the index to be refreshed', 5_000)
    } finally {
      f.cleanup()
    }
  })

  test('a generated name skips branches that are already here or on a remote', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const head = git(f.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      // Every plain name is taken: half by local branches, half by a teammate's.
      const refs = WORKTREE_NAME_POOL.map((name, index) => {
        const at = index % 2 ? 'refs/heads' : 'refs/remotes/origin'
        return `${head} ${at}/adea/${normalizeWorktreeName(name)}\n`
      })
      writeFileSync(join(f.repoPath, '.git', 'packed-refs'), refs.toSorted().join(''))
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      expect(worktree.name).toEndWith('-2')
    } finally {
      f.cleanup()
    }
  })

  test('a checkout that fails gives its branch name back', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      writeFileSync(join(f.repoPath, '.gitattributes'), 'big filter=big\n')
      writeFileSync(join(f.repoPath, 'big'), 'data\n')
      git(f.repoPath, ['add', '.'])
      git(f.repoPath, ['commit', '-q', '-m', 'a filtered file'])
      // A required filter that cannot run, as LFS without its server.
      git(f.repoPath, ['config', 'filter.big.required', 'true'])
      git(f.repoPath, ['config', 'filter.big.smudge', 'false'])
      const create = () =>
        f.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          branchName: 'mine',
          worktreeBaseDir: f.workspace,
        })
      await expect(create()).rejects.toThrow('smudge filter')
      expect(git(f.repoPath, ['branch', '--list', 'mine']).stdout).toBe('')
      git(f.repoPath, ['config', 'filter.big.smudge', 'cat'])
      expect((await create()).worktree.branchRef).toBe('refs/heads/mine')
    } finally {
      f.cleanup()
    }
  })

  test('an unauthorized base directory is refused before any mutation', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const outside = scratch('adea-outside-')
      expect(
        await codeOf(() =>
          f.service.createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: outside,
          })
        )
      ).toBe('unauthorized_root')
    } finally {
      f.cleanup()
    }
  })
})

describe('adoption and archive', () => {
  test('adopting one checkout twice at once makes one record', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const worktreePath = join(f.workspace, 'mine')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', worktreePath])
      const adopt = () =>
        f.service.adoptWorktree({ scope, repoId: repo.id, projectId: projectIdA, worktreePath })
      const settled = await Promise.allSettled([adopt(), adopt()])
      expect(settled.map((entry) => entry.status).toSorted()).toEqual(['fulfilled', 'rejected'])
      const listed = f.service.listWorktrees({ scope, repoId: repo.id })
      expect(listed.filter((entry) => entry.kind === 'external')).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })

  test('adopts a proven external worktree; cleanup blocks on external ownership', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const external = join(f.workspace, 'external-wt')
      git(f.repoPath, ['worktree', 'add', external, '-b', 'external-branch'])
      const adopted = await f.service.adoptWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        worktreePath: external,
      })
      expect(adopted.provenance).toBe('external')
      expect(adopted.lifecycle).toBe('ready')
      expect(adopted.branchRef).toBe('refs/heads/external-branch')

      // Archive is lossless.
      const archived = f.service.archiveWorktree({
        scope,
        worktreeId: adopted.id,
        expectedGeneration: adopted.generation,
      })
      expect(archived.archived).toBe(true)
      expect(existsSync(join(external, 'README.md'))).toBe(true)
      const restored = f.service.unarchiveWorktree({
        scope,
        worktreeId: adopted.id,
        expectedGeneration: archived.generation,
      })
      expect(restored.archived).toBe(false)

      // External worktrees can never enter managed deletion.
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: adopted.id,
        expectedGeneration: restored.generation,
        selectedSteps: [],
      })
      expect(plan.blockers.map((blocker) => blocker.code)).toContain('external_ownership')
    } finally {
      f.cleanup()
    }
  })

  test('fingerprint-gated refresh: no-op stays unchanged, external mutation rescans', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      // The first explicit refresh absorbs the admin delta the creation
      // itself produced (the create-time refresh ran before `worktree add`).
      await f.service.refreshRepo({ scope, repoId: repo.id })
      // Consecutive no-op refreshes are no-ops: no rescan, no subprocess storm.
      expect((await f.service.refreshRepo({ scope, repoId: repo.id })).changed).toBe(false)
      expect((await f.service.refreshRepo({ scope, repoId: repo.id })).changed).toBe(false)

      // An out-of-band worktree changes the admin state → one rescan.
      git(f.repoPath, ['worktree', 'add', join(f.workspace, 'manual'), '-b', 'manual'])
      expect((await f.service.refreshRepo({ scope, repoId: repo.id })).changed).toBe(true)
    } finally {
      f.cleanup()
    }
  })
})

describe('bootstrap and failure retention', () => {
  test('a failed bootstrap leaves the worktree inspectable and retryable', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const workflow = {
        id: 'wf',
        version: 1,
        steps: [
          { id: 'fail', argv: [process.execPath, '-e', 'process.exit(3)'] },
          { id: 'never', argv: [process.execPath, '-e', 'process.exit(0)'] },
        ],
      }
      const approvalRecord = {
        method: 'owner_dialog' as const,
        reference: 'consent',
        approvedAt: new Date().toISOString(),
        canonicalRepoRoot: (await f.registerRepo()).canonicalRoot,
        workflowDigest: workflowDigest(workflow),
        workflowVersion: 1,
        scope,
      }

      await expect(
        f.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: f.workspace,
          bootstrapWorkflow: workflow,
          bootstrapApproval: approvalRecord,
        })
      ).rejects.toMatchObject({ code: 'bootstrap_failed' })

      // Exactly one record: failed, inspectable, never deleted.
      const records = managedAndExternal(f.service.listWorktrees({ scope, repoId: repo.id }))
      expect(records).toHaveLength(1)
      const record = records[0]
      expect(record.lifecycle).toBe('failed')
      expect(record.failure).toContain('bootstrap failed')
      expect(existsSync(join(record.canonicalRoot, 'README.md'))).toBe(true)

      // Retry with a corrected workflow (same binding path) completes.
      const fixed = {
        ...workflow,
        steps: [{ id: 'ok', argv: [process.execPath, '-e', 'process.exit(0)'] }],
      }
      approvalRecord.workflowDigest = workflowDigest(fixed)
      f.service.bindBootstrap({ worktreeId: record.id, workflow: fixed, approval: approvalRecord })
      const retried = await f.service.retryBootstrap({ scope, worktreeId: record.id })
      expect(retried.lifecycle).toBe('ready')
      expect(retried.bootstrap.state).toBe('completed')
    } finally {
      f.cleanup()
    }
  })
})

test('a setup the app ended in the middle of has failed after a restart', async () => {
  const f = fixture()
  try {
    const { worktree } = await cleanWorktree(f)
    // The record as a kill during the setup leaves it.
    const file = join(f.dataDir, 'dev-runtime', 'worktrees', 'worktrees.json')
    const envelope = JSON.parse(readFileSync(file, 'utf8'))
    const stored = envelope.records.find((entry: { id: string }) => entry.id === worktree.id)
    stored.lifecycle = 'bootstrapping'
    stored.bootstrap = { state: 'running', workflowId: 'setup', workflowDigest: 'digest' }
    writeFileSync(file, JSON.stringify(envelope))

    const restarted = createRestartedWorktreeService({
      dataDir: f.dataDir,
      runtimeNodeId: scope.runtimeNodeId,
      roots: f.roots,
      clock: () => new Date(),
    })
    expect(restarted.getWorktree(scope, worktree.id)).toMatchObject({
      lifecycle: 'failed',
      bootstrap: { state: 'failed', workflowId: 'setup' },
      failure: 'Setup was interrupted when Adea stopped.',
    })
    expect(existsSync(join(worktree.canonicalRoot, 'README.md'))).toBe(true)
  } finally {
    f.cleanup()
  }
})

/** Ends a process of its own in the middle of a create, once Git has written the checkout. */
async function killedCreate(f: ReturnType<typeof fixture>, branchName: string): Promise<string> {
  const repo = await f.registerRepo()
  // The Git of that process: it makes the worktree, then ends the app before Git's answer counts.
  const bin = join(f.root, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\n"${Bun.which('git')}" "$@" || exit $?\ncase "$*" in *"worktree add"*) kill -9 "$PPID" ;; esac\n`
  )
  chmodSync(join(bin, 'git'), 0o755)
  const source = (path: string) =>
    JSON.stringify(new URL(`../shell/src/dev-runtime/${path}`, import.meta.url).pathname)
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      '-e',
      `import { createOwnerApprovalVerifier } from ${source('authority.ts')}
       import { createRootBookmarkAuthority } from ${source('roots.ts')}
       import { createWorktreeService } from ${source('worktrees/service.ts')}
       const input = JSON.parse(process.argv.at(-1))
       const roots = createRootBookmarkAuthority({
         dataDir: input.dataDir,
         approvalVerifier: createOwnerApprovalVerifier({ dataDir: input.dataDir }),
       })
       const service = createWorktreeService({
         dataDir: input.dataDir, runtimeNodeId: input.create.scope.runtimeNodeId, roots, clock: () => new Date(),
       })
       await service.createWorktree(input.create)
       console.log('made')`,
      JSON.stringify({
        dataDir: f.dataDir,
        create: {
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: f.workspace,
          branchName,
          destinationName: 'cut-off',
        },
      }),
    ],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    stderr: 'inherit',
    timeout: 60_000,
  })
  expect({ out: child.stdout.toString(), signal: child.signalCode }).toEqual({
    out: '',
    signal: 'SIGKILL',
  })
  return repo.id
}

test('a worktree the app ended in the middle of making is listed after a restart', async () => {
  const f = fixture()
  try {
    const repoId = await killedCreate(f, 'feature/cut-off')
    const restarted = createRestartedWorktreeService({
      dataDir: f.dataDir,
      runtimeNodeId: scope.runtimeNodeId,
      roots: f.roots,
      clock: () => new Date(),
    })
    await restarted.interruptedCreates
    const [record, ...others] = managedAndExternal(restarted.listWorktrees({ scope, repoId }))
    expect(others).toEqual([])
    expect(record).toMatchObject({
      name: 'cut-off',
      branchRef: 'refs/heads/feature/cut-off',
      lifecycle: 'ready',
    })
    expect(git(record!.canonicalRoot, ['status', '--porcelain']).stdout).toBe('')
  } finally {
    f.cleanup()
  }
})

test('finishing an interrupted worktree adds its missing files and never replaces one', async () => {
  const f = fixture()
  try {
    writeFileSync(join(f.repoPath, 'second.txt'), 'second\n')
    git(f.repoPath, ['add', '.'])
    git(f.repoPath, ['commit', '-m', 'second'])
    const repoId = await killedCreate(f, 'feature/half')
    const root = join(f.workspace, 'cut-off')
    // As a Git that ended before its index leaves it, and a file changed by hand since.
    rmSync(git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).stdout.trim())
    rmSync(join(root, 'second.txt'))
    writeFileSync(join(root, 'README.md'), 'typed since\n')
    writeFileSync(join(root, 'mine.txt'), 'mine\n')
    const restarted = createRestartedWorktreeService({
      dataDir: f.dataDir,
      runtimeNodeId: scope.runtimeNodeId,
      roots: f.roots,
      clock: () => new Date(),
    })
    await restarted.interruptedCreates
    const [record] = managedAndExternal(restarted.listWorktrees({ scope, repoId }))
    expect(record).toMatchObject({
      name: 'cut-off',
      lifecycle: 'failed',
      failure: 'Setup was interrupted when Adea stopped.',
    })
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('typed since\n')
    expect(readFileSync(join(root, 'mine.txt'), 'utf8')).toBe('mine\n')
    expect(readFileSync(join(root, 'second.txt'), 'utf8')).toBe('second\n')
  } finally {
    f.cleanup()
  }
})

test('a setup can be run again after a restart, as it is approved now', async () => {
  const f = fixture()
  try {
    const repo = await f.registerRepo()
    const steps = (exit: number) => [
      { id: 'step', argv: [process.execPath, '-e', `process.exit(${exit})`] },
    ]
    const setup = (exit: number) => {
      const workflow = { id: 'setup', version: 1, steps: steps(exit) }
      const approval = {
        method: 'owner_setting' as const,
        reference: 'project-actions:1',
        approvedAt: new Date().toISOString(),
        canonicalRepoRoot: repo.canonicalRoot,
        workflowDigest: workflowDigest(workflow),
        workflowVersion: 1,
        scope,
      }
      return { workflow, approval }
    }
    const start = (resolveBootstrap: () => ReturnType<typeof setup> | undefined) =>
      createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        clock: () => new Date(),
        resolveBootstrap,
      })
    await expect(
      start(() => setup(3)).createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
    ).rejects.toMatchObject({ code: 'bootstrap_failed' })
    const [failed] = managedAndExternal(f.service.listWorktrees({ scope, repoId: repo.id }))
    const retry = { scope, worktreeId: failed!.id }
    // Not approved any more: nothing runs.
    expect(await codeOf(() => start(() => undefined).retryBootstrap(retry))).toBe(
      'bootstrap_denied'
    )
    expect(await start(() => setup(0)).retryBootstrap(retry)).toMatchObject({
      lifecycle: 'ready',
      bootstrap: { state: 'completed', workflowDigest: setup(0).approval.workflowDigest },
    })
  } finally {
    f.cleanup()
  }
})

test('a worktree is not called failed because its audit line could not be written', async () => {
  const f = fixture()
  try {
    const repo = await f.registerRepo()
    const service = createRestartedWorktreeService({
      dataDir: f.dataDir,
      runtimeNodeId: scope.runtimeNodeId,
      roots: f.roots,
      clock: () => new Date(),
      audit: {
        append() {
          throw new Error('ENOSPC')
        },
      },
    })
    const { worktree } = await service.createWorktree({
      scope,
      repoId: repo.id,
      projectId: projectIdA,
      baseRef: 'main',
      worktreeBaseDir: f.workspace,
    })
    expect(worktree.lifecycle).toBe('ready')
  } finally {
    f.cleanup()
  }
})

async function cleanWorktree(f: Awaited<ReturnType<typeof fixture>>) {
  const repo = await f.registerRepo()
  const created = await f.service.createWorktree({
    scope,
    repoId: repo.id,
    projectId: projectIdA,
    baseRef: 'main',
    worktreeBaseDir: f.workspace,
  })
  const worktree = created.worktree
  // Clean and "pushed": the branch sits at the same commit as its upstream,
  // so ahead/behind are zero and push state is known.
  git(f.repoPath, ['branch', '--set-upstream-to=main', `adea/${worktree.name}`])
  // Release the startup terminal lease so no live leases remain.
  const lease = f.service.leases.list(worktree.id)[0]
  f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: lease.lease.id })
  return { repo, worktree }
}

describe('complete-and-clean', () => {
  test('preflight blocks destructive plans on unpushed and leased state', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const created = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      const worktree = created.worktree

      // Unpushed commits (no upstream) and the live startup lease both block.
      writeFileSync(join(worktree.canonicalRoot, 'work.txt'), 'local work\n')
      git(worktree.canonicalRoot, ['add', '.'])
      git(worktree.canonicalRoot, ['commit', '-m', 'local'])
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(plan.blockers.map((blocker) => blocker.code)).toContain('unpushed')
      expect(plan.blockers.map((blocker) => blocker.code)).toContain('leased')

      // Dirty state: the plan carries the blocker so the UI can show exactly
      // what refuses destructive steps.
      writeFileSync(join(worktree.canonicalRoot, 'dirty.txt'), 'dirty\n')
      const dirtyPlan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(dirtyPlan.blockers.map((blocker) => blocker.code)).toContain('dirty')
    } finally {
      f.cleanup()
    }
  })

  test('a narrowed non-destructive plan commits under blockers without deleting the worktree', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      // Dirty state blocks every destructive step but not the narrowed plan.
      writeFileSync(join(worktree.canonicalRoot, 'dirty.txt'), 'dirty\n')
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['prune_retained_data'],
      })
      expect(plan.blockers.map((blocker) => blocker.code)).toContain('dirty')
      expect(plan.selectedSteps).toEqual(['prune_retained_data'])
      const result = await f.service.commitCleanup({ scope, plan, digest: plan.digest })
      expect(result.state).toBe('completed')
      expect(result.stepResults).toEqual([
        {
          step: 'prune_retained_data',
          state: 'completed',
          detail: 'dependency templates are cleared through the template cache',
        },
      ])
      // The canonical gate permitted the narrowed plan; nothing was deleted
      // or quarantined.
      expect(existsSync(worktree.canonicalRoot)).toBe(true)
      expect(existsSync(join(worktree.canonicalRoot, 'dirty.txt'))).toBe(true)
      expect(
        git(f.repoPath, ['worktree', 'list', '--porcelain']).stdout.includes(worktree.canonicalRoot)
      ).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('complete-and-clean executes proven steps, retires the name, and cleans', async () => {
    const f = fixture()
    try {
      const { repo, worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
      })
      expect(plan.blockers).toHaveLength(0)
      const result = await f.service.commitCleanup({ scope, plan, digest: plan.digest })
      expect(result.state).toBe('completed')

      // The checkout is gone, git registration is gone, the name is retired.
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
      expect(
        git(f.repoPath, ['worktree', 'list', '--porcelain']).stdout.includes(worktree.canonicalRoot)
      ).toBe(false)
      expect(f.service.retiredNames(scope, repo.id).names).toContain(worktree.name)

      // The retired name can never come back.
      mkdirSync(join(f.workspace, worktree.name), { recursive: true })
      expect(
        await codeOf(() =>
          f.service.createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: f.workspace,
            destinationName: worktree.name,
          })
        )
      ).toBe('name_collision')
    } finally {
      f.cleanup()
    }
  })

  test('a branch name git does not allow is refused in one line, and makes nothing', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const before = readdirSync(f.workspace)
      for (const branchName of ['-dash', 'fix with spaces', 'bad..name', '@{-1}']) {
        const refusal = await f.service
          .createWorktree({
            scope,
            repoId: repo.id,
            projectId: projectIdA,
            baseRef: 'main',
            worktreeBaseDir: f.workspace,
            branchName,
          })
          .catch((error: unknown) => error)
        expect(refusal).toMatchObject({
          code: 'invalid_state',
          message: `git does not allow the branch name "${branchName}"`,
        })
      }
      expect(readdirSync(f.workspace)).toEqual(before)
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
        branchName: 'refs/heads/ünï/日本',
      })
      expect(git(worktree.canonicalRoot, ['branch', '--show-current']).stdout.trim()).toBe(
        'ünï/日本'
      )
      expect(worktree.branchRef).toBe('refs/heads/ünï/日本')
    } finally {
      f.cleanup()
    }
  })

  test('plan drift between plan and commit refuses with plan_stale, keeping data', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      // Drift: an untracked file appears after the plan.
      writeFileSync(join(worktree.canonicalRoot, 'late.txt'), 'surprise\n')
      await expect(
        f.service.commitCleanup({ scope, plan, digest: plan.digest })
      ).rejects.toMatchObject({
        code: 'plan_stale',
      })
      expect(existsSync(join(worktree.canonicalRoot, 'README.md'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('a digest mismatch refuses the commit before any side effect', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      await expect(
        f.service.commitCleanup({ scope, plan, digest: 'e'.repeat(64) })
      ).rejects.toMatchObject({
        code: 'plan_stale',
      })
      expect(existsSync(worktree.canonicalRoot)).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test("the sidebar's Delete runs to the end on a clean worktree", async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      let asked: readonly string[] = []
      await planWorktreeCleanup(
        {
          execute: async (command) => {
            asked = (command.body as { allowedSteps: string[] }).allowedSteps
            throw new Error('only the request is read here')
          },
        },
        scope,
        { id: worktree.id, generation: worktree.generation } as Parameters<
          typeof planWorktreeCleanup
        >[2]
      )
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: asked as Parameters<typeof f.service.planCleanup>[0]['selectedSteps'],
      })
      expect(plan.blockers).toEqual([])
      const result = await f.service.commitCleanup({ scope, plan, digest: plan.digest })
      expect(result.state).toBe('completed')
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('an unknown cleanup resource fails ownership-unproven', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['stop_owned_resource'],
        selectedResourceIds: ['res-1'],
      })
      await expect(
        f.service.commitCleanup({ scope, plan, digest: plan.digest })
      ).rejects.toMatchObject({
        code: 'ownership_unproven',
      })
    } finally {
      f.cleanup()
    }
  })

  test('crash after quarantine rolls back safely after service restart with per-step results', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
      })

      // Simulate a crash after quarantine journaled completion but before the
      // record updated: journal the step, perform the rename, stop there.
      const journal = createCleanupJournal({
        file: join(f.dataDir, 'dev-runtime', 'worktrees', 'journal', `${plan.planId}.jsonl`),
      })
      journal.append({
        jobId: plan.planId,
        worktreeId: worktree.id,
        seq: 1,
        step: 'quarantine',
        state: 'started',
      })
      const identity = directoryIdentity(worktree.canonicalRoot)
      const moved = await import('../shell/src/dev-runtime/worktrees/trash').then((trash) =>
        trash.quarantineWorktree({
          worktreeId: worktree.id,
          worktreePath: worktree.canonicalRoot,
          repoPath: f.repoPath,
          expectedIdentity: {
            device: identity.identity.device ?? '',
            inode: identity.identity.inode ?? '',
          },
        })
      )
      journal.append({
        jobId: plan.planId,
        worktreeId: worktree.id,
        seq: 2,
        step: 'quarantine',
        state: 'completed',
        result: {
          trashRoot: moved.trashRoot,
          entryName: moved.entryName,
          identity: {
            device: identity.identity.device ?? '',
            inode: identity.identity.inode ?? '',
          },
        },
      })

      // Restart the coordinator: durable job metadata and the fsynced journal
      // are the only recovery inputs; no in-memory plan is reused.
      const restarted = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        clock: () => new Date(),
      })
      const resumed = await restarted.resumeCleanup({
        scope,
        worktreeId: worktree.id,
        jobId: plan.planId,
      })
      expect(resumed.state).toBe('partial')
      expect(resumed.stepResults).toEqual([
        { step: 'quarantine_worktree', state: 'rolled_back', detail: 'rolled back safely' },
        {
          step: 'unregister_worktree',
          state: 'skipped',
          detail: 'step was not reached before interruption',
        },
        {
          step: 'delete_quarantine',
          state: 'skipped',
          detail: 'step was not reached before interruption',
        },
      ])
      expect(restarted.getWorktree(scope, worktree.id).lifecycle).toBe('ready')
      expect(existsSync(join(worktree.canonicalRoot, 'README.md'))).toBe(true)
      expect(existsSync(moved.trashPath)).toBe(false)
      expect(existsSync(join(moved.trashRoot, `${moved.entryName}.record.json`))).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('a checkout moved to the trash just before a crash is put back after a restart', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree'],
      })
      // The process ended after the move and before the journal said where it went.
      createCleanupJournal({
        file: join(f.dataDir, 'dev-runtime', 'worktrees', 'journal', `${plan.planId}.jsonl`),
      }).append({
        jobId: plan.planId,
        worktreeId: worktree.id,
        seq: 1,
        step: 'quarantine',
        state: 'started',
      })
      const { identity } = directoryIdentity(worktree.canonicalRoot)
      const moved = quarantineWorktree({
        worktreeId: worktree.id,
        worktreePath: worktree.canonicalRoot,
        repoPath: f.repoPath,
        expectedIdentity: { device: identity.device ?? '', inode: identity.inode ?? '' },
      })
      expect(existsSync(worktree.canonicalRoot)).toBe(false)

      const restarted = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        clock: () => new Date(),
      })
      const resumed = await restarted.resumeCleanup({
        scope,
        worktreeId: worktree.id,
        jobId: plan.planId,
      })
      expect(resumed.state).toBe('partial')
      expect(restarted.getWorktree(scope, worktree.id).lifecycle).toBe('ready')
      expect(existsSync(join(worktree.canonicalRoot, 'README.md'))).toBe(true)
      expect(existsSync(moved.trashPath)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('ambiguous interrupted quarantine stays recovery_required after restart', async () => {
    const f = fixture()
    try {
      const { worktree } = await cleanWorktree(f)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree'],
      })
      const journal = createCleanupJournal({
        file: join(f.dataDir, 'dev-runtime', 'worktrees', 'journal', `${plan.planId}.jsonl`),
      })
      const identity = directoryIdentity(worktree.canonicalRoot)
      const moved = await import('../shell/src/dev-runtime/worktrees/trash').then((trash) =>
        trash.quarantineWorktree({
          worktreeId: worktree.id,
          worktreePath: worktree.canonicalRoot,
          repoPath: f.repoPath,
          expectedIdentity: {
            device: identity.identity.device ?? '',
            inode: identity.identity.inode ?? '',
          },
        })
      )
      journal.append({
        jobId: plan.planId,
        worktreeId: worktree.id,
        seq: 1,
        step: 'quarantine',
        state: 'completed',
        // An older or damaged journal lacks the identity proof required for rollback.
        result: { trashRoot: moved.trashRoot, entryName: moved.entryName },
      })
      const restarted = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        clock: () => new Date(),
      })
      const resumed = await restarted.resumeCleanup({
        scope,
        worktreeId: worktree.id,
        jobId: plan.planId,
      })
      expect(resumed.state).toBe('recovery_required')
      expect(restarted.getWorktree(scope, worktree.id).lifecycle).toBe('recovery_required')
      expect(existsSync(join(moved.trashPath, 'README.md'))).toBe(true)
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('the trash sweep drains quarantined entries left by cleanup', async () => {
    const dir = scratch('adea-service-sweep-')
    try {
      const f = fixture()
      // Rebuild the service with an immediately-stale sweep policy for tests.
      const { createWorktreeService } = await import('../shell/src/dev-runtime/worktrees/service')
      const service = createWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        sweepStaleAfterMs: 0,
      })
      const repo = await service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: f.repoPath,
        bookmarkId: f.bookmarkId,
      })
      const created = await service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      const worktree = created.worktree
      git(f.repoPath, ['branch', '--set-upstream-to=main', `adea/${worktree.name}`])
      const lease = service.leases.list(worktree.id)[0]
      service.leases.release({ scope, worktreeId: worktree.id, leaseId: lease.lease.id })
      const plan = await service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        // No delete_quarantine: the entry stays for the deferred sweep.
        selectedSteps: ['quarantine_worktree', 'unregister_worktree'],
      })
      await service.commitCleanup({ scope, plan, digest: plan.digest })
      expect(service.getWorktree(scope, worktree.id).lifecycle).toBe('quarantined')

      const trashRoot = join(f.workspace, '.adea-worktree-trash')
      service.sweep.begin([trashRoot])
      expect(service.sweep.page(10)).toMatchObject({ removed: 1, remaining: 0 })
      expect(service.sweep.pending()).toBe(0)
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
      f.cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a worktree folder deleted by hand', () => {
  test('never blocks a new worktree or the cleanup of another one', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const create = () =>
        f.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: f.workspace,
        })
      const deleted = await create()
      const kept = await create()
      // Git still lists it (`prunable`) until somebody prunes.
      rmSync(deleted.worktree.canonicalRoot, { recursive: true })
      // The person's own worktree inside this one, deleted by hand too, holds nothing either.
      const inside = join(kept.worktree.canonicalRoot, 'inside')
      git(f.repoPath, ['worktree', 'add', '--detach', inside])
      rmSync(inside, { recursive: true })

      const made = await create()
      expect(existsSync(made.worktree.canonicalRoot)).toBe(true)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: kept.worktree.id,
        expectedGeneration: kept.worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(plan.facts.nestedWorktrees).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('keeps its registration when a new worktree asks for its name', async () => {
    const f = fixture()
    try {
      const service = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        preparedWorktrees: { size: 1, indexSettleMs: 0 },
      })
      const repo = await f.registerRepo()
      const away = join(f.workspace, 'away')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', away])
      git(away, ['commit', '-q', '--allow-empty', '-m', 'on no branch'])
      git(f.repoPath, ['worktree', 'lock', away])
      renameSync(away, join(f.root, 'elsewhere'))
      const input = { scope, repoId: repo.id, worktreeBaseDir: f.workspace }
      const create = () =>
        service.createWorktree({
          ...input,
          projectId: projectIdA,
          baseRef: 'main',
          destinationName: 'away',
          prepareNext: false,
        })
      // By a plain `git worktree add`, then with a prepared checkout to move into place.
      expect(await codeOf(create)).toBe('path_collision')
      await service.prepareWorktrees(input)
      await service.preparedIdle()
      expect(await codeOf(create)).toBe('path_collision')
      renameSync(join(f.root, 'elsewhere'), away)
      expect(git(away, ['log', '-1', '--format=%s']).stdout.trim()).toBe('on no branch')
    } finally {
      f.cleanup()
    }
  })
})

describe('removing a task folder', () => {
  test('forgets what was in the folder and no other worktree', async () => {
    const f = fixture()
    try {
      const home = realpathSync(scratch())
      const service = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        home,
      })
      const repo = await f.registerRepo()
      const handlers = new Map<string, (command: { body: unknown }) => Promise<unknown>>()
      registerTaskFolderRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: never) =>
            handlers.set(operation, handler),
        } as never,
        scope,
        dataDir: f.dataDir,
        worktrees: service,
        home,
      })
      const run = async <T>(operation: string, body: unknown) =>
        (await handlers.get(`dev.taskFolder.${operation}`)!({ body })) as T
      const input = {
        projectId: projectIdA,
        taskName: 'Task',
        members: [{ repoId: repo.id, baseRef: 'main' }],
      }
      const { digest } = await run<{ digest: string }>('plan', input)
      const made = await run<{ id: string; version: number; root: string }>('create', {
        ...input,
        planDigest: digest,
      })
      // One of the person's own inside it, deleted by hand, and one elsewhere that is away.
      const stale = join(made.root, 'stale')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', stale])
      rmSync(stale, { recursive: true })
      const away = join(f.root, 'away')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', away])
      renameSync(away, join(f.root, 'elsewhere'))

      const preview = await run<{ digest: string }>('removePreview', {
        taskFolderId: made.id,
        expectedVersion: made.version,
      })
      await run('remove', { taskFolderId: made.id, planDigest: preview.digest })
      const listed = git(f.repoPath, ['worktree', 'list', '--porcelain']).stdout
      expect(listed.match(/^worktree .*$/gm)).toEqual([
        `worktree ${f.repoPath}`,
        `worktree ${away}`,
      ])
    } finally {
      f.cleanup()
    }
  })

  test('waits for the terminals and agents that run in a member', async () => {
    const f = fixture()
    let terminals = 1
    try {
      const home = realpathSync(scratch())
      const service = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        home,
      })
      const repo = await f.registerRepo()
      const handlers = new Map<string, (command: { body: unknown }) => Promise<unknown>>()
      registerTaskFolderRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: never) =>
            handlers.set(operation, handler),
        } as never,
        scope,
        dataDir: f.dataDir,
        worktrees: service,
        home,
        running: () => ({ terminals, agents: 0, actions: 0 }),
      })
      const run = async <T>(operation: string, body: unknown) =>
        (await handlers.get(`dev.taskFolder.${operation}`)!({ body })) as T
      const input = {
        projectId: projectIdA,
        taskName: 'Task',
        members: [{ repoId: repo.id, baseRef: 'main' }],
      }
      const { digest } = await run<{ digest: string }>('plan', input)
      const made = await run<{ id: string; version: number; root: string }>('create', {
        ...input,
        planDigest: digest,
      })
      const preview = () =>
        run<{ digest: string; blocked: boolean; members: { blockers: unknown[] }[] }>(
          'removePreview',
          { taskFolderId: made.id, expectedVersion: made.version }
        )
      const held = await preview()
      expect(held.blocked).toBe(true)
      expect(held.members[0]!.blockers).toEqual([
        {
          code: 'cleanup_blocked',
          detail: '1 terminal is still running in it; close the session first',
        },
      ])
      terminals = 0
      const { digest: planDigest } = await preview()
      // An agent starts while the preview is open.
      terminals = 1
      expect(await codeOf(() => run('remove', { taskFolderId: made.id, planDigest }))).toBe(
        'cleanup_blocked'
      )
      expect(existsSync(made.root)).toBe(true)
      terminals = 0
      await run('remove', { taskFolderId: made.id, planDigest })
      expect(existsSync(made.root)).toBe(false)
    } finally {
      f.cleanup()
    }
  })
})

describe('making a task folder', () => {
  test('a member whose setup fails is undone with the rest', async () => {
    const f = fixture()
    try {
      const home = realpathSync(scratch())
      const workflow = { id: 'setup', version: 1, steps: [{ id: 'setup', argv: ['false'] }] }
      const service = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        home,
        resolveBootstrap: () => ({
          workflow,
          approval: {
            method: 'owner_setting',
            reference: 'setup',
            approvedAt: new Date().toISOString(),
            canonicalRepoRoot: f.repoPath,
            workflowDigest: workflowDigest(workflow),
            workflowVersion: 1,
            scope,
          },
        }),
      })
      const repo = await f.registerRepo()
      const handlers = new Map<string, (command: { body: unknown }) => Promise<unknown>>()
      registerTaskFolderRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: never) =>
            handlers.set(operation, handler),
        } as never,
        scope,
        dataDir: f.dataDir,
        worktrees: service,
        home,
      })
      const input = {
        projectId: projectIdA,
        taskName: 'Task',
        members: [{ repoId: repo.id, baseRef: 'main' }],
      }
      const { digest, root } = (await handlers.get('dev.taskFolder.plan')!({ body: input })) as {
        digest: string
        root: string
      }
      await expect(
        handlers.get('dev.taskFolder.create')!({ body: { ...input, planDigest: digest } })
      ).rejects.toMatchObject({ message: expect.stringContaining('Nothing was left behind.') })
      expect(existsSync(root)).toBe(false)
      expect(git(f.repoPath, ['branch', '--format=%(refname:short)']).stdout.trim()).toBe('main')
      expect(git(f.repoPath, ['worktree', 'list']).stdout.trim().split('\n')).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })
})

describe('a task folder Adea closed on while it was made', () => {
  test('is listed as failed after the restart and can be removed', async () => {
    const f = fixture()
    try {
      const home = realpathSync(scratch())
      const repo = await f.registerRepo()
      const start = () => {
        const handlers = new Map<string, (command: { body: unknown }) => Promise<unknown>>()
        registerTaskFolderRuntime({
          authority: {
            registerCommandProvider: (operation: string, handler: never) =>
              handlers.set(operation, handler),
          } as never,
          scope,
          dataDir: f.dataDir,
          worktrees: createRestartedWorktreeService({
            dataDir: f.dataDir,
            runtimeNodeId: scope.runtimeNodeId,
            roots: f.roots,
            home,
          }),
          home,
        })
        return async <T>(operation: string, body: unknown) =>
          (await handlers.get(`dev.taskFolder.${operation}`)!({ body })) as T
      }
      const before = start()
      const input = {
        projectId: projectIdA,
        taskName: 'Task',
        members: [{ repoId: repo.id, baseRef: 'main' }],
      }
      const { digest } = await before<{ digest: string }>('plan', input)
      const made = await before<{ root: string }>('create', { ...input, planDigest: digest })
      // The record as it is on disk while the member is made: its worktree is not named yet.
      const file = join(f.dataDir, 'dev-runtime', 'task-folders', 'task-folders.json')
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      stored.records[0].state = 'creating'
      delete stored.records[0].members[0].worktreeId
      delete stored.records[0].members[0].generation
      writeFileSync(file, JSON.stringify(stored))

      const after = start()
      const { items } = await after<{ items: { id: string; version: number }[] }>('list', {})
      expect(items).toMatchObject([
        { state: 'failed', failure: 'Adea closed while this task folder was being made.' },
      ])
      const { id: taskFolderId, version: expectedVersion } = items[0]!
      const preview = await after<{ digest: string }>('removePreview', {
        taskFolderId,
        expectedVersion,
      })
      await after('remove', { taskFolderId, planDigest: preview.digest })
      expect(existsSync(made.root)).toBe(false)
      expect((await after<{ items: unknown[] }>('list', {})).items).toEqual([])
      expect(git(f.repoPath, ['worktree', 'list']).stdout.trim().split('\n')).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })
})

describe('a second session while the first is being set up', () => {
  test('waits for the setup to finish, however long it takes', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      let later = 0
      const service = createRestartedWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        clock: () => new Date(Date.now() + later),
      })
      const started = join(f.root, 'started')
      const finish = join(f.root, 'finish')
      writeFileSync(
        join(f.repoPath, 'setup.sh'),
        `touch '${started}'; while [ ! -e '${finish}' ]; do sleep 0.05; done\n`
      )
      git(f.repoPath, ['add', '.'])
      git(f.repoPath, ['commit', '-qm', 'setup'])
      const bootstrapWorkflow = {
        id: 'setup',
        version: 1,
        steps: [{ id: 'setup', argv: ['sh', 'setup.sh'] }],
      }
      const create = (setup: object) =>
        service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: f.workspace,
          ...setup,
        })
      const first = create({
        bootstrapWorkflow,
        bootstrapApproval: {
          method: 'owner_dialog',
          reference: 'setup',
          approvedAt: new Date().toISOString(),
          canonicalRepoRoot: f.repoPath,
          workflowDigest: workflowDigest(bootstrapWorkflow),
          workflowVersion: 1,
          scope,
        },
      })
      await until(() => existsSync(started))
      const second = create({}).then(
        (made) => made.worktree.lifecycle,
        (error: { code?: string }) => error.code
      )
      await Bun.sleep(300)
      later = 5 * 60_000
      await Bun.sleep(300)
      writeFileSync(finish, '')
      expect((await first).worktree.lifecycle).toBe('ready')
      expect(await second).toBe('ready')
    } finally {
      f.cleanup()
    }
  })
})

describe('deleting a worktree from the sidebar', () => {
  test('waits for the terminals and agents that run in it', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      git(f.repoPath, ['update-ref', 'refs/remotes/origin/main', 'main'])
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      git(f.repoPath, ['branch', '--set-upstream-to=main', `adea/${worktree.name}`])
      for (const { lease } of f.service.leases.list(worktree.id))
        f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: lease.id })
      const handlers = new Map<string, (command: unknown) => Promise<unknown>>()
      let running = 1
      registerWorktreeRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: never) =>
            handlers.set(operation, handler),
        } as never,
        dataDir: f.dataDir,
        scope,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        vault: {} as never,
        service: f.service,
        running: (id) => ({ terminals: id === worktree.id ? running : 0, agents: 0, actions: 0 }),
      })
      const resource = { kind: 'worktree', id: worktree.id, generation: worktree.generation }
      const plan = async () =>
        (await handlers.get('dev.worktree.cleanupPlan')!({
          scope,
          resource,
          body: {
            worktreeId: worktree.id,
            expectedGeneration: worktree.generation,
            selectedOwnedResourceIds: [],
            allowedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
          },
        })) as { id: string; digest: string; blockers: { message: string }[] }
      const commit = ({ id, digest }: { id: string; digest: string }) =>
        handlers.get('dev.worktree.cleanupCommit')!({
          scope,
          resource,
          body: { planId: id, planDigest: digest },
        })
      expect((await plan()).blockers.map((blocker) => blocker.message)).toEqual([
        '1 terminal is still running in it; close the session first',
      ])
      running = 0
      const ready = await plan()
      expect(ready.blockers).toEqual([])
      // An agent starts while the confirmation is open.
      running = 2
      await expect(commit(ready)).rejects.toMatchObject({ code: 'cleanup_blocked' })
      expect(existsSync(worktree.canonicalRoot)).toBe(true)
      running = 0
      expect(await commit(ready)).toMatchObject({ state: 'completed' })
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
    } finally {
      f.cleanup()
    }
  })
})
