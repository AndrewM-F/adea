// One project per machine and folder (adea#326): the instance store, its migration from the
// multi-folder projects of adea#316, rollback, offline machines and ambiguous bindings.
import { describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import { registerProjectFoldersRuntime } from '../shell/src/dev-runtime/projects/folders-register'
import {
  createProjectFolderStore,
  ProjectFolderStoreError,
  projectFoldersPath,
} from '../shell/src/dev-runtime/projects/project-folders'
import {
  createProjectInstanceStore,
  projectInstancesPath,
} from '../shell/src/dev-runtime/projects/project-instances'
import type {
  DevCommand,
  DevRuntimePage,
  Project,
  ProjectFolder,
  Scope,
} from '@adea-ai/types/dev-runtime'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const projectId = '00000000-0000-4000-8000-000000000020'
const repoId = '00000000-0000-4000-8000-000000000030'
const docsRepoId = '00000000-0000-4000-8000-000000000031'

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
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-project-instances-'))
    try {
      await run(dataDir)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

// A project from before adea#326: two checkouts on this computer and a folder on an SSH machine.
const multiFolder: Project = {
  id: projectId,
  scope,
  repoIds: [repoId, docsRepoId],
  repos: [
    { repoId, rootBookmarkId: 'bookmark-1', canonicalRoot: '/work/adea' },
    { repoId: docsRepoId, rootBookmarkId: 'bookmark-2', canonicalRoot: '/work/docs' },
  ],
  lifecycle: 'ready',
  version: 1,
}

/** The folders file as an adea#316 build left it. */
function writeLegacyFolders(dataDir: string) {
  const path = projectFoldersPath(dataDir, scope)
  mkdirSync(dirname(path), { recursive: true })
  const folders: ProjectFolder[] = [
    { id: 'f-main', projectId, hostId: 'local', path: '/work/adea', addedAt: 'a', repoId },
    {
      id: 'f-docs',
      projectId,
      hostId: 'local',
      path: '/work/docs',
      addedAt: 'a',
      repoId: docsRepoId,
    },
    {
      id: 'f-devbox',
      projectId,
      hostId: 'ssh:devbox',
      path: '/srv/adea',
      addedAt: 'a',
      rootId: 'root-1',
    },
  ]
  const text = JSON.stringify({ schemaVersion: 1, folders }, null, 2)
  writeFileSync(path, text)
  return { path, text }
}

function compose(dataDir: string) {
  const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
  const authority = {
    registerCommandProvider(operation: string, handler: (issued: DevCommand) => unknown) {
      providers.set(operation, async (issued) => handler(issued))
    },
  }
  const projects = registerProjectSessionRuntime({ authority, dataDir, scope })
  let machineReads = 0
  registerProjectFoldersRuntime({
    authority,
    scope,
    store: createProjectFolderStore({ path: projectFoldersPath(dataDir, scope) }),
    instances: createProjectInstanceStore({ path: projectInstancesPath(dataDir, scope) }),
    projects,
    machineRoots: {
      // The approved roots are stored on this computer; reading them never reaches the machine.
      roots: () => [{ id: 'root-1', machine: 'devbox', path: '/srv/adea' }] as never,
      gitRemotes: async () => {
        machineReads += 1
        // The machine is offline.
        throw new Error('unreachable')
      },
    },
    localRemotes: async () => [],
  })
  const run = async <T>(operation: string, body: unknown): Promise<T> =>
    (await providers.get(operation)!(command(operation, body))) as T
  return { projects, run, machineReads: () => machineReads }
}

const instanceIds = (items: readonly ProjectFolder[]) =>
  Object.fromEntries(items.map((folder) => [folder.id, folder.instanceId]))

describe('project instance migration', () => {
  test(
    'splits a multi-folder project into one instance per folder, offline machine included',
    withDataDir(async (dataDir) => {
      const legacy = writeLegacyFolders(dataDir)
      const { projects, run, machineReads } = compose(dataDir)
      projects.upsertProject(multiFolder)
      const page = await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', {})
      expect(instanceIds(page.items)).toEqual({
        'f-main': projectId,
        'f-docs': 'f-docs',
        'f-devbox': 'f-devbox',
      })
      // The machine was never asked: an offline host migrates from what is stored here.
      expect(machineReads()).toBe(0)
      // The folders file an older build reads is exactly as it was: rolling back loses nothing.
      expect(readFileSync(legacy.path, 'utf8')).toBe(legacy.text)
      const stored = JSON.parse(readFileSync(projectInstancesPath(dataDir, scope), 'utf8'))
      expect(stored.schemaVersion).toBe(1)
      expect(stored.instances).toHaveLength(3)
    })
  )

  test(
    'is idempotent, and rolling back and forward again gives the same ids',
    withDataDir(async (dataDir) => {
      writeLegacyFolders(dataDir)
      const { projects, run } = compose(dataDir)
      projects.upsertProject(multiFolder)
      const first = await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', {})
      const path = projectInstancesPath(dataDir, scope)
      const written = readFileSync(path, 'utf8')
      await run('dev.project.folderList', {})
      expect(readFileSync(path, 'utf8')).toBe(written)
      // A rollback to a build without instances leaves this file unread; one that removed it
      // (or a reinstall) plans the same ids again.
      rmSync(path)
      const again = await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', {})
      expect(instanceIds(again.items)).toEqual(instanceIds(first.items))
    })
  )

  test(
    'the saved folders and their projects are flushed before they replace the saved ones',
    withDataDir(async (dataDir) => {
      writeLegacyFolders(dataDir)
      const folders = createProjectFolderStore({ path: projectFoldersPath(dataDir, scope) })
      const instances = createProjectInstanceStore({ path: projectInstancesPath(dataDir, scope) })
      const steps: string[] = []
      const { fsyncSync, renameSync } = fs
      const flush = spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        steps.push('flush')
        fsyncSync(fd)
      })
      const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        steps.push('rename')
        renameSync(from, to)
      })
      try {
        instances.sync(folders.list())
        expect(steps.slice(0, 2)).toEqual(['flush', 'rename'])
        steps.length = 0
        folders.remove(folders.list().at(-1)!.id)
        expect(steps.slice(0, 2)).toEqual(['flush', 'rename'])
      } finally {
        flush.mockRestore()
        rename.mockRestore()
      }
    })
  )

  test(
    'a failed write leaves the previous record and the next sync completes it',
    withDataDir(async (dataDir) => {
      writeLegacyFolders(dataDir)
      const path = projectInstancesPath(dataDir, scope)
      const folders = createProjectFolderStore({ path: projectFoldersPath(dataDir, scope) }).list()
      const failing = createProjectInstanceStore({
        path,
        write: () => {
          throw new Error('disk full')
        },
      })
      expect(() => failing.sync(folders)).toThrow('disk full')
      expect(existsSync(path)).toBe(false)
      const store = createProjectInstanceStore({ path })
      expect(store.sync(folders).map((instance) => instance.instanceId)).toEqual([
        projectId,
        'f-docs',
        'f-devbox',
      ])
    })
  )

  test(
    'ambiguous bindings are kept as conflicts and get no instance',
    withDataDir((dataDir) => {
      const path = projectInstancesPath(dataDir, scope)
      const store = createProjectInstanceStore({ path })
      const base = { projectId, addedAt: 'a' }
      const instances = store.sync([
        { ...base, id: 'f-1', hostId: 'ssh:devbox', path: '/srv/adea', rootId: 'r1' },
        { ...base, id: 'f-2', hostId: 'ssh:devbox', path: '/srv/adea', rootId: 'r2' },
      ])
      expect(instances.map((instance) => instance.folderId)).toEqual(['f-1'])
      expect(store.read().conflicts).toEqual([
        { projectId, folderId: 'f-2', reason: 'duplicate_location' },
      ])
    })
  )

  test(
    'a file of a later version is refused and never rewritten',
    withDataDir((dataDir) => {
      const path = projectInstancesPath(dataDir, scope)
      mkdirSync(dirname(path), { recursive: true })
      const newer = JSON.stringify({ schemaVersion: 2, instances: [], conflicts: [] })
      writeFileSync(path, newer)
      const store = createProjectInstanceStore({ path })
      expect(() => store.sync([])).toThrow(ProjectFolderStoreError)
      expect(readFileSync(path, 'utf8')).toBe(newer)
      // An entry whose id breaks the rule (a non-main instance named after its project) is refused.
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          instances: [
            {
              instanceId: projectId,
              projectId,
              folderId: 'f',
              hostId: 'local',
              path: '/x',
              main: false,
            },
          ],
          conflicts: [],
        })
      )
      expect(() => store.read()).toThrow(ProjectFolderStoreError)
    })
  )

  test(
    'a folder added on a machine is a new instance; removing it drops only that one',
    withDataDir(async (dataDir) => {
      const { projects, run } = compose(dataDir)
      projects.upsertProject({ ...multiFolder, repoIds: [repoId], repos: [multiFolder.repos![0]!] })
      const added = await run<ProjectFolder>('dev.project.folderAdd', {
        projectId,
        machineRootId: 'root-1',
      })
      expect(added.instanceId).toBe(added.id)
      const listed = await run<DevRuntimePage<ProjectFolder>>('dev.project.folderList', {})
      expect(listed.items.find((folder) => folder.hostId === 'local')?.instanceId).toBe(projectId)
      await run('dev.project.folderRemove', { projectId, folderId: added.id })
      const stored = createProjectInstanceStore({
        path: projectInstancesPath(dataDir, scope),
      }).read()
      expect(stored.instances.map((instance) => instance.instanceId)).toEqual([projectId])
    })
  )
})
