// A project's folders on this computer and on SSH machines (adea#316): the store, its version 0
// to 1 migration, and the folder operations over the project register.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import {
  projectFoldersContext,
  registerProjectFoldersRuntime,
} from '../shell/src/dev-runtime/projects/folders-register'
import {
  createProjectFolderStore,
  ProjectFolderStoreError,
  projectFoldersPath,
} from '../shell/src/dev-runtime/projects/project-folders'
import type {
  DevCommand,
  DevError,
  DevRuntimePage,
  Project,
  ProjectFolder,
  RuntimeSession,
  Scope,
} from '@adea-ai/types/dev-runtime'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const projectId = '00000000-0000-4000-8000-000000000020'
const otherProjectId = '00000000-0000-4000-8000-000000000021'
const repoId = '00000000-0000-4000-8000-000000000030'

function command(operation: string, body: unknown): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: `request-${operation}`,
    nonce: 'test-nonce',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scope,
    capabilities: ['dev.project.manage', 'dev.project.read'],
    body,
  } as DevCommand
}

function withDataDir(run: (dataDir: string) => Promise<void> | void) {
  return async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-project-folders-'))
    try {
      await run(dataDir)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

const imported: Project = {
  id: projectId,
  scope,
  repoIds: [repoId],
  repos: [{ repoId, rootBookmarkId: 'bookmark-1', canonicalRoot: '/work/adea' }],
  lifecycle: 'ready',
  version: 1,
}

type Root = { id: string; machine: string; path: string }

function compose(
  dataDir: string,
  options: {
    roots?: Root[]
    rootsIncomplete?: boolean
    remotes?: Record<string, { name: string; url: string }[]>
    bookmarks?: Record<string, string>
    releaseLocalRepo?: Parameters<typeof registerProjectFoldersRuntime>[0]['releaseLocalRepo']
  } = {}
) {
  const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
  const authority = {
    registerCommandProvider(operation: string, handler: (issued: DevCommand) => unknown) {
      providers.set(operation, async (issued) => handler(issued))
    },
  }
  const projects = registerProjectSessionRuntime({ authority, dataDir, scope })
  const roots = options.roots ?? []
  const folders = registerProjectFoldersRuntime({
    authority,
    scope,
    store: createProjectFolderStore({ path: projectFoldersPath(dataDir, scope) }),
    projects,
    resolveRoot: (bookmarkId) => {
      const canonicalRoot = options.bookmarks?.[bookmarkId]
      if (!canonicalRoot) throw { code: 'unauthorized_root', retryable: false, message: 'no' }
      return { canonicalRoot }
    },
    machineRoots: {
      roots: () => roots as never,
      incomplete: () => options.rootsIncomplete ?? false,
      gitRemotes: async (rootId) => {
        const found = options.remotes?.[rootId]
        if (!found) throw new Error('not a git repository')
        return found
      },
    },
    localRemotes: async (path) => options.remotes?.[path] ?? [],
    ...(options.releaseLocalRepo ? { releaseLocalRepo: options.releaseLocalRepo } : {}),
  })
  const run = async <T>(operation: string, body: unknown): Promise<T> =>
    (await providers.get(operation)!(command(operation, body))) as T
  return { projects, folders, roots, run }
}

async function refusal(promise: Promise<unknown>): Promise<DevError> {
  try {
    await promise
  } catch (error) {
    return error as DevError
  }
  throw new Error('expected a refusal')
}

describe('project folder store', () => {
  test(
    'version 0: a project imported before folders lists its folder on this computer',
    withDataDir((dataDir) => {
      const path = projectFoldersPath(dataDir, scope)
      const store = createProjectFolderStore({
        path,
        now: () => new Date('2026-12-02T12:00:00.000Z'),
      })
      expect(store.list()).toEqual([])
      store.reconcile([{ projectId, repos: [{ repoId, canonicalRoot: '/work/adea' }] }])
      const [folder] = store.list(projectId)
      expect(folder).toMatchObject({
        projectId,
        hostId: 'local',
        path: '/work/adea',
        repoId,
        addedAt: '2026-12-02T12:00:00.000Z',
      })
      const file = JSON.parse(readFileSync(path, 'utf8'))
      expect(file.schemaVersion).toBe(1)
      // A second reconcile changes nothing and keeps the folder's id.
      store.reconcile([{ projectId, repos: [{ repoId, canonicalRoot: '/work/adea' }] }])
      expect(store.list(projectId)[0]!.id).toBe(folder!.id)
    })
  )

  test(
    'reconcile drops folders whose binding or root is gone and follows a moved root',
    withDataDir((dataDir) => {
      const store = createProjectFolderStore({ path: projectFoldersPath(dataDir, scope) })
      store.reconcile([{ projectId, repos: [{ repoId, canonicalRoot: '/work/adea' }] }])
      const remote = store.add({
        projectId,
        hostId: 'ssh:omarchy',
        path: '/srv/adea',
        rootId: 'r1',
      })
      store.reconcile([{ projectId, repos: [{ repoId, canonicalRoot: '/moved/adea' }] }])
      expect(store.list(projectId).map((folder) => folder.path)).toEqual([
        '/moved/adea',
        '/srv/adea',
      ])
      store.reconcile([{ projectId, repos: [] }], new Set(['r1']))
      expect(store.list(projectId).map((folder) => folder.id)).toEqual([remote.id])
      store.reconcile([], new Set())
      expect(store.list()).toEqual([])
    })
  )

  test(
    'a file this build cannot read is refused and left as it is',
    withDataDir((dataDir) => {
      const path = projectFoldersPath(dataDir, scope)
      mkdirSync(dirname(path), { recursive: true })
      const newer = JSON.stringify({ schemaVersion: 2, folders: [], more: true })
      writeFileSync(path, newer)
      const store = createProjectFolderStore({ path })
      expect(() => store.list()).toThrow(ProjectFolderStoreError)
      expect(() => store.reconcile([])).toThrow(ProjectFolderStoreError)
      expect(readFileSync(path, 'utf8')).toBe(newer)
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          folders: [{ id: 'f', projectId, hostId: 'local', path: '/x', addedAt: 'now' }],
        })
      )
      // A folder on this computer without its repository binding is not one this build wrote.
      expect(() => store.list()).toThrow(ProjectFolderStoreError)
    })
  )

  test(
    'labels and identities are set and cleared',
    withDataDir((dataDir) => {
      const store = createProjectFolderStore({ path: projectFoldersPath(dataDir, scope) })
      const folder = store.add({
        projectId,
        hostId: 'ssh:omarchy',
        path: '/srv/adea',
        rootId: 'r1',
      })
      expect(
        store.update(folder.id, { label: 'api', repoIdentity: 'gitlab.com/a/b' })
      ).toMatchObject({ label: 'api', repoIdentity: 'gitlab.com/a/b' })
      expect(store.update(folder.id, { label: undefined })!.label).toBeUndefined()
      expect(store.update('nope', { label: 'x' })).toBeUndefined()
    })
  )
})

describe('project folder operations', () => {
  test(
    'a project lists its folder on this computer with its repository identity',
    withDataDir(async (dataDir) => {
      const { projects, run } = compose(dataDir, {
        remotes: { '/work/adea': [{ name: 'origin', url: 'git@gitlab.com:adea-ai/ade/adea.git' }] },
      })
      projects.upsertProject(imported)
      const page = await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', {})
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({
        projectId,
        hostId: 'local',
        path: '/work/adea',
        repoId,
        repoIdentity: 'gitlab.com/adea-ai/ade/adea',
      })
    })
  )

  test(
    'a folder on a machine joins the project and leaves it again, its root kept',
    withDataDir(async (dataDir) => {
      const roots: Root[] = [{ id: 'root-1', machine: 'omarchy', path: '/home/me/adea' }]
      const { projects, run } = compose(dataDir, {
        roots,
        remotes: {
          '/work/adea': [{ name: 'origin', url: 'https://gitlab.com/adea-ai/ade/adea' }],
          'root-1': [{ name: 'origin', url: 'git@gitlab.com:adea-ai/ade/adea.git' }],
        },
      })
      projects.upsertProject(imported)
      const added = await run<ProjectFolder>('dev.project.folderAdd', {
        projectId,
        machineRootId: 'root-1',
      })
      expect(added).toMatchObject({
        hostId: 'ssh:omarchy',
        path: '/home/me/adea',
        rootId: 'root-1',
        repoIdentity: 'gitlab.com/adea-ai/ade/adea',
      })
      // Adding it again answers the same folder; another project cannot take it.
      expect(
        (await run<ProjectFolder>('dev.project.folderAdd', { projectId, machineRootId: 'root-1' }))
          .id
      ).toBe(added.id)
      expect(
        (
          await refusal(
            run('dev.project.folderAdd', { projectId: otherProjectId, machineRootId: 'root-1' })
          )
        ).code
      ).toBe('identity_mismatch')

      const listed = await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', {
        projectId,
      })
      expect(listed.items.map((folder) => folder.hostId)).toEqual(['local', 'ssh:omarchy'])
      expect(new Set(listed.items.map((folder) => folder.repoIdentity)).size).toBe(1)

      const removed = await run<ProjectFolder>('dev.project.folderRemove', {
        projectId,
        folderId: added.id,
      })
      expect(removed.id).toBe(added.id)
      expect(
        (await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', { projectId })).items
      ).toHaveLength(1)
      expect(roots).toHaveLength(1)
    })
  )

  test(
    'folders on machines stay while the approved roots cannot be read',
    withDataDir(async (dataDir) => {
      const root: Root = { id: 'root-1', machine: 'omarchy', path: '/home/me/adea' }
      const first = compose(dataDir, { roots: [root] })
      first.projects.upsertProject(imported)
      await first.run('dev.project.folderAdd', { projectId, machineRootId: 'root-1' })

      const hosts = (from: ReturnType<typeof compose>) =>
        from.folders.folders(projectId).map((folder) => folder.hostId)
      expect(hosts(compose(dataDir, { roots: [], rootsIncomplete: true }))).toEqual([
        'local',
        'ssh:omarchy',
      ])
      // Read in full, a root that is gone takes its folder with it.
      expect(hosts(compose(dataDir, { roots: [] }))).toEqual(['local'])
    })
  )

  test(
    'a folder on this computer is bound from its bookmark, as the project next repository',
    withDataDir(async (dataDir) => {
      const { projects, run } = compose(dataDir, {
        bookmarks: { 'bookmark-2': '/work/docs' },
      })
      projects.upsertProject(imported)
      const added = await run<ProjectFolder>('dev.project.folderAdd', {
        projectId,
        rootBookmarkId: 'bookmark-2',
        label: 'Docs',
      })
      expect(added).toMatchObject({ hostId: 'local', path: '/work/docs', label: 'Docs' })
      const project = projects.listProjects().find((entry) => entry.id === projectId)!
      expect(project.repoIds).toHaveLength(2)
      expect(project.version).toBe(2)
      expect(project.repoIds[1]).toBe(added.repoId!)
      // The same root cannot be bound twice; an unknown bookmark refuses before anything binds.
      expect(
        (await refusal(run('dev.project.folderAdd', { projectId, rootBookmarkId: 'bookmark-2' })))
          .code
      ).toBe('identity_mismatch')
      expect(
        (await refusal(run('dev.project.folderAdd', { projectId, rootBookmarkId: 'nope' }))).code
      ).toBe('unauthorized_root')
    })
  )

  test(
    'a folder on this computer leaves its project; the main one and one in use stay',
    withDataDir(async (dataDir) => {
      const released: string[] = []
      let worktreeInUse = true
      const { projects, run } = compose(dataDir, {
        bookmarks: { 'bookmark-2': '/work/docs' },
        releaseLocalRepo: ({ repoId: leaving, remaining }) => {
          if (worktreeInUse)
            throw {
              code: 'invalid_state',
              retryable: false,
              message: 'archive the worktrees in this folder first',
            }
          expect(remaining).toEqual([{ projectId, repoIds: [repoId] }])
          released.push(leaving)
        },
      })
      projects.upsertProject(imported)
      const added = await run<ProjectFolder>('dev.project.folderAdd', {
        projectId,
        rootBookmarkId: 'bookmark-2',
      })
      const list = async () =>
        (await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', { projectId })).items
      const main = (await list()).find((folder) => folder.repoId === repoId)!
      const remove = (folderId: string) =>
        run<ProjectFolder>('dev.project.folderRemove', { projectId, folderId })

      expect(await refusal(remove(main.id))).toMatchObject({
        code: 'invalid_state',
        message: "the project's main folder leaves with the project",
      })
      const session: RuntimeSession = {
        id: '00000000-0000-4000-8000-000000000040',
        scope,
        projectId,
        repoId: added.repoId!,
        worktreeId: '00000000-0000-4000-8000-000000000050',
        displayName: 'Docs',
        lifecycle: 'completed',
        archived: false,
        projection: 'structured',
        generation: 1,
        version: 1,
      }
      projects.upsertSession(session)
      expect(await refusal(remove(added.id))).toMatchObject({
        code: 'invalid_state',
        message: 'archive the sessions in this folder first',
      })
      projects.upsertSession({ ...session, archived: true, version: 2 })
      expect(await refusal(remove(added.id))).toMatchObject({
        code: 'invalid_state',
        message: 'archive the worktrees in this folder first',
      })
      expect(await list()).toHaveLength(2)

      worktreeInUse = false
      expect((await remove(added.id)).id).toBe(added.id)
      expect(released).toEqual([added.repoId!])
      expect((await list()).map((folder) => folder.id)).toEqual([main.id])
      expect(projects.listProjects()[0]!.repoIds).toEqual([repoId])
      // The bookmark was never revoked: the same folder can be added again.
      const again = await run<ProjectFolder>('dev.project.folderAdd', {
        projectId,
        rootBookmarkId: 'bookmark-2',
      })
      expect(again).toMatchObject({ hostId: 'local', path: '/work/docs' })
    })
  )

  test(
    'a project with no binding here gets one from its first folder on this computer',
    withDataDir(async (dataDir) => {
      const { projects, run } = compose(dataDir, { bookmarks: { 'bookmark-3': '/work/new' } })
      await run('dev.project.folderAdd', {
        projectId: otherProjectId,
        rootBookmarkId: 'bookmark-3',
      })
      expect(projects.listProjects().map((project) => project.id)).toEqual([otherProjectId])
    })
  )

  test(
    'refusals: both or neither folder kind, an unknown root, a foreign scope',
    withDataDir(async (dataDir) => {
      const { run } = compose(dataDir)
      expect((await refusal(run('dev.project.folderAdd', { projectId }))).code).toBe(
        'invalid_state'
      )
      expect(
        (await refusal(run('dev.project.folderAdd', { projectId, machineRootId: 'gone' }))).code
      ).toBe('not_found')
      expect(
        (await refusal(run('dev.project.folderAdd', { projectId: 'P', machineRootId: 'x' }))).code
      ).toBe('identity_mismatch')
    })
  )

  test('the harness is told about every folder, by machine name', () => {
    const local: ProjectFolder = {
      id: 'a',
      projectId,
      hostId: 'local',
      path: '/work/adea',
      repoId,
      addedAt: '2026-12-02T12:00:00.000Z',
    }
    const remote: ProjectFolder = {
      id: 'b',
      projectId,
      hostId: 'ssh:omarchy',
      path: '/home/me/adea',
      rootId: 'root-1',
      repoIdentity: 'gitlab.com/adea-ai/ade/adea',
      addedAt: '2026-12-02T12:00:00.000Z',
    }
    expect(projectFoldersContext([local], () => 'x')).toBeUndefined()
    expect(projectFoldersContext([local, remote], () => 'Omarchy')).toBe(
      [
        'This project has these folders. You run in one of them; the others are on the machines named.',
        '- This computer: /work/adea',
        '- Omarchy: /home/me/adea (gitlab.com/adea-ai/ade/adea)',
      ].join('\n')
    )
  })
})
