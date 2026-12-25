// Removing a project whose only copy is ADEA's own bare clone deletes that clone. Commits that were
// never pushed (a deleted session keeps its branch "with every commit on it") are saved first.
import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Project } from '../../../packages/types/src/dev-runtime'
import { createManagedCloneAuthority } from '../shell/src/dev-runtime/projects/clone'
import { MANAGED_REPOS_DIR, proveManagedBareRepo } from '../shell/src/dev-runtime/repos/managed'
import { createRepoRegistryStore } from '../shell/src/dev-runtime/repos/registry-store'
import { nowIso } from '../shell/src/dev-runtime/authority'
import { git, initRepo, projectIdA, scope } from './worktree-fixtures'

const repoId = '00000000-0000-4000-8000-0000000000e1'

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-managed-unpushed-')))
  const dataDir = join(root, 'data')
  const origin = initRepo(join(root, 'origin'))
  const managed = join(dataDir, MANAGED_REPOS_DIR)
  mkdirSync(managed, { recursive: true, mode: 0o700 })
  const clone = join(managed, `${repoId}.git`)
  git(root, ['clone', '-q', '--bare', origin, clone])
  git(clone, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'])
  git(clone, ['fetch', '-q', 'origin'])
  chmodSync(clone, 0o700)
  const identity = await proveManagedBareRepo({ dataDir, canonicalRoot: clone, repoId })
  createRepoRegistryStore(dataDir).upsert({
    id: repoId,
    scope,
    kind: 'git',
    layout: 'bare_managed',
    canonicalRoot: clone,
    rootIdentity: identity,
    projectIds: [projectIdA],
    fetchRemote: 'origin',
    lifecycle: 'ready',
    version: 1,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  } as unknown as Parameters<ReturnType<typeof createRepoRegistryStore>['upsert']>[0])
  const project = {
    id: projectIdA,
    repos: [{ repoId, canonicalRoot: clone, layout: 'bare_managed' }],
  } as unknown as Project
  const unbind = async () =>
    (await createManagedCloneAuthority({ dataDir, scope }).prepareUnbind(project)).commit()
  const saved = join(dataDir, 'dev-runtime', 'worktrees', 'handoff', `${repoId}.bundle`)
  return { root, clone, origin, unbind, saved, done: () => rmSync(root, { recursive: true }) }
}

describe('removing a remote-only project', () => {
  test('saves the commits no remote has, then deletes the clone', async () => {
    const w = await world()
    try {
      const work = join(w.root, 'work')
      git(w.clone, ['worktree', 'add', '-q', '-b', 'adea/kept', work])
      git(work, ['commit', '-q', '--allow-empty', '-m', 'only copy'])
      const sha = git(work, ['rev-parse', 'HEAD']).stdout.trim()
      git(w.clone, ['worktree', 'remove', work])
      await w.unbind()
      expect(existsSync(w.clone)).toBe(false)
      // Whole by itself: the remote may be gone by the time it is needed.
      const restored = join(w.root, 'restored')
      git(w.root, ['clone', '-q', '-b', 'adea/kept', w.saved, restored])
      expect(git(restored, ['rev-parse', 'HEAD']).stdout.trim()).toBe(sha)
    } finally {
      w.done()
    }
  })

  test('saves a commit that only a tag made here names', async () => {
    const w = await world()
    try {
      const work = join(w.root, 'work')
      git(w.clone, ['worktree', 'add', '-q', '-b', 'adea/tagged', work])
      git(work, ['commit', '-q', '--allow-empty', '-m', 'only copy'])
      git(work, ['tag', 'v-local'])
      const sha = git(work, ['rev-parse', 'HEAD']).stdout.trim()
      git(w.clone, ['worktree', 'remove', work])
      await w.unbind()
      expect(git(w.root, ['bundle', 'list-heads', w.saved]).stdout).toContain(sha)
    } finally {
      w.done()
    }
  })

  test('saves every stash, not only the last one', async () => {
    const w = await world()
    try {
      const work = join(w.root, 'work')
      git(w.clone, ['worktree', 'add', '-q', '-b', 'adea/stashed', work])
      for (const text of ['first', 'second']) {
        writeFileSync(join(work, 'README.md'), `${text}\n`)
        git(work, ['stash', 'push', '-q', '-m', text])
      }
      const older = git(work, ['rev-parse', 'stash@{1}']).stdout.trim()
      expect(older).toMatch(/^[0-9a-f]{40}$/)
      git(w.clone, ['worktree', 'remove', '--force', work])
      await w.unbind()
      const restored = join(w.root, 'restored.git')
      git(w.root, ['clone', '-q', '--mirror', w.saved, restored])
      expect(git(restored, ['show', `${older}:README.md`]).stdout).toBe('first\n')
    } finally {
      w.done()
    }
  })

  test('leaves nothing behind when the remote has every commit', async () => {
    const w = await world()
    try {
      await w.unbind()
      expect(existsSync(w.clone)).toBe(false)
      expect(existsSync(w.saved)).toBe(false)
    } finally {
      w.done()
    }
  })

  test('is refused while its commits cannot be read', async () => {
    const w = await world()
    try {
      const objects = join(w.clone, 'objects')
      for (const name of readdirSync(objects)) rmSync(join(objects, name), { recursive: true })
      await expect(w.unbind()).rejects.toThrow()
      expect(existsSync(w.clone)).toBe(true)
    } finally {
      w.done()
    }
  })
})
