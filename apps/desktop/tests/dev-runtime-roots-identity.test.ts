// A root bookmark must notice a project folder deleted and recreated at the same path. Device +
// inode alone cannot: ext4 hands a freed inode straight back to the next mkdir, so
// `rm -rf app && mkdir app` keeps both (reproduced on Linux, Nov 28; APFS does not reuse inodes
// this way). The bookmark also records the folder's creation time where the platform reports a
// real one, and validate refuses when it changes. Bookmarks minted before that field existed
// keep working and gain it on their next successful validate, without a re-prompt.
import { describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOwnerApprovalVerifier, DevAuthorityError } from '../shell/src/dev-runtime/authority'
import { createSessionRootCheck } from '../shell/src/dev-runtime/project-roots'
import type { RepoRegistryRecord } from '../shell/src/dev-runtime/repos/registry-store'
import { createRootBookmarkAuthority } from '../shell/src/dev-runtime/roots'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

/** Long enough for the coarse kernel clock behind ctime/mtime to tick (4-10 ms). */
const tick = () => Bun.sleepSync(30)

function authority(dataDir: string) {
  return createRootBookmarkAuthority({
    dataDir,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
  })
}

/** A project folder as people have them: made, then filled. */
function projectFolder(path: string): string {
  mkdirSync(path)
  tick()
  writeFileSync(join(path, 'README.md'), 'keep me\n')
  mkdirSync(join(path, '.git'))
  return path
}

/** `rm -rf <dir> && mkdir <dir>`, then filled like a fresh checkout. Returns whether the
 *  recreated folder got the old inode back. */
function deleteThenRecreate(path: string): boolean {
  const inode = inodeOf(path)
  rmSync(path, { recursive: true, force: true })
  mkdirSync(path)
  const reused = inodeOf(path) === inode
  tick()
  writeFileSync(join(path, 'README.md'), 'a different folder\n')
  return reused
}

const inodeOf = (path: string) => String(statSync(path, { bigint: true }).ino)

/** What this machine's temp file system does, probed the same way the tests replace folders. */
const platform = (() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-roots-probe-')))
  try {
    const folder = projectFolder(join(dir, 'probe'))
    const before = statSync(folder, { bigint: true })
    return {
      reusesInodes: deleteThenRecreate(folder),
      hasBirthtime: before.birthtimeNs > 0n && before.birthtimeNs < before.ctimeNs,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

/** The harness-start / terminal check, with one repository naming the bookmark. */
function sessionCheck(
  roots: ReturnType<typeof authority>,
  folder: string,
  bookmarkId: string
): () => void {
  const repo = {
    id: 'repo-1',
    scope,
    kind: 'git',
    lifecycle: 'ready',
    layout: 'standard',
    canonicalRoot: folder,
    rootIdentity: { mtimeNs: '0', size: '0' },
    rootBookmarkId: bookmarkId,
    projectIds: [],
    version: 1,
    updatedAt: new Date().toISOString(),
  } as unknown as RepoRegistryRecord
  const check = createSessionRootCheck({
    roots,
    scope,
    findWorktree: () => ({ repoId: repo.id }),
    listRepos: () => [repo],
  })
  return () => check('worktree-1')
}

function refusalOf(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected a refusal')
}

/**
 * Runs a delete-and-recreate scenario until the file system hands the old inode back, at most
 * five times, each in a fresh data dir; every attempt asserts its refusal. ext4 gives a new
 * directory the first free inode of the block group it picks, which is the one just freed unless
 * a lower slot in that group came free in between, so the reuse is usual, not certain. Where the
 * probe saw reuse, one of the attempts must reproduce it.
 */
function untilInodeReused(scenario: (dataDir: string) => boolean): void {
  let reused = false
  for (let attempt = 0; attempt < 5; attempt += 1) {
    reused = withDataDir(scenario)
    if (reused) break
  }
  if (platform.reusesInodes) expect(reused).toBe(true)
}

function withDataDir<T>(run: (dataDir: string) => T): T {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-roots-identity-')))
  // The stores' folders exist before the project folder, as on a running app. A directory made
  // between the project folder and its replacement could shift which block group ext4 picks.
  mkdirSync(join(dataDir, 'dev-runtime', 'roots'), { recursive: true, mode: 0o700 })
  mkdirSync(join(dataDir, 'dev-runtime', 'approvals'), { recursive: true, mode: 0o700 })
  try {
    return run(dataDir)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

/** Strips the creation-time field, as every bookmark minted before it existed is stored. */
function downgradeStore(dataDir: string): void {
  const file = join(dataDir, 'dev-runtime', 'roots', 'bookmarks.json')
  const envelope = JSON.parse(readFileSync(file, 'utf8')) as {
    records: Array<Record<string, unknown>>
  }
  for (const record of envelope.records) delete record.rootBirthtimeNs
  writeFileSync(file, JSON.stringify(envelope), { mode: 0o600 })
}

function storedRecord(dataDir: string): Record<string, unknown> {
  const file = join(dataDir, 'dev-runtime', 'roots', 'bookmarks.json')
  return (JSON.parse(readFileSync(file, 'utf8')) as { records: Array<Record<string, unknown>> })
    .records[0]!
}

describe('root bookmark identity survives inode reuse', () => {
  test('this platform reports a real folder creation time', () => {
    // Linux statx btime (ext4, xfs, btrfs, tmpfs), APFS and NTFS all have one. Without it the
    // tests below cannot tell a recreated folder apart on an inode-reusing file system.
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(platform.hasBirthtime).toBe(true)
    }
  })

  test('rm -rf then mkdir at the same path refuses with "Project folder was replaced"', () => {
    untilInodeReused((dataDir) => {
      const folder = projectFolder(join(dataDir, 'app'))
      const roots = authority(dataDir)
      const bookmark = roots.authorize({ scope, absolutePath: folder })
      if (platform.hasBirthtime) {
        expect(bookmark.rootBirthtimeNs).toBe(
          String(statSync(folder, { bigint: true }).birthtimeNs)
        )
      }
      const check = sessionCheck(roots, folder, bookmark.id)
      check()
      const reused = deleteThenRecreate(folder)
      // The gap itself: on ext4 the recreated folder usually has the old device and inode.
      if (reused) {
        expect(inodeOf(folder)).toBe(bookmark.rootIdentity.inode)
        expect(String(statSync(folder, { bigint: true }).dev)).toBe(bookmark.rootIdentity.device!)
      }

      expectReplaced(roots, bookmark.id)
      expect(refusalOf(check)).toEqual({
        code: 'unauthorized_root',
        retryable: false,
        message: `Project folder was replaced: ${folder}`,
      })
      // Stale, and it stays refused: a later check never restores it on device + inode alone.
      expect(roots.list({ scope }).items[0]!.state).toBe('stale')
      expectReplaced(roots, bookmark.id)

      // The owner re-authorizing the folder is what brings it back.
      const reauthorized = roots.authorize({ scope, absolutePath: folder })
      expect(reauthorized.id).toBe(bookmark.id)
      expect(reauthorized.state).toBe('active')
      expect(reauthorized.rootBirthtimeNs).not.toBe(bookmark.rootBirthtimeNs)
      check()
      return reused
    })
  })

  test('a folder found missing, then recreated at the same path, is not restored', () => {
    withDataDir((dataDir) => {
      const folder = projectFolder(join(dataDir, 'app'))
      const roots = authority(dataDir)
      const bookmark = roots.authorize({ scope, absolutePath: folder })
      rmSync(folder, { recursive: true })
      expect(refusalOf(sessionCheck(roots, folder, bookmark.id))).toMatchObject({
        code: 'not_found',
        message: `Project folder is missing: ${folder}`,
      })
      // Recorded as stale on the way (a store write), so the inode the folder gets back is not
      // pinned here; the creation time decides either way.
      mkdirSync(folder)
      expect(refusalOf(sessionCheck(roots, folder, bookmark.id))).toMatchObject({
        code: 'unauthorized_root',
        message: `Project folder was replaced: ${folder}`,
      })
    })
  })

  test('an untouched folder keeps validating through edits, mtime resets, and a move back', () => {
    withDataDir((dataDir) => {
      const folder = projectFolder(join(dataDir, 'app'))
      const roots = authority(dataDir)
      const bookmark = roots.authorize({ scope, absolutePath: folder })
      const check = sessionCheck(roots, folder, bookmark.id)
      check()

      // Work in the folder changes its ctime, mtime and size, never its creation time.
      tick()
      writeFileSync(join(folder, 'new-file.ts'), 'export {}\n')
      rmSync(join(folder, 'README.md'))
      check()
      // A tool resetting the folder's mtime to the past does not read as a replacement.
      utimesSync(folder, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'))
      check()
      const current = roots.validate({ scope, bookmarkId: bookmark.id })
      expect(current.state).toBe('active')
      expect(current.version).toBe(bookmark.version)
      expect(current.rootBirthtimeNs).toBe(bookmark.rootBirthtimeNs)

      // Moved away and back (the Mac row): missing while away, the same folder again after.
      renameSync(folder, `${folder}-old`)
      expect(() => check()).toThrow()
      renameSync(`${folder}-old`, folder)
      check()
      expect(roots.validate({ scope, bookmarkId: bookmark.id }).state).toBe('active')
    })
  })

  test('a bookmark minted before creation times were recorded upgrades on its next validate', () => {
    untilInodeReused((dataDir) => {
      const folder = projectFolder(join(dataDir, 'app'))
      const minted = authority(dataDir).authorize({ scope, absolutePath: folder })
      downgradeStore(dataDir)
      expect(storedRecord(dataDir).rootBirthtimeNs).toBeUndefined()

      // An app update reads the old record: it still validates, with no re-authorization.
      const roots = authority(dataDir)
      const check = sessionCheck(roots, folder, minted.id)
      check()
      const upgraded = roots.validate({ scope, bookmarkId: minted.id })
      expect(upgraded.state).toBe('active')
      expect(upgraded.version).toBe(minted.version)
      expect(upgraded.generation).toBe(minted.generation)
      if (platform.hasBirthtime) {
        expect(storedRecord(dataDir).rootBirthtimeNs).toBe(minted.rootBirthtimeNs)
        // Upgraded, it now catches the same-inode replacement.
        const reused = deleteThenRecreate(folder)
        if (reused) expect(inodeOf(folder)).toBe(minted.rootIdentity.inode)
        expectReplaced(roots, minted.id)
        expect(refusalOf(check)).toMatchObject({
          code: 'unauthorized_root',
          message: `Project folder was replaced: ${folder}`,
        })
        return reused
      }
      return true
    })
  })

  test('a folder untouched since mkdir records its creation time once it has changed', () => {
    withDataDir((dataDir) => {
      // Fresh from mkdir, birth, change and modify times are all equal: indistinguishable from a
      // file system that reports ctime as the creation time, so nothing is recorded yet.
      const folder = join(dataDir, 'app')
      mkdirSync(folder)
      const roots = authority(dataDir)
      const bookmark = roots.authorize({ scope, absolutePath: folder })
      expect(bookmark.rootBirthtimeNs).toBeUndefined()

      tick()
      writeFileSync(join(folder, 'README.md'), 'keep me\n')
      const validated = roots.validate({ scope, bookmarkId: bookmark.id })
      expect(validated.state).toBe('active')
      if (platform.hasBirthtime) {
        expect(validated.rootBirthtimeNs).toBe(
          String(statSync(folder, { bigint: true }).birthtimeNs)
        )
        deleteThenRecreate(folder)
        expectReplaced(roots, bookmark.id)
      }
    })
  })
})

function expectReplaced(roots: ReturnType<typeof authority>, bookmarkId: string): void {
  const error = refusalOf(() => roots.validate({ scope, bookmarkId }))
  expect(error).toBeInstanceOf(DevAuthorityError)
  expect((error as DevAuthorityError).code).toBe('identity_mismatch')
}
