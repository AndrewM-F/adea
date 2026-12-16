import { describe, expect, test } from 'bun:test'

import {
  branchNameProblem,
  decodeTaskFolder,
  decodeTaskFolderList,
  decodeTaskFolderPlan,
  decodeTaskFolderRemovePlan,
  decodeTaskFolderReview,
  planTaskFolderLayout,
  relativeLayoutProblem,
  segmentProblem,
  sharedHierarchyPaths,
  taskSlug,
  type TaskFolderMemberInput,
} from '../src/task-folder-layout'
import { devOperationDecoders, devOperationDefinitions } from '../src/dev-runtime'

const member = (overrides: Partial<TaskFolderMemberInput> = {}): TaskFolderMemberInput => ({
  repoId: 'r1',
  hostId: 'host-a',
  name: 'adea',
  baseRef: 'main',
  ...overrides,
})

function codes(result: ReturnType<typeof planTaskFolderLayout>) {
  return result.ok ? [] : result.problems.map((problem) => problem.code)
}

describe('task folder layout (adea#401)', () => {
  test('plans three repositories under one task, sorted, on one branch name', () => {
    const plan = planTaskFolderLayout({
      taskName: 'Shared toolbar: v2',
      members: [
        member({ repoId: 'adea', name: 'adea', projectPath: 'adea', baseRef: 'main' }),
        member({ repoId: 'ui', name: 'ui', projectPath: 'libs/ui', baseRef: 'release/3' }),
        member({ repoId: 'fw', name: 'app-framework', baseRef: 'main' }),
      ],
    })
    expect(plan).toEqual({
      ok: true,
      taskSlug: 'shared-toolbar-v2',
      hostId: 'host-a',
      members: [
        {
          repoId: 'adea',
          relativePath: 'adea',
          baseRef: 'main',
          branchName: 'adea/shared-toolbar-v2',
        },
        {
          repoId: 'fw',
          relativePath: 'app-framework',
          baseRef: 'main',
          branchName: 'adea/shared-toolbar-v2',
        },
        {
          repoId: 'ui',
          relativePath: 'libs/ui',
          baseRef: 'release/3',
          branchName: 'adea/shared-toolbar-v2',
        },
      ],
    })
  })

  test('refuses collisions ignoring case, nesting, duplicates and other hosts', () => {
    expect(
      codes(
        planTaskFolderLayout({
          taskName: 't',
          members: [member({ repoId: 'a', name: 'UI' }), member({ repoId: 'b', name: 'ui' })],
        })
      )
    ).toEqual(['path_collision'])
    expect(
      codes(
        planTaskFolderLayout({
          taskName: 't',
          members: [
            member({ repoId: 'a', projectPath: 'sites' }),
            member({ repoId: 'b', projectPath: 'sites/web' }),
          ],
        })
      )
    ).toEqual(['nested_member'])
    expect(
      codes(planTaskFolderLayout({ taskName: 't', members: [member(), member({ name: 'other' })] }))
    ).toEqual(['duplicate_repo'])
    expect(
      codes(
        planTaskFolderLayout({
          taskName: 't',
          members: [member(), member({ repoId: 'r2', name: 'b', hostId: 'host-b' })],
        })
      )
    ).toEqual(['cross_host'])
    expect(codes(planTaskFolderLayout({ taskName: '!!!', members: [] }))).toEqual([
      'invalid_task_name',
      'no_members',
    ])
    expect(
      codes(
        planTaskFolderLayout({
          taskName: 't',
          members: Array.from({ length: 17 }, (_, index) =>
            member({ repoId: `r${index}`, name: `n${index}` })
          ),
        })
      )
    ).toContain('too_many_members')
  })

  test('every path is valid on POSIX and Windows alike', () => {
    for (const bad of [
      '../x',
      'a/../b',
      '/abs',
      'C:/x',
      'C:x',
      'a\\b',
      '~/x',
      'a//b',
      'CON',
      'nul.txt',
      'com1',
      'lpt9.log',
      'a:b',
      'what?',
      'trailing.',
      'trailing ',
      '.git',
      'x/.adea',
      'a/b/c/d/e',
      'x'.repeat(65),
    ])
      expect([bad, relativeLayoutProblem(bad)]).not.toEqual([bad, undefined])
    for (const good of ['adea', 'libs/ui', 'sites/web-2', 'Ünïcode', 'a.b', 'console'])
      expect([good, relativeLayoutProblem(good)]).toEqual([good, undefined])
    expect(segmentProblem('Aux')).toContain('reserves')
  })

  test('property: any accepted plan has unique, non-nested, portable paths', () => {
    // A small deterministic generator over awkward names: case twins, nesting, reserved names.
    const names = ['ui', 'UI', 'sites', 'sites/web', 'con', 'web', 'a.', 'Libs/ui', 'libs/UI']
    let seed = 7
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed
    }
    for (let round = 0; round < 300; round += 1) {
      const count = 1 + (next() % 4)
      const members = Array.from({ length: count }, (_, index) =>
        member({ repoId: `r${index}`, projectPath: names[next() % names.length]! })
      )
      const plan = planTaskFolderLayout({ taskName: `task ${round}`, members })
      if (!plan.ok) continue
      const keys = plan.members.map((entry) => entry.relativePath.toLowerCase())
      expect(new Set(keys).size).toBe(keys.length)
      for (const left of keys)
        for (const right of keys)
          if (left !== right) expect(right.startsWith(`${left}/`)).toBe(false)
      for (const entry of plan.members)
        expect(relativeLayoutProblem(entry.relativePath)).toBeUndefined()
    }
  })

  test('task names become slugs and branch names git accepts', () => {
    expect(taskSlug('  Fix: the toolbar (again)! ')).toBe('fix-the-toolbar-again')
    expect(taskSlug('Café déjà vu')).toBe('cafe-deja-vu')
    expect(taskSlug('---')).toBe('')
    expect(branchNameProblem('adea/fix-toolbar')).toBeUndefined()
    for (const bad of [
      'a..b',
      'a b',
      'a~b',
      'a^b',
      'a:b',
      '/a',
      'a/',
      'a.lock',
      '.a',
      '-a',
      'a@{1}',
    ])
      expect([bad, branchNameProblem(bad)]).not.toEqual([bad, undefined])
  })

  test('shared hierarchy keeps what is below the deepest common folder', () => {
    expect(
      sharedHierarchyPaths(['/home/me/code/adea', '/home/me/code/ui', '/home/me/code/libs/fw'], '/')
    ).toEqual(['adea', 'ui', 'libs/fw'])
    expect(sharedHierarchyPaths(['C:\\code\\Adea', 'c:\\Code\\ui'], '\\')).toEqual(['Adea', 'ui'])
    expect(sharedHierarchyPaths(['/srv/a', '/opt/b'], '/')).toEqual(['a', 'b'])
    expect(sharedHierarchyPaths(['/home/me/code/adea'], '/')).toEqual(['adea'])
  })

  test('the plan operation and its reply are strict', () => {
    expect(devOperationDefinitions['dev.taskFolder.plan']).toMatchObject({
      capabilities: ['dev.repo.read', 'dev.worktree.read'],
      resource: null,
    })
    const plan = devOperationDecoders['dev.taskFolder.plan']
    expect(
      plan.request({ projectId: 'p', taskName: 'x', members: [{ repoId: 'r', baseRef: 'main' }] })
    ).toBeTruthy()
    expect(() =>
      plan.request({ projectId: 'p', taskName: 'x', members: [{ repoId: 'r', path: '/etc' }] })
    ).toThrow()
    const reply = {
      projectId: 'p',
      taskSlug: 'x',
      root: '/data/task-folders/p/x',
      digest: 'c'.repeat(64),
      members: [
        {
          repoId: 'r',
          relativePath: 'adea',
          baseRef: 'main',
          branchName: 'adea/x',
          baseSha: 'd'.repeat(40),
        },
      ],
    }
    expect(decodeTaskFolderPlan(reply)).toEqual(reply as never)
    expect(() =>
      decodeTaskFolderPlan({ ...reply, members: [{ ...reply.members[0], relativePath: '../x' }] })
    ).toThrow()
  })
  test('a chosen task branch replaces adea/<slug> and is checked like any ref', () => {
    const chosen = planTaskFolderLayout({
      taskName: 'Toolbar',
      branchName: 'feat/toolbar',
      members: [member()],
    })
    expect(chosen.ok && chosen.members[0]!.branchName).toBe('feat/toolbar')
    const bad = planTaskFolderLayout({
      taskName: 'Toolbar',
      branchName: 'a..b',
      members: [member()],
    })
    expect(bad.ok).toBe(false)
  })

  test('the set operations and their replies are strict', () => {
    expect(devOperationDefinitions['dev.taskFolder.create']).toMatchObject({
      capabilities: ['dev.repo.read', 'dev.worktree.manage'],
      resource: null,
    })
    expect(devOperationDefinitions['dev.taskFolder.remove']).toMatchObject({
      capabilities: ['dev.cleanup.approve', 'dev.worktree.manage'],
    })
    const create = devOperationDecoders['dev.taskFolder.create']
    const members = [{ repoId: 'r', baseRef: 'main' }]
    expect(
      create.request({
        projectId: 'p',
        taskName: 'x',
        members,
        planDigest: 'a'.repeat(64),
      })
    ).toBeTruthy()
    expect(() => create.request({ projectId: 'p', taskName: 'x', members })).toThrow()
    expect(() =>
      create.request({
        projectId: 'p',
        taskName: 'x',
        members,
        planDigest: 'not-a-digest',
      })
    ).toThrow()
    expect(
      devOperationDecoders['dev.taskFolder.removePreview'].request({
        taskFolderId: 't',
        expectedVersion: 2,
      })
    ).toBeTruthy()

    const folder = {
      id: 't',
      projectId: 'p',
      taskName: 'Shared toolbar',
      taskSlug: 'shared-toolbar',
      branchName: 'adea/shared-toolbar',
      root: '/home/me/.adea/worktrees/.task-folders/p/shared-toolbar',
      state: 'ready',
      members: [
        {
          repoId: 'r',
          relativePath: 'ui',
          baseRef: 'main',
          branchName: 'adea/shared-toolbar',
          baseSha: 'd'.repeat(40),
          lifecycle: 'ready',
          worktreeId: 'w',
          generation: 1,
        },
      ],
      version: 3,
      createdAt: '2026-12-15T10:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z',
    }
    expect(decodeTaskFolder(folder)).toEqual(folder as never)
    expect(decodeTaskFolderList({ items: [folder] })).toEqual({
      items: [folder],
    } as never)
    expect(() => decodeTaskFolder({ ...folder, state: 'gone' })).toThrow()
    expect(() =>
      decodeTaskFolder({
        ...folder,
        members: [{ ...folder.members[0], lifecycle: 'x' }],
      })
    ).toThrow()
    expect(() => decodeTaskFolder({ ...folder, extra: true })).toThrow()

    const review = {
      taskFolderId: 't',
      members: [
        {
          repoId: 'r',
          relativePath: 'ui',
          branchName: 'adea/shared-toolbar',
          baseRef: 'main',
          worktreeId: 'w',
          generation: 1,
          available: true,
          added: 2,
          removed: 0,
          filesChanged: 1,
        },
      ],
    }
    expect(decodeTaskFolderReview(review)).toEqual(review as never)
    expect(() =>
      decodeTaskFolderReview({
        ...review,
        members: [{ ...review.members[0], added: -1 }],
      })
    ).toThrow()

    const removal = {
      taskFolderId: 't',
      version: 3,
      blocked: true,
      digest: 'e'.repeat(64),
      members: [
        {
          repoId: 'r',
          relativePath: 'ui',
          worktreeId: 'w',
          blockers: [{ code: 'dirty', detail: 'uncommitted changes would be lost' }],
        },
      ],
    }
    expect(decodeTaskFolderRemovePlan(removal)).toEqual(removal as never)
    expect(() => decodeTaskFolderRemovePlan({ ...removal, blocked: 'yes' })).toThrow()
  })
})
