import { expect, test } from 'bun:test'

import { toListedWorktreeDto } from '../shell/src/dev-runtime/worktrees/register'
import type { WorktreeRecord } from '../shell/src/dev-runtime/worktrees/service'

const record = (overrides: Partial<WorktreeRecord> = {}): WorktreeRecord => ({
  id: 'worktree-1',
  scope: {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  },
  projectId: 'project-1',
  repoId: 'repo-1',
  kind: 'primary',
  name: 'checkout',
  canonicalRoot: '/private/tmp/deleted-checkout',
  rootIdentity: { mtimeNs: '1', size: '1' },
  provenance: 'external',
  lifecycle: 'ready',
  bootstrap: { state: 'completed' },
  archived: false,
  generation: 1,
  version: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...overrides,
})

test('a ready worktree whose root is gone lists as recovery_required', () => {
  expect(toListedWorktreeDto(record(), () => false).lifecycle).toBe('recovery_required')
})

test('a ready worktree whose root exists lists as ready', () => {
  expect(toListedWorktreeDto(record(), () => true).lifecycle).toBe('ready')
})

test('a worktree that is not ready keeps its lifecycle and is not checked on disk', () => {
  let checked = false
  const listed = toListedWorktreeDto(record({ lifecycle: 'creating' }), () => {
    checked = true
    return false
  })
  expect(listed.lifecycle).toBe('creating')
  expect(checked).toBe(false)
})
