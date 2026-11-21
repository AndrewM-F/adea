// Control Plane #5 F-03 (adea#250): the desktop keeps the Local Control Plane's project grants
// snapshot in step with its own grant store, fail closed.
import { describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOwnerApprovalVerifier, type OwnerApproval } from '../shell/src/dev-runtime/authority'
import {
  controlPlaneProjectGrantsEnvironment,
  controlPlaneProjectGrantsFile,
  createControlPlaneGrantSync,
  type ControlPlaneProjectIdResolver,
} from '../shell/src/dev-runtime/control-plane-grants'
import {
  createProjectGrantAuthority,
  type ProjectGrantRecord,
} from '../shell/src/dev-runtime/grants'
import { createRootBookmarkAuthority } from '../shell/src/dev-runtime/roots'
import { createCredentialVault } from '../shell/src/dev-runtime/vault'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const
const desktopProject = '00000000-0000-4000-8000-000000000020'
const unmappedProject = '00000000-0000-4000-8000-000000000021'
const cpProject = 'prj_01JABCDEF0123456789ABCDEFG'
const cpWorkspace = 'wsp_01JABCDEF0123456789ABCDEFG'

const resolveIds: ControlPlaneProjectIdResolver = (grant) =>
  grant.projectId === desktopProject
    ? { projectId: cpProject, workspaceId: cpWorkspace }
    : undefined

function setup() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-cp-grants-')))
  const verifier = createOwnerApprovalVerifier({ dataDir })
  let sequence = 0
  const approved = (action: string): OwnerApproval => {
    const approval: OwnerApproval = {
      method: 'owner_dialog',
      reference: `consent-${++sequence}`,
      scope,
      issuedAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    verifier.recordIssuance(approval, scope, action)
    return approval
  }
  const roots = createRootBookmarkAuthority({ dataDir, approvalVerifier: verifier })
  const sync = createControlPlaneGrantSync({ dataDir, roots, resolveIds })
  const grants = createProjectGrantAuthority({
    dataDir,
    roots,
    vault: createCredentialVault({
      dataDir,
      credentialStore: { get: () => undefined, set: () => undefined, delete: () => false },
      approvalVerifier: verifier,
    }),
    approvalVerifier: verifier,
    onChange: (records) => sync.sync(records),
  })
  const mint = (name: string) => {
    const folder = join(dataDir, name)
    mkdirSync(folder, { recursive: true })
    return roots.mint({
      scope,
      label: name,
      kind: 'repository',
      absolutePath: folder,
      approval: approved('authorize a root bookmark'),
    })
  }
  const grant = (projectId: string, rootBookmarkId: string) =>
    grants.create({
      scope,
      projectId,
      rootBookmarkId,
      approval: approved('grant a project its root'),
    })
  const snapshot = () =>
    JSON.parse(readFileSync(controlPlaneProjectGrantsFile(dataDir), 'utf8')) as {
      schemaVersion: number
      grants: { projectId: string; workspaceId?: string; root: string; state: string }[]
    }
  return { dataDir, roots, grants, sync, mint, grant, snapshot }
}

describe('Local Control Plane project grants snapshot', () => {
  test('writes each mapped grant with its validated root, owner-only, and leaves unmapped ones out', () => {
    const { dataDir, mint, grant, snapshot } = setup()
    try {
      const root = mint('checkout')
      grant(desktopProject, root.id)
      grant(unmappedProject, mint('other').id)
      expect(snapshot()).toEqual({
        schemaVersion: 1,
        grants: [
          {
            projectId: cpProject,
            workspaceId: cpWorkspace,
            root: root.canonicalRoot,
            state: 'active',
          },
        ],
      })
      const file = controlPlaneProjectGrantsFile(dataDir)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(controlPlaneProjectGrantsEnvironment(dataDir)).toEqual({
        CONTROL_PLANE_PROJECT_GRANTS_FILE: file,
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a revocation is written as revoked, and a fresh grant for the project is active again', () => {
    const { dataDir, mint, grant, grants, snapshot } = setup()
    try {
      const root = mint('checkout')
      const first = grant(desktopProject, root.id)
      grants.revoke({ scope, grantId: first.id, expectedVersion: first.version })
      expect(snapshot().grants).toEqual([
        { projectId: cpProject, workspaceId: cpWorkspace, root: '/', state: 'revoked' },
      ])
      grant(desktopProject, root.id)
      // One entry per project: the Control Plane lets a revoked entry win, so the snapshot
      // must not keep the old revocation beside the new grant.
      expect(snapshot().grants).toEqual([
        {
          projectId: cpProject,
          workspaceId: cpWorkspace,
          root: root.canonicalRoot,
          state: 'active',
        },
      ])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a root replaced by a symlink writes no active grant', () => {
    const { dataDir, mint, grant, grants, sync, snapshot } = setup()
    try {
      const root = mint('checkout')
      grant(desktopProject, root.id)
      expect(snapshot().grants).toHaveLength(1)
      const outside = join(dataDir, 'outside')
      mkdirSync(outside)
      renameSync(root.canonicalRoot, join(dataDir, 'moved'))
      symlinkSync(outside, root.canonicalRoot)
      sync.sync(grants.all())
      expect(snapshot().grants).toEqual([])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a resolver that throws or returns a malformed id writes nothing for that grant', () => {
    const { dataDir, roots, mint, grant, grants } = setup()
    try {
      grant(desktopProject, mint('checkout').id)
      const records: ReadonlyArray<ProjectGrantRecord> = grants.all()
      for (const resolver of [
        () => {
          throw new Error('lookup failed')
        },
        () => ({ projectId: desktopProject }),
        () => ({ projectId: 'prj_lowercase' }),
      ] satisfies ControlPlaneProjectIdResolver[]) {
        const projected = createControlPlaneGrantSync({
          dataDir,
          roots,
          resolveIds: resolver,
        }).sync(records)
        expect(projected).toEqual([])
      }
      // A malformed workspace id is dropped; the grant still admits runtime starts.
      const projected = createControlPlaneGrantSync({
        dataDir,
        roots,
        resolveIds: () => ({ projectId: cpProject, workspaceId: 'not-a-workspace' }),
      }).sync(records)
      expect(projected).toEqual([
        { projectId: cpProject, root: expect.any(String), state: 'active' },
      ])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a failed write removes the previous snapshot, so a stale grant fails closed', () => {
    const { dataDir, roots, mint, grant, grants, snapshot } = setup()
    try {
      const root = mint('checkout')
      const first = grant(desktopProject, root.id)
      expect(snapshot().grants).toHaveLength(1)
      const file = controlPlaneProjectGrantsFile(dataDir)
      const failing = createControlPlaneGrantSync({
        dataDir,
        roots,
        resolveIds,
        write: () => {
          throw new Error('disk full')
        },
      })
      // The revocation cannot be written: the old snapshot, which still names the grant as
      // active, must not survive for the Control Plane to read.
      grants.revoke({ scope, grantId: first.id, expectedVersion: first.version })
      expect(() => failing.sync(grants.all())).toThrow('disk full')
      expect(() => statSync(file)).toThrow()
      // With no snapshot left, a failure still reports the write error.
      expect(() => failing.sync(grants.all())).toThrow('disk full')
      expect(() => statSync(file)).toThrow()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
