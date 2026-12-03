// A new session records where its folder is: this runtime's own device and the worktree's root.
// Sessions stored before that keep decoding and listing as they were.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import type {
  DevCommand,
  DevRuntimePage,
  Project,
  RuntimeSession,
  Scope,
} from '@adea-ai/types/dev-runtime'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const project: Project = {
  id: '00000000-0000-4000-8000-000000000020',
  scope,
  repoIds: ['00000000-0000-4000-8000-000000000030'],
  lifecycle: 'ready',
  version: 1,
}
const worktreeId = '00000000-0000-4000-8000-000000000050'

function command(operation: string, body: unknown): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: `request-${operation}`,
    nonce: 'test-nonce',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scope,
    capabilities: ['dev.session.manage', 'dev.session.read'],
    body,
  } as DevCommand
}

describe('a session records its host and folder', () => {
  test('created here: this device and the worktree root, kept across a reopen', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-session-host-'))
    try {
      const open = () =>
        registerProjectSessionRuntime({
          authority: { registerCommandProvider() {} },
          dataDir,
          scope,
          validateSessionCreation: () => ({ folderPath: '/Users/me/code/adea' }),
        })
      const runtime = open()
      runtime.upsertProject(project)
      const created = runtime.providers['dev.session.create']!(
        command('dev.session.create', {
          projectId: project.id,
          repoId: project.repoIds[0],
          worktreeId,
        })
      ) as RuntimeSession
      expect(created.hostId).toBe(`device:${scope.runtimeNodeId}`)
      expect(created.folderPath).toBe('/Users/me/code/adea')

      const listed = open().providers['dev.session.list']!(
        command('dev.session.list', {})
      ) as DevRuntimePage<RuntimeSession>
      expect(listed.items[0]).toMatchObject({
        id: created.id,
        hostId: `device:${scope.runtimeNodeId}`,
        folderPath: '/Users/me/code/adea',
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a session stored before hosts were recorded lists without them', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-session-host-'))
    try {
      const runtime = registerProjectSessionRuntime({
        authority: { registerCommandProvider() {} },
        dataDir,
        scope,
      })
      runtime.upsertProject(project)
      runtime.upsertSession({
        id: '00000000-0000-4000-8000-000000000040',
        scope,
        projectId: project.id,
        repoId: project.repoIds[0]!,
        worktreeId,
        lifecycle: 'ready',
        archived: false,
        projection: 'structured',
        generation: 1,
        version: 1,
      })
      const listed = runtime.providers['dev.session.list']!(
        command('dev.session.list', {})
      ) as DevRuntimePage<RuntimeSession>
      expect(listed.items[0]!.hostId).toBeUndefined()
      expect(listed.items[0]!.folderPath).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
