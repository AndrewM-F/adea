import { expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ensureManagedReposRoot,
  ensureManagedWorktreeBase,
  provenManagedReposRoot,
  proveManagedWorktreeRoot,
} from '../shell/src/dev-runtime/repos/managed'
import { OwnerOnlyAclError, type WindowsOwnerAcl } from '../shell/src/windows-owner-acl'
import { identityOfPath } from '../shell/src/dev-runtime/worktrees/identity'

const repoId = '00000000-0000-4000-8000-000000000001'
const siblingRepoId = '00000000-0000-4000-8000-000000000002'
const name = 'feature-slot'

function syntheticCheckout(check: (input: Parameters<typeof proveManagedWorktreeRoot>[0]) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-checkout-proof-'))
  try {
    const base = ensureManagedWorktreeBase(dataDir, repoId)
    ensureManagedWorktreeBase(dataDir, siblingRepoId)
    const canonicalRoot = join(base, name)
    mkdirSync(canonicalRoot)
    writeFileSync(join(canonicalRoot, '.git'), 'synthetic linked-worktree marker\n')
    check({ dataDir, repoId, name, canonicalRoot, rootIdentity: identityOfPath(canonicalRoot) })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('the exact recorded source checkout has a stable directory proof', () => {
  syntheticCheckout((input) => {
    expect(proveManagedWorktreeRoot(input)).toBe(input.canonicalRoot)
    writeFileSync(join(input.canonicalRoot, 'README.md'), 'synthetic project\n')
    expect(proveManagedWorktreeRoot(input)).toBe(input.canonicalRoot)
  })
})

test('a different repository or checkout record is refused', () => {
  syntheticCheckout((input) => {
    expect(() => proveManagedWorktreeRoot({ ...input, repoId: siblingRepoId })).toThrow()
    expect(() => proveManagedWorktreeRoot({ ...input, name: 'another-slot' })).toThrow()
  })
})

test('a replaced directory cannot use an earlier registered identity', () => {
  syntheticCheckout((input) => {
    renameSync(input.canonicalRoot, input.canonicalRoot + '-old')
    mkdirSync(input.canonicalRoot)
    writeFileSync(join(input.canonicalRoot, '.git'), 'synthetic replacement\n')
    expect(() => proveManagedWorktreeRoot(input)).toThrow('root was replaced')
  })
})

test.skipIf(process.platform === 'win32')('a base with relaxed permissions is refused', () => {
  syntheticCheckout((input) => {
    const base = ensureManagedWorktreeBase(input.dataDir, repoId)
    chmodSync(base, 0o755)
    expect(() => proveManagedWorktreeRoot(input)).toThrow('must be owner-only')
  })
})

// adea#336: Bun on Windows reports every directory as mode 0666, so the mode-bit proof refused the
// managed root on every Windows machine and no Worktree session could start there. On Windows the
// proof is the folder's access list. The checker is simulated here (tests/cli.test.ts and the
// device run cover the real icacls); the directories are real.
const USER_SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'
const OTHER_SID = 'S-1-5-21-1004336348-1177238915-682003330-1002'

/** A Windows access-list checker over an in-memory owner and grant list per path. */
function simulatedAcl(options: { inherited?: readonly string[]; failRestrict?: boolean } = {}) {
  const lists = new Map<string, { owner: string; broad: readonly string[] }>()
  const restricted: string[] = []
  const entry = (path: string) =>
    lists.get(path) ?? {
      owner: USER_SID,
      broad: options.inherited ?? ['Authenticated Users'],
    }
  const acl: WindowsOwnerAcl = {
    userSid: () => USER_SID,
    read: () => 'D:PAI',
    owner: (path) => entry(path).owner,
    restrict(path) {
      if (options.failRestrict) throw new OwnerOnlyAclError(`${path}: icacls failed`)
      restricted.push(path)
      lists.set(path, { owner: entry(path).owner, broad: [] })
    },
    assert(path) {
      const { broad } = entry(path)
      if (broad.length > 0) throw new OwnerOnlyAclError(`${path} is open`, broad)
    },
    ensureDirectory: () => undefined,
  }
  return { acl, lists, restricted }
}

function windowsDataDir(check: (dataDir: string) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-managed-win-'))
  try {
    // What Bun reports on Windows, whatever the access list says.
    chmodSync(dataDir, 0o777)
    check(dataDir)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('Windows: a managed root it makes gets an owner-only access list, whatever the mode says', () => {
  windowsDataDir((dataDir) => {
    const { acl, restricted } = simulatedAcl()
    const base = ensureManagedWorktreeBase(dataDir, repoId, acl)
    expect(base).toBe(join(realpathSync(dataDir), 'dev-runtime', 'managed-worktrees', repoId))
    // Every folder it made, not only the last: each inherited the data dir's grants.
    expect(restricted).toEqual([
      join(realpathSync(dataDir), 'dev-runtime'),
      join(realpathSync(dataDir), 'dev-runtime', 'managed-worktrees'),
      base,
    ])
    chmodSync(base, 0o777)
    expect(ensureManagedWorktreeBase(dataDir, repoId, acl)).toBe(base)
    const root = ensureManagedReposRoot(dataDir, acl)
    expect(provenManagedReposRoot(dataDir, acl)).toBe(root)
  })
})

test('Windows: an existing managed root this user owns is made owner-only; anyone else’s is refused', () => {
  windowsDataDir((dataDir) => {
    const base = join(realpathSync(dataDir), 'dev-runtime', 'managed-worktrees', repoId)
    mkdirSync(base, { recursive: true })
    // Left by a build that could not prove it: this user's, with the drive's grants.
    const own = simulatedAcl()
    expect(ensureManagedWorktreeBase(dataDir, repoId, own.acl)).toBe(base)
    expect(own.restricted).toEqual([base])
    // Someone else made it: never taken over.
    const other = simulatedAcl()
    other.lists.set(base, { owner: OTHER_SID, broad: ['Users'] })
    expect(() => ensureManagedWorktreeBase(dataDir, repoId, other.acl)).toThrow(
      `owned by ${OTHER_SID}`
    )
    expect(other.restricted).toEqual([])
    // A proof that only reads (no create) never changes a list.
    const reading = simulatedAcl()
    expect(() => provenManagedReposRoot(dataDir, reading.acl)).toThrow('managed root is missing')
    mkdirSync(join(realpathSync(dataDir), 'dev-runtime', 'managed-repos'))
    expect(() => provenManagedReposRoot(dataDir, reading.acl)).toThrow('must be owner-only')
    expect(reading.restricted).toEqual([])
  })
})

test('Windows: a managed root whose list cannot be set is refused, never used', () => {
  windowsDataDir((dataDir) => {
    const { acl } = simulatedAcl({ failRestrict: true })
    expect(() => ensureManagedWorktreeBase(dataDir, repoId, acl)).toThrow(
      'the managed root must be owner-only'
    )
  })
})
