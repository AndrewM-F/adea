// Remove project, then add the same folder again (Mac live evidence, Nov 28): Remove project
// revoked the folder's root bookmark but left the project's repository record and primary
// checkout record `ready`, still naming the revoked bookmark and the removed project, so the
// re-added project shared its folder with those stale records. Remove now retires the records only
// the removed project used (files on disk stay), so the re-added folder resolves through its new
// bookmark alone, and a folder replaced on disk still refuses as replaced.
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeDevReply,
  type DevCommand,
  type DevReply,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  createDesktopIdentityAuthority,
  type DesktopIdentityVerifier,
} from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import type { AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDevRuntimeHost } from '../shell/src/dev-runtime'
import { channelExecutor, commandFor, errorOf, okValue } from './fixtures/dev-runtime-commands'

const SHELL_HOST = '127.0.0.1'
const SHELL_ORIGIN = `http://${SHELL_HOST}:4791`

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-remove-readd-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}

const INSTALLATION_ID = '00000000-0000-4000-8000-0000000000c1'

const verifier: DesktopIdentityVerifier = {
  async verifySession() {
    return [SCOPE.workspaceId]
  },
  async verifyNodeEligibility() {
    return
  },
}

const noopAcpDriver: AcpLaneDriver = {
  driverId: 'scripted-acp',
  driverVersion: '1',
  async spawn() {
    return {
      ok: true,
      handshake: {
        protocolVersion: '1',
        capabilities: ['session'],
        sessionOperations: ['session.new'],
        history: 'unavailable' as const,
        processIdentity: 'scripted',
      },
    }
  },
  async close() {},
}

/** One ready ACP harness in the discovery inventory, so a harness start reaches the root check. */
function seedHarness(dataDir: string): void {
  const dir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const entry = {
    id: INSTALLATION_ID,
    scope: SCOPE,
    family: 'claude',
    displayName: 'Claude Code (ACP)',
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: '/opt/homebrew/bin/claude',
    executableLabel: 'claude',
    protocol: 'acp',
    acpAvailability: 'available',
    acpVersion: '1',
    version: '1.0.0',
    auth: 'ready',
    health: 'healthy',
    compatibility: 'compatible',
    capabilities: ['native', 'acp', 'models', 'resume'],
    sessionOperations: ['session.new', 'session.resume'],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: [],
    transport: 'direct_local',
    models: [],
    observedAt: new Date().toISOString(),
    generation: 1,
  }
  writeFileSync(
    join(dir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [{ kind: 'connection', entry }],
    })
  )
}

/** The host as bun/index.ts composes it (its own worktree service and repository registry). */
async function boot() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-remove-readd-')))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  seedHarness(dataDir)
  const identity = createDesktopIdentityAuthority({ dataDir, verifier, readSession: () => SESSION })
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
    acpDriver: noopAcpDriver,
    // As bun/index.ts composes it: one checkout prepared ahead of each New session.
    preparedWorktrees: 1,
  })
  mkdirSync(join(dataDir, 'dev-runtime', 'runtime'), { recursive: true })
  const execute = channelExecutor(authority)
  const run = async (command: DevCommand) => okValue(await execute(command))
  return { dataDir, host, execute, run }
}

type Shell = Awaited<ReturnType<typeof boot>>
type Listed = { id: string; projectId: string; repoId: string; kind: string; lifecycle: string }

function gitFolder(parent: string, name: string): string {
  const folder = join(parent, name)
  mkdirSync(folder)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  git('init', '-q', '-b', 'main')
  writeFileSync(join(folder, 'README.md'), 'keep me\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  return folder
}

async function listWorktrees(shell: Shell, body: Record<string, unknown> = {}) {
  return (await shell.run(commandFor('dev.worktree.list', SCOPE, body))).items as Listed[]
}

async function listRepos(shell: Shell, body: Record<string, unknown> = {}) {
  return (await shell.run(commandFor('dev.repo.list', SCOPE, body))).items as {
    id: string
    projectIds: string[]
  }[]
}

/** Add project: authorize the folder, import it, and wait for its auto-adopted primary checkout. */
async function addProject(shell: Shell, folder: string) {
  const bookmark = shell.host.roots.authorize({ scope: SCOPE, absolutePath: folder })
  const projectId = randomUUID()
  const project = await shell.run(
    commandFor('dev.project.import', SCOPE, { projectId, rootBookmarkId: bookmark.id })
  )
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await listWorktrees(shell, { projectId })).length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const [primary] = await listWorktrees(shell, { projectId })
  if (!primary) throw new Error('the imported project never got its primary checkout')
  return { bookmark, projectId, version: project.version as number, primary }
}

async function removeProject(shell: Shell, projectId: string, version: number) {
  await shell.run(
    commandFor(
      'dev.project.unbind',
      SCOPE,
      { projectId, expectedVersion: version },
      { resource: { kind: 'project', id: projectId, generation: version } }
    )
  )
}

function createSession(shell: Shell, primary: Listed): Promise<DevReply> {
  return shell.execute(
    commandFor('dev.session.create', SCOPE, {
      projectId: primary.projectId,
      repoId: primary.repoId,
      worktreeId: primary.id,
    })
  )
}

function acpConnect(shell: Shell, session: { id: string; generation: number }) {
  return shell.execute(
    commandFor(
      'dev.harness.acpConnect',
      SCOPE,
      {
        runtimeSessionId: session.id,
        expectedGeneration: session.generation,
        harnessInstallationId: INSTALLATION_ID,
      },
      { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
    )
  )
}

/** Every durable record file the worktree service and repository registry keep. */
function recordText(dataDir: string): string {
  return ['repos/registry.json', 'worktrees/worktrees.json']
    .map((file) => join(dataDir, 'dev-runtime', file))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n')
}

describe('Remove project, then add the same folder again', () => {
  test('remove retires the project records, keeps the files, and re-add resolves the folder', async () => {
    const shell = await boot()
    try {
      const folder = gitFolder(shell.dataDir, 'app')
      const first = await addProject(shell, folder)
      expect(first.primary).toMatchObject({ kind: 'primary', lifecycle: 'ready' })
      expect(await listRepos(shell)).toHaveLength(1)
      expect(recordText(shell.dataDir)).toContain(first.bookmark.id)

      await removeProject(shell, first.projectId, first.version)

      // The bookmark is revoked, and no record still resolves through it or the removed project.
      expect(
        shell.host.roots.list({ scope: SCOPE }).items.find((r) => r.id === first.bookmark.id)
      ).toMatchObject({ state: 'revoked', revokedReason: 'project removed' })
      expect(await listWorktrees(shell)).toEqual([])
      expect(await listRepos(shell)).toEqual([])
      expect(recordText(shell.dataDir)).not.toContain(first.bookmark.id)
      expect(recordText(shell.dataDir)).not.toContain(first.projectId)
      expect(errorOf(await createSession(shell, first.primary)).code).toBe('not_found')
      // The user's files stay exactly where they were.
      expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('keep me\n')
      expect(existsSync(join(folder, '.git', 'HEAD'))).toBe(true)

      const second = await addProject(shell, folder)
      expect(second.bookmark.id).not.toBe(first.bookmark.id)
      expect(
        shell.host.roots.validate({ scope: SCOPE, bookmarkId: second.bookmark.id }).state
      ).toBe('active')

      // The folder lists once, under the new project, through the new bookmark only.
      const listed = await listWorktrees(shell)
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({
        kind: 'primary',
        lifecycle: 'ready',
        projectId: second.projectId,
        repoId: second.primary.repoId,
      })
      expect(await listRepos(shell)).toEqual([
        expect.objectContaining({ id: second.primary.repoId, projectIds: [second.projectId] }),
      ])
      expect(recordText(shell.dataDir)).not.toContain(first.bookmark.id)
      expect(recordText(shell.dataDir)).toContain(second.bookmark.id)
      // The register hands the renderer the re-added project with its folder bound.
      expect((await shell.run(commandFor('dev.project.list', SCOPE, {}))).items).toEqual([
        expect.objectContaining({
          id: second.projectId,
          repoIds: [second.primary.repoId],
          repos: [
            expect.objectContaining({
              repoId: second.primary.repoId,
              rootBookmarkId: second.bookmark.id,
              canonicalRoot: folder,
            }),
          ],
        }),
      ])

      // New Session resolves the folder: a session binds, and its harness starts in it.
      const session = okValue(await createSession(shell, second.primary)) as {
        id: string
        generation: number
      }
      const connected = await acpConnect(shell, session)
      expect(connected.ok).toBe(true)
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  // Mac check R3/R10 (Nov 28): Remove project archives the project's sessions first, and the list
  // then dates them with `archivedAt`. The renderer's decoder refused that key, so every
  // projection read failed and every project said it had no folder on this device.
  test('the session list after Remove project decodes as the renderer reads it', async () => {
    const shell = await boot()
    try {
      const folder = gitFolder(shell.dataDir, 'app')
      const first = await addProject(shell, folder)
      const session = okValue(await createSession(shell, first.primary)) as {
        id: string
        generation: number
      }
      // An agent was prompted in it: only such a session keeps an archive entry (Dec 4).
      shell.host.projectSession?.markSessionActive(session.id)
      okValue(
        await shell.execute(
          commandFor(
            'dev.session.archive',
            SCOPE,
            { runtimeSessionId: session.id, expectedGeneration: session.generation },
            {
              resource: {
                kind: 'runtime_session',
                id: session.id,
                generation: session.generation,
              },
            }
          )
        )
      )
      await removeProject(shell, first.projectId, first.version)
      const reply = await shell.execute(commandFor('dev.session.list', SCOPE, {}))
      const decoded = decodeDevReply(JSON.parse(JSON.stringify(reply))) as DevReply
      expect(okValue(decoded)).toMatchObject({
        items: [
          expect.objectContaining({
            id: session.id,
            archived: true,
            archivedAt: expect.any(String),
          }),
        ],
      })

      // No list shows a session without its project: Unarchive refuses instead of losing it.
      const unarchive = commandFor(
        'dev.session.unarchive',
        SCOPE,
        { runtimeSessionId: session.id, expectedGeneration: session.generation },
        { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
      )
      expect(errorOf(await shell.execute(unarchive))).toMatchObject({
        code: 'invalid_state',
        message: 'This session’s project was removed, so it can’t be opened again.',
      })
      expect(
        (await shell.run(commandFor('dev.session.list', SCOPE, { archived: true }))).items
      ).toHaveLength(1)
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  test("a removed project's archived session can be deleted, and its worktree stays on disk", async () => {
    const shell = await boot()
    try {
      const project = await addProject(shell, gitFolder(shell.dataDir, 'app'))
      const { worktree } = (await shell.run(
        commandFor('dev.worktree.create', SCOPE, {
          projectId: project.projectId,
          repoId: project.primary.repoId,
          baseRef: 'main',
          branchName: 'feature',
        })
      )) as unknown as { worktree: Listed }
      const { canonicalRoot } = shell.host.worktreeService!.getWorktree(SCOPE, worktree.id)
      const notes = join(canonicalRoot, 'notes.md')
      writeFileSync(notes, 'work in progress\n')
      const session = okValue(await createSession(shell, worktree)) as {
        id: string
        generation: number
      }
      const named = { runtimeSessionId: session.id, expectedGeneration: session.generation }
      const bound = { kind: 'runtime_session', id: session.id, generation: session.generation }
      await shell.run(commandFor('dev.session.archive', SCOPE, named, { resource: bound }))
      await removeProject(shell, project.projectId, project.version)

      await shell.run(commandFor('dev.session.delete', SCOPE, named, { resource: bound }))
      expect((await shell.run(commandFor('dev.session.list', SCOPE, {}))).items).toEqual([])
      expect(readFileSync(notes, 'utf8')).toBe('work in progress\n')
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  test('a re-added folder replaced on disk refuses as replaced, not through a stale record', async () => {
    const shell = await boot()
    try {
      const folder = gitFolder(shell.dataDir, 'app')
      const first = await addProject(shell, folder)
      await removeProject(shell, first.projectId, first.version)
      const second = await addProject(shell, folder)
      const session = okValue(await createSession(shell, second.primary)) as {
        id: string
        generation: number
      }

      renameSync(folder, `${folder}-old`)
      gitFolder(shell.dataDir, 'app')

      expect(() =>
        shell.host.roots.validate({ scope: SCOPE, bookmarkId: second.bookmark.id })
      ).toThrow('authorized root was replaced on disk')
      expect(errorOf(await acpConnect(shell, session))).toMatchObject({
        code: 'unauthorized_root',
        message: `Project folder was replaced: ${folder}`,
      })
      // Nothing left from the removed project lists the folder as ready.
      expect(
        (await listWorktrees(shell)).filter((entry) => entry.projectId === first.projectId)
      ).toEqual([])
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  test("remove archives the project's other worktrees and keeps their files", async () => {
    const shell = await boot()
    try {
      const folder = gitFolder(shell.dataDir, 'app')
      const first = await addProject(shell, folder)
      const checkout = join(shell.dataDir, 'app-feature')
      execFileSync('git', ['-C', folder, 'worktree', 'add', '-q', '-b', 'feature', checkout])
      writeFileSync(join(checkout, 'notes.md'), 'work in progress\n')
      const adopted = await shell.host.worktreeService!.adoptWorktree({
        scope: SCOPE,
        repoId: first.primary.repoId,
        projectId: first.projectId,
        worktreePath: checkout,
      })

      await removeProject(shell, first.projectId, first.version)

      // Off the live list, kept on disk, and it cannot come back without its repository.
      expect(await listWorktrees(shell, { archived: false })).toEqual([])
      expect(await listWorktrees(shell)).toEqual([
        expect.objectContaining({ id: adopted.id, kind: 'external', lifecycle: 'archived' }),
      ])
      const archived = shell.host.worktreeService!.getWorktree(SCOPE, adopted.id)
      expect(() =>
        shell.host.worktreeService!.unarchiveWorktree({
          scope: SCOPE,
          worktreeId: adopted.id,
          expectedGeneration: archived.generation,
        })
      ).toThrow('repository not found')
      expect(readFileSync(join(checkout, 'notes.md'), 'utf8')).toBe('work in progress\n')
      expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('keep me\n')
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  test("remove retires the project's worktrees and leaves no prepared checkout behind", async () => {
    const shell = await boot()
    try {
      // Exercise native worktrees even on a host with a supported GitButler binary.
      writeFileSync(
        join(shell.dataDir, 'desktop-state', 'preferences.json'),
        JSON.stringify({ worktrees: 'on' })
      )
      // Authorized on its own: its worktrees live in the project's own .adea/worktrees.
      const folder = gitFolder(shell.dataDir, 'alone')
      const first = await addProject(shell, folder)
      const repoId = first.primary.repoId
      const managedBase = join(realpathSync(folder), '.adea', 'worktrees')
      const created = (await shell.run(
        commandFor('dev.worktree.create', SCOPE, {
          repoId,
          projectId: first.projectId,
          baseRef: 'main',
          branchName: 'feature',
        })
      )) as { worktree: { id: string; canonicalRoot: string } }
      const checkout = created.worktree.canonicalRoot
      expect(checkout.startsWith(managedBase)).toBe(true)
      writeFileSync(join(checkout, 'notes.md'), 'work in progress\n')
      await shell.run(commandFor('dev.worktree.prepare', SCOPE, { repoId }))
      await shell.host.worktreeService!.preparedIdle()
      const preparedOf = () =>
        execFileSync('git', ['-C', folder, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
          .split('\n')
          .filter((line) => line === 'locked adea-prepared')

      expect(preparedOf().length).toBeGreaterThan(0)

      await removeProject(shell, first.projectId, first.version)
      // Git drops the registrations before the background cleanup removes the now-empty folder.
      const preparedDir = join(managedBase, '.adea-prepared')
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (preparedOf().length === 0 && !existsSync(preparedDir)) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }

      expect(preparedOf()).toEqual([])
      expect(existsSync(preparedDir)).toBe(false)
      expect(await listWorktrees(shell, { archived: false })).toEqual([])
      expect(await listWorktrees(shell)).toEqual([
        expect.objectContaining({
          id: created.worktree.id,
          kind: 'managed',
          lifecycle: 'archived',
        }),
      ])
      // The user's work in it stays on disk.
      expect(readFileSync(join(checkout, 'notes.md'), 'utf8')).toBe('work in progress\n')
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  test('remove keeps the records another live project still uses', async () => {
    const shell = await boot()
    try {
      const folder = gitFolder(shell.dataDir, 'shared')
      const first = await addProject(shell, folder)
      // A second project bound to the same repository.
      const otherId = randomUUID()
      await shell.run(
        commandFor('dev.project.create', SCOPE, {
          projectId: otherId,
          repoIds: [first.primary.repoId],
        })
      )

      await removeProject(shell, first.projectId, first.version)

      expect(shell.host.roots.validate({ scope: SCOPE, bookmarkId: first.bookmark.id }).state).toBe(
        'active'
      )
      expect(await listRepos(shell)).toEqual([
        expect.objectContaining({ id: first.primary.repoId, projectIds: [otherId] }),
      ])
      // The primary checkout stays ready and now belongs to the project that still uses it.
      expect(await listWorktrees(shell)).toEqual([
        expect.objectContaining({
          id: first.primary.id,
          kind: 'primary',
          lifecycle: 'ready',
          projectId: otherId,
        }),
      ])
      const primary = (await listWorktrees(shell, { projectId: otherId }))[0]!
      expect((await createSession(shell, primary)).ok).toBe(true)
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })

  test('a folder on this computer leaves its project once nothing uses it, its bookmark kept', async () => {
    const shell = await boot()
    try {
      const main = gitFolder(shell.dataDir, 'app')
      const first = await addProject(shell, main)
      const docs = gitFolder(shell.dataDir, 'docs')
      const bookmark = shell.host.roots.authorize({ scope: SCOPE, absolutePath: docs })
      type Folder = { id: string; repoId?: string; hostId: string }
      const added = (await shell.run(
        commandFor('dev.project.folderAdd', SCOPE, {
          projectId: first.projectId,
          rootBookmarkId: bookmark.id,
        })
      )) as Folder
      const docsPrimary = async () =>
        (await listWorktrees(shell, { projectId: first.projectId })).find(
          (entry) => entry.repoId === added.repoId && entry.kind === 'primary'
        )
      for (let attempt = 0; attempt < 200 && !(await docsPrimary()); attempt += 1)
        await new Promise((resolve) => setTimeout(resolve, 10))
      expect(await docsPrimary()).toBeDefined()
      const remove = (folderId: string) =>
        shell.execute(
          commandFor('dev.project.folderRemove', SCOPE, { projectId: first.projectId, folderId })
        )
      const folders = async () =>
        (
          await shell.run(
            commandFor('dev.project.folderList', SCOPE, { projectId: first.projectId })
          )
        ).items as Folder[]

      // The project's main folder leaves only with the project.
      const mainFolder = (await folders()).find((entry) => entry.repoId === first.primary.repoId)!
      expect(errorOf(await remove(mainFolder.id))).toMatchObject({
        code: 'invalid_state',
        message: "the project's main folder leaves with the project",
      })

      // A worktree of the folder still in use holds it.
      const checkout = join(shell.dataDir, 'docs-feature')
      execFileSync('git', ['-C', docs, 'worktree', 'add', '-q', '-b', 'feature', checkout])
      const adopted = await shell.host.worktreeService!.adoptWorktree({
        scope: SCOPE,
        repoId: added.repoId!,
        projectId: first.projectId,
        worktreePath: checkout,
      })
      expect(errorOf(await remove(added.id))).toMatchObject({
        code: 'invalid_state',
        message: 'archive the worktrees in this folder first',
      })
      shell.host.worktreeService!.archiveWorktree({
        scope: SCOPE,
        worktreeId: adopted.id,
        expectedGeneration: adopted.generation,
      })

      // A session in it holds it until it is archived.
      const session = okValue(await createSession(shell, (await docsPrimary())!)) as {
        id: string
        generation: number
      }
      expect(errorOf(await remove(added.id))).toMatchObject({
        code: 'invalid_state',
        message: 'archive the sessions in this folder first',
      })
      await shell.run(
        commandFor(
          'dev.session.archive',
          SCOPE,
          { runtimeSessionId: session.id, expectedGeneration: session.generation },
          { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
        )
      )

      expect((await remove(added.id)).ok).toBe(true)
      expect((await folders()).map((entry) => entry.id)).toEqual([mainFolder.id])
      expect(await docsPrimary()).toBeUndefined()
      expect((await listRepos(shell)).map((repo) => repo.id)).toEqual([first.primary.repoId])
      // The folder stays on disk and its bookmark stays authorized, so it can be added again.
      expect(readFileSync(join(docs, 'README.md'), 'utf8')).toBe('keep me\n')
      expect(shell.host.roots.validate({ scope: SCOPE, bookmarkId: bookmark.id }).state).toBe(
        'active'
      )
      const again = (await shell.run(
        commandFor('dev.project.folderAdd', SCOPE, {
          projectId: first.projectId,
          rootBookmarkId: bookmark.id,
        })
      )) as Folder
      expect(again.repoId).not.toBe(added.repoId)
      expect(await folders()).toHaveLength(2)
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })
})

describe('Delete worktree', () => {
  test('waits for the Chat agent of a session that was closed and opened again', async () => {
    const shell = await boot()
    try {
      const project = await addProject(shell, gitFolder(shell.dataDir, 'app'))
      const { worktree } = (await shell.run(
        commandFor('dev.worktree.create', SCOPE, {
          projectId: project.projectId,
          repoId: project.primary.repoId,
          baseRef: 'main',
          branchName: 'feature',
        })
      )) as unknown as { worktree: Listed }
      const session = okValue(await createSession(shell, worktree)) as {
        id: string
        generation: number
      }
      const named = { runtimeSessionId: session.id, expectedGeneration: session.generation }
      const bound = { kind: 'runtime_session', id: session.id, generation: session.generation }
      for (const operation of ['dev.session.archive', 'dev.session.unarchive'] as const)
        await shell.run(commandFor(operation, SCOPE, named, { resource: bound }))
      expect((await acpConnect(shell, session)).ok).toBe(true)

      const { generation } = shell.host.worktreeService!.getWorktree(SCOPE, worktree.id)
      const plan = await shell.run(
        commandFor(
          'dev.worktree.cleanupPlan',
          SCOPE,
          {
            worktreeId: worktree.id,
            expectedGeneration: generation,
            selectedOwnedResourceIds: [],
            allowedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
          },
          { resource: { kind: 'worktree', id: worktree.id, generation } }
        )
      )
      expect(plan.blockers).toContainEqual({
        code: 'cleanup_blocked',
        message: '1 agent is still running in it; close the session first',
      })
    } finally {
      shell.host.dispose()
      rmSync(shell.dataDir, { recursive: true, force: true })
    }
  })
})
