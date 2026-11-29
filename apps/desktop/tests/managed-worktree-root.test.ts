import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ensureManagedWorktreeBase,
  proveManagedWorktreeRoot,
} from '../shell/src/dev-runtime/repos/managed'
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
