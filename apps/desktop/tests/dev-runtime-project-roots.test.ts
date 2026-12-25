// Folder authority over a project's lifetime (control-plane#14, "LocalProjectGrant, secret and key
// revocation fail closed"): Remove project revokes the root bookmark no remaining project uses, and
// a harness start refuses a session whose root was revoked, removed, symlinked or replaced.
import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOwnerApprovalVerifier, type DevScope } from '../shell/src/dev-runtime/authority'
import { createSessionRootCheck, revokeReleasedRoots } from '../shell/src/dev-runtime/project-roots'
import type { RepoRegistryRecord } from '../shell/src/dev-runtime/repos/registry-store'
import { createRootBookmarkAuthority } from '../shell/src/dev-runtime/roots'

const scope: DevScope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function fixture() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-project-roots-')))
  const approvalVerifier = createOwnerApprovalVerifier({ dataDir })
  const roots = createRootBookmarkAuthority({ dataDir, approvalVerifier })
  const authorize = (name: string) => {
    const folder = join(dataDir, name)
    mkdirSync(folder, { recursive: true })
    return { folder, bookmark: roots.authorize({ scope, absolutePath: folder }) }
  }
  const stateOf = (bookmarkId: string) =>
    roots.list({ scope }).items.find((entry) => entry.id === bookmarkId)?.state
  const repoRecord = (
    id: string,
    rootBookmarkId: string,
    canonicalRoot: string,
    projectIds: string[]
  ): RepoRegistryRecord => ({
    id,
    scope,
    kind: 'folder',
    lifecycle: 'ready',
    canonicalRoot,
    rootIdentity: { mtimeNs: '0', size: '0' },
    rootBookmarkId,
    projectIds,
    version: 1,
    updatedAt: new Date().toISOString(),
  })
  return {
    dataDir,
    roots,
    authorize,
    stateOf,
    repoRecord,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  }
}

describe('revoking a removed project root', () => {
  test('revokes the root a removed project alone used', () => {
    const f = fixture()
    try {
      const { bookmark } = f.authorize('app')
      const revoked = revokeReleasedRoots({
        roots: f.roots,
        scope,
        removed: {
          projectId: randomUUID(),
          repoIds: [randomUUID()],
          rootBookmarkIds: [bookmark.id],
        },
        remaining: [],
        repoRecords: [],
      })
      expect(revoked).toEqual([bookmark.id])
      expect(f.stateOf(bookmark.id)).toBe('revoked')
      expect(() => f.roots.validate({ scope, bookmarkId: bookmark.id })).toThrow(
        'root bookmark has been revoked'
      )
    } finally {
      f.cleanup()
    }
  })

  // Only the first page of approved folders was looked through, so the folder stayed approved.
  test('revokes a root approved after a hundred others', () => {
    const f = fixture()
    try {
      for (let index = 0; index < 100; index += 1) f.authorize(`folder-${index}`)
      const { bookmark } = f.authorize('app')
      expect(
        revokeReleasedRoots({
          roots: f.roots,
          scope,
          removed: { projectId: randomUUID(), repoIds: [], rootBookmarkIds: [bookmark.id] },
          remaining: [],
          repoRecords: [],
        })
      ).toEqual([bookmark.id])
      expect(() => f.roots.validate({ scope, bookmarkId: bookmark.id })).toThrow(
        'root bookmark has been revoked'
      )
    } finally {
      f.cleanup()
    }
  })

  test('keeps a root shared by a remaining project, then revokes it with the last one', () => {
    const f = fixture()
    try {
      const { folder, bookmark } = f.authorize('shared')
      const repoId = randomUUID()
      const first = { projectId: randomUUID(), repoIds: [repoId], rootBookmarkIds: [bookmark.id] }
      // The second project reaches the root through the shared repository only.
      const second = { projectId: randomUUID(), repoIds: [repoId], rootBookmarkIds: [] }
      const repoRecords = [f.repoRecord(repoId, bookmark.id, folder, [first.projectId])]
      expect(
        revokeReleasedRoots({
          roots: f.roots,
          scope,
          removed: first,
          remaining: [second],
          repoRecords,
        })
      ).toEqual([])
      expect(f.roots.validate({ scope, bookmarkId: bookmark.id }).state).toBe('active')
      // Removing the last project that uses it revokes it, found through the repository record.
      expect(
        revokeReleasedRoots({ roots: f.roots, scope, removed: second, remaining: [], repoRecords })
      ).toEqual([bookmark.id])
      expect(f.stateOf(bookmark.id)).toBe('revoked')
    } finally {
      f.cleanup()
    }
  })

  test('keeps a root a remaining project binds or owns a repository under', () => {
    const f = fixture()
    try {
      const { folder, bookmark } = f.authorize('both')
      const removed = { projectId: randomUUID(), repoIds: [], rootBookmarkIds: [bookmark.id] }
      const binder = { projectId: randomUUID(), repoIds: [], rootBookmarkIds: [bookmark.id] }
      revokeReleasedRoots({ roots: f.roots, scope, removed, remaining: [binder], repoRecords: [] })
      expect(f.stateOf(bookmark.id)).toBe('active')
      const owner = { projectId: randomUUID(), repoIds: [], rootBookmarkIds: [] }
      revokeReleasedRoots({
        roots: f.roots,
        scope,
        removed,
        remaining: [owner],
        repoRecords: [f.repoRecord(randomUUID(), bookmark.id, folder, [owner.projectId])],
      })
      expect(f.stateOf(bookmark.id)).toBe('active')
    } finally {
      f.cleanup()
    }
  })

  test('revokes a root added after more than a page of others', () => {
    const f = fixture()
    try {
      for (let index = 0; index < 100; index++) f.authorize(`old-${index}`)
      const { bookmark } = f.authorize('app')
      expect(
        revokeReleasedRoots({
          roots: f.roots,
          scope,
          removed: { projectId: randomUUID(), repoIds: [], rootBookmarkIds: [bookmark.id] },
          remaining: [],
          repoRecords: [],
        })
      ).toEqual([bookmark.id])
      expect(() => f.roots.validate({ scope, bookmarkId: bookmark.id })).toThrow('revoked')
    } finally {
      f.cleanup()
    }
  })

  test('leaves other projects roots and unknown or already revoked bookmarks alone', () => {
    const f = fixture()
    try {
      const { bookmark: removedRoot } = f.authorize('gone')
      const { bookmark: otherRoot } = f.authorize('other')
      f.roots.revoke({ scope, bookmarkId: removedRoot.id, expectedVersion: removedRoot.version })
      expect(
        revokeReleasedRoots({
          roots: f.roots,
          scope,
          removed: {
            projectId: randomUUID(),
            repoIds: [],
            rootBookmarkIds: [removedRoot.id, randomUUID()],
          },
          remaining: [],
          repoRecords: [],
        })
      ).toEqual([])
      expect(f.stateOf(otherRoot.id)).toBe('active')
    } finally {
      f.cleanup()
    }
  })
})

/** Whether this process is held to folder permissions: root usually reads everything. */
function permissionsHold(): boolean {
  const folder = mkdtempSync(join(tmpdir(), 'adea-permissions-'))
  try {
    chmodSync(folder, 0o000)
    accessSync(folder, constants.R_OK)
    return false
  } catch {
    return true
  } finally {
    chmodSync(folder, 0o700)
    rmSync(folder, { recursive: true, force: true })
  }
}

describe('authorizing a folder this computer cannot read', () => {
  test.skipIf(process.platform === 'win32' || !permissionsHold())(
    'is refused in words, not with the errno, and leaves no root behind',
    () => {
      const f = fixture()
      const { folder } = f.authorize('parent')
      const locked = join(folder, 'locked')
      mkdirSync(locked)
      mkdirSync(join(locked, 'inside'))
      chmodSync(locked, 0o000)
      try {
        for (const absolutePath of [locked, join(locked, 'inside')])
          expect(() => f.roots.authorize({ scope, absolutePath })).toThrow(
            'ADEA does not have permission to read that folder'
          )
        expect(f.roots.list({ scope }).items).toHaveLength(1)
      } finally {
        chmodSync(locked, 0o700)
        f.cleanup()
      }
    }
  )
})

describe('the session root check at harness start', () => {
  function sessionFixture() {
    const f = fixture()
    const { folder, bookmark } = f.authorize('checkout')
    const repoId = randomUUID()
    const worktreeId = randomUUID()
    const repos = [f.repoRecord(repoId, bookmark.id, folder, [randomUUID()])]
    const check = createSessionRootCheck({
      roots: f.roots,
      scope,
      findWorktree: (id) => (id === worktreeId ? { repoId } : undefined),
      listRepos: () => repos,
    })
    return {
      ...f,
      folder,
      bookmark,
      worktreeId,
      check: () => check(worktreeId),
    }
  }

  test('a valid root passes', () => {
    const f = sessionFixture()
    try {
      expect(() => f.check()).not.toThrow()
    } finally {
      f.cleanup()
    }
  })

  test('a revoked root refuses with a short reason', () => {
    const f = sessionFixture()
    try {
      f.roots.revoke({ scope, bookmarkId: f.bookmark.id, expectedVersion: f.bookmark.version })
      expect(() => f.check()).toThrow(
        expect.objectContaining({
          code: 'unauthorized_root',
          message: `Folder access was removed: ${f.folder}`,
        })
      )
    } finally {
      f.cleanup()
    }
  })

  test('a replaced root refuses', () => {
    const f = sessionFixture()
    try {
      renameSync(f.folder, `${f.folder}-old`)
      mkdirSync(f.folder)
      expect(() => f.check()).toThrow(
        expect.objectContaining({
          code: 'unauthorized_root',
          message: `Project folder was replaced: ${f.folder}`,
        })
      )
    } finally {
      f.cleanup()
    }
  })

  test('a root swapped for a symlink refuses', () => {
    const f = sessionFixture()
    try {
      const elsewhere = join(f.dataDir, 'elsewhere')
      mkdirSync(elsewhere)
      renameSync(f.folder, `${f.folder}-old`)
      symlinkSync(elsewhere, f.folder)
      expect(() => f.check()).toThrow(
        expect.objectContaining({ message: `Project folder was replaced: ${f.folder}` })
      )
    } finally {
      f.cleanup()
    }
  })

  test('a missing root refuses with the missing folder copy', () => {
    const f = sessionFixture()
    try {
      rmSync(f.folder, { recursive: true })
      expect(() => f.check()).toThrow(
        expect.objectContaining({
          code: 'not_found',
          message: `Project folder is missing: ${f.folder}`,
        })
      )
    } finally {
      f.cleanup()
    }
  })

  test('a managed bare clone has no bookmark to re-prove', () => {
    const f = sessionFixture()
    try {
      const { rootBookmarkId: _bookmark, ...bare } = f.repoRecord(
        randomUUID(),
        f.bookmark.id,
        f.folder,
        []
      )
      const check = createSessionRootCheck({
        roots: f.roots,
        scope,
        findWorktree: () => ({ repoId: bare.id }),
        listRepos: () => [{ ...bare, kind: 'git', layout: 'bare_managed' }],
      })
      f.roots.revoke({ scope, bookmarkId: f.bookmark.id, expectedVersion: f.bookmark.version })
      expect(() => check(randomUUID())).not.toThrow()
    } finally {
      f.cleanup()
    }
  })
})
