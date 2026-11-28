// Root bookmark audit wiring (Nov 27 live cert): the shipped shell composes the Dev Runtime host
// with no injected audit sink (bun/index.ts), and Remove project revoked the folder's bookmark
// with no `root.revoked` entry anywhere. The host now hands the roots authority the workspace's
// audit trail, the same file the connections audit writes, so minting and revoking a root are
// both recorded there, by bookmark id only: no folder path, label or reason.
import { describe, expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand, Project, Scope } from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { workspaceAuditFile } from '../shell/src/dev-runtime/connections/store'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { commandFor } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4791`

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-root-audit-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

const verifier: DesktopIdentityVerifier = {
  async verifySession() {
    return [SCOPE.workspaceId]
  },
  async verifyNodeEligibility() {
    return
  },
}

type AuditLine = { action: string; subjectId: string; outcome: string; detail?: unknown }

/** The host exactly as bun/index.ts composes it: no `audit` sink is injected. */
async function boot() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-root-audit-')))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier,
    readSession: () => SESSION,
  })
  const authority = createChannelAuthority({
    shellHost: SHELL_HOST,
    shellOrigin: SHELL_ORIGIN,
    authorizeCommand: async (command) => {
      identity.assertCommandScope(command.scope)
      await identity.ensureNodeEligible()
    },
  })
  const gateway = createChannelGateway({
    authority,
    invoke: async () => ({ ok: true, value: null }),
    shellOrigin: SHELL_ORIGIN,
  })
  await identity.bind({ session: SESSION, claimed: SCOPE })
  const host = createDevRuntimeHost({
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    credentialStore: createInMemoryVaultKeyStore(),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
  })
  return { dataDir, host }
}

function readAudit(file: string): AuditLine[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as AuditLine)
}

describe('root bookmark audit in the shipped composition', () => {
  test('Remove project writes root.revoked to the workspace audit trail', async () => {
    const { dataDir, host } = await boot()
    try {
      const projectSession = host.projectSession!
      const folder = join(dataDir, 'private-folder-name')
      mkdirSync(folder)
      const bookmark = host.roots.authorize({ scope: SCOPE, absolutePath: folder })

      // The import answers once its repository is adopted (bounded), so it is awaited.
      const importProject = projectSession.providers['dev.project.import']! as (
        command: DevCommand
      ) => Promise<Project>
      const projectId = randomUUID()
      const project = await importProject(
        commandFor('dev.project.import', SCOPE, { projectId, rootBookmarkId: bookmark.id })
      )

      const unbind = projectSession.providers['dev.project.unbind']! as (
        command: DevCommand
      ) => unknown
      await unbind(
        commandFor(
          'dev.project.unbind',
          SCOPE,
          { projectId, expectedVersion: project.version },
          { resource: { kind: 'project', id: projectId, generation: project.version } }
        )
      )

      const revokedRecord = host.roots
        .list({ scope: SCOPE })
        .items.find((r) => r.id === bookmark.id)
      expect(revokedRecord?.state).toBe('revoked')
      expect(revokedRecord?.revokedReason).toBe('project removed')

      // The same file the connections audit writes for this workspace.
      const file = workspaceAuditFile(dataDir, SCOPE)
      const entries = readAudit(file).filter((entry) => entry.action.startsWith('root.'))
      expect(entries.map((entry) => [entry.action, entry.subjectId, entry.outcome])).toEqual([
        ['root.minted', bookmark.id, 'granted'],
        ['root.revoked', bookmark.id, 'revoked'],
      ])
      // Nothing personal beyond the bookmark id: no folder path, name or reason.
      const text = readFileSync(file, 'utf8')
      expect(text).not.toContain(folder)
      expect(text).not.toContain('private-folder-name')
      expect(text).not.toContain('project removed')
    } finally {
      host.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
