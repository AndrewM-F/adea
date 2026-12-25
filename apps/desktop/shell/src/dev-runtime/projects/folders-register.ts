// dev.project.folderList, folderAdd and folderRemove (adea#316): a project's folders on this
// computer and on SSH machines.
//
// A folder on this computer is one of the project's repository bindings: adding one binds an
// authorized root bookmark (never a path from the body) as the project's next repository. A folder
// on a machine is one of that machine's approved roots: adding one only records that the project
// has it, and every later read or terminal there still goes through the root. Removing a folder on
// a machine forgets the association; the root stays approved and shows under its machine again.
// Removing a folder on this computer drops its repository binding (never the project's first, nor
// one a session or worktree still uses); its root bookmark stays authorized.
import type {
  DevCommand,
  DevOperation,
  DevRuntimePage,
  Project,
  ProjectFolder,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  devOperationDecoders,
  PROJECT_FOLDERS_MAX,
  repositoryIdentityOf,
  sshFolderHostId,
} from '../../../../../../packages/types/src/dev-runtime'
import type { MachineRoots } from '../../herdr-core/machine-roots'
import type { ChannelAuthority } from '../channel/authority'
import { ProjectFolderStoreError, type ProjectFolderStore } from './project-folders'
import type { ProjectInstanceStore } from './project-instances'
import { devError } from '../dev-error'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type Remote = Readonly<{ name: string; url: string }>

export type ProjectFoldersRuntime = Readonly<{
  /** One project's folders, reconciled with the register, without reading any remote. */
  folders(projectId: string): readonly ProjectFolder[]
}>

export function registerProjectFoldersRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  store: ProjectFolderStore
  /**
   * Which project instance each folder is (adea#326). Absent, folders carry no instance id and
   * readers derive it with the same rule.
   */
  instances?: ProjectInstanceStore
  projects: Readonly<{
    listProjects(): readonly Project[]
    addLocalRepo(add: { projectId: string; rootBookmarkId: string; canonicalRoot: string }): Project
    removeLocalRepo(remove: {
      projectId: string
      repoId: string
      beforeRemove?: (
        remaining: ReadonlyArray<Readonly<{ projectId: string; repoIds: readonly string[] }>>
      ) => void
    }): Project
  }>
  /**
   * Before a folder on this computer leaves its project: throws `invalid_state` while a worktree of
   * that repository is still in use, then releases the repository's records (its files and root
   * bookmark stay). Absent, the folder leaves the binding only.
   */
  releaseLocalRepo?: (release: {
    projectId: string
    repoId: string
    remaining: ReadonlyArray<Readonly<{ projectId: string; repoIds: readonly string[] }>>
  }) => void
  /** The roots authority's fail-closed bookmark check; absent, no folder on this computer is added. */
  resolveRoot?: (rootBookmarkId: string) => { canonicalRoot: string }
  /** The approved roots on SSH machines; absent, no folder on a machine is added or pruned. */
  machineRoots?: Pick<MachineRoots, 'roots' | 'gitRemotes'> &
    Partial<Pick<MachineRoots, 'incomplete'>>
  /** The remotes of a checkout on this computer. */
  localRemotes?: (path: string) => Promise<readonly Remote[]>
  now?: () => number
}): ProjectFoldersRuntime {
  const now = input.now ?? Date.now
  const requireScope = (command: DevCommand) => {
    if (!sameScope(command.scope, input.scope))
      throw devError('unauthorized', 'project folders are not authorized for this scope')
  }
  const requireProjectId = (projectId: unknown): string => {
    if (typeof projectId !== 'string' || !UUID_PATTERN.test(projectId))
      throw devError('identity_mismatch', 'project id must be a lowercase UUID')
    return projectId
  }
  const guarded = <T>(run: () => T): T => {
    try {
      return run()
    } catch (error) {
      if (error instanceof ProjectFolderStoreError) throw devError('corrupt_state', error.message)
      throw error
    }
  }

  /** The store in line with the register and the approved roots, then read. */
  const reconciled = (projectId?: string): readonly ProjectFolder[] =>
    guarded(() => {
      const bound = input.projects.listProjects().map((project) => ({
        projectId: project.id,
        repos: (project.repos ?? []).map((repo) => ({
          repoId: repo.repoId,
          canonicalRoot: repo.canonicalRoot,
        })),
      }))
      // While some approved roots cannot be read, a missing one says nothing about its folder.
      const liveRootIds =
        input.machineRoots && !input.machineRoots.incomplete?.()
          ? new Set(input.machineRoots.roots().map((root) => root.id))
          : undefined
      input.store.reconcile(bound, liveRootIds)
      const all = input.store.list()
      const instanceStore = input.instances
      if (!instanceStore)
        return projectId === undefined
          ? all
          : all.filter((folder) => folder.projectId === projectId)
      // Every folder is its own project instance; the split runs from the stored folders alone.
      const mainRepoIds = new Map(
        bound.flatMap((project) =>
          project.repos[0] ? [[project.projectId, project.repos[0].repoId] as const] : []
        )
      )
      const instanceOf = new Map(
        instanceStore
          .sync(all, mainRepoIds)
          .map((instance) => [instance.folderId, instance.instanceId])
      )
      return all
        .filter((folder) => projectId === undefined || folder.projectId === projectId)
        .map((folder) => {
          const instanceId = instanceOf.get(folder.id)
          return instanceId ? { ...folder, instanceId } : folder
        })
    })

  // A folder's remotes are read once per run of the app: a checkout with no remote is not asked
  // again on every sidebar poll.
  const identityTried = new Set<string>()
  async function identityOf(folder: ProjectFolder): Promise<string | undefined> {
    identityTried.add(folder.id)
    try {
      if (folder.hostId === 'local')
        return input.localRemotes
          ? repositoryIdentityOf(await input.localRemotes(folder.path))
          : undefined
      if (folder.rootId && input.machineRoots)
        return repositoryIdentityOf(await input.machineRoots.gitRemotes(folder.rootId))
    } catch {
      // Not a git repository, or a machine that cannot be reached now: no identity yet.
    }
    return undefined
  }

  /** A folder the folders store answered, with the instance id its listing carried. */
  const withInstance = (stored: ProjectFolder, listed: ProjectFolder): ProjectFolder =>
    listed.instanceId ? { ...stored, instanceId: listed.instanceId } : stored

  const page = (items: readonly ProjectFolder[]): DevRuntimePage<ProjectFolder> => ({
    items: [...items],
    observedAt: new Date(now()).toISOString(),
  })

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.project.folderList': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.project.folderList'].request(command.body)
      const projectId = body.projectId === undefined ? undefined : requireProjectId(body.projectId)
      const items = [...reconciled(projectId)]
      // Folders on this computer learn their repository identity on their first listing; a
      // machine's folders learn theirs when they are added, so a list never waits on SSH.
      for (const [index, folder] of items.entries()) {
        if (folder.hostId !== 'local' || folder.repoIdentity || identityTried.has(folder.id))
          continue
        const repoIdentity = await identityOf(folder)
        if (repoIdentity)
          items[index] = withInstance(
            guarded(() => input.store.update(folder.id, { repoIdentity })) ?? folder,
            folder
          )
      }
      return page(items)
    },

    'dev.project.folderAdd': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.project.folderAdd'].request(command.body)
      const projectId = requireProjectId(body.projectId)
      const label = typeof body.label === 'string' ? body.label.trim() : undefined
      const bookmarkId = typeof body.rootBookmarkId === 'string' ? body.rootBookmarkId : undefined
      const rootId = typeof body.machineRootId === 'string' ? body.machineRootId : undefined
      if ((bookmarkId === undefined) === (rootId === undefined))
        throw devError('invalid_state', 'name a folder on this computer or one on a machine')
      const existing = reconciled()
      if (existing.filter((folder) => folder.projectId === projectId).length >= PROJECT_FOLDERS_MAX)
        throw devError('limit_exceeded', `a project has at most ${PROJECT_FOLDERS_MAX} folders`)

      if (bookmarkId !== undefined) {
        if (!input.resolveRoot)
          throw devError('capability_unavailable', 'folders on this computer cannot be added here')
        // Fail closed: an unknown, revoked or drifted bookmark refuses before anything is bound.
        const root = input.resolveRoot(bookmarkId)
        const project = input.projects.addLocalRepo({
          projectId,
          rootBookmarkId: bookmarkId,
          canonicalRoot: root.canonicalRoot,
        })
        const repo = (project.repos ?? []).find((entry) => entry.rootBookmarkId === bookmarkId)
        const folder = reconciled(projectId).find(
          (entry) => entry.hostId === 'local' && entry.repoId === repo?.repoId
        )
        if (!folder) throw devError('corrupt_state', 'the new folder was not recorded')
        const repoIdentity = await identityOf(folder)
        return withInstance(
          guarded(() =>
            input.store.update(folder.id, {
              ...(label ? { label } : {}),
              ...(repoIdentity ? { repoIdentity } : {}),
            })
          ) ?? folder,
          folder
        )
      }

      const roots = input.machineRoots
      if (!roots)
        throw devError('capability_unavailable', 'folders on other machines cannot be added here')
      const root = roots.roots().find((candidate) => candidate.id === rootId)
      if (!root) throw devError('not_found', 'that folder is not approved on any machine')
      if (root.needsApproval)
        throw devError('permission_denied', 'that folder must be allowed again in Your machines')
      const attached = existing.find((folder) => folder.rootId === root.id)
      if (attached) {
        if (attached.projectId === projectId) return attached
        throw devError('identity_mismatch', 'that folder is already in another project')
      }
      const draft: ProjectFolder = {
        id: '',
        projectId,
        hostId: sshFolderHostId(root.machine),
        path: root.path,
        rootId: root.id,
        addedAt: '',
      }
      const repoIdentity = await identityOf(draft)
      const added = guarded(() =>
        input.store.add({
          projectId,
          hostId: draft.hostId,
          path: root.path,
          rootId: root.id,
          ...(label ? { label } : {}),
          ...(repoIdentity ? { repoIdentity } : {}),
        })
      )
      // The folder is a project instance of its own on that machine (adea#326).
      return reconciled(projectId).find((entry) => entry.id === added.id) ?? added
    },

    'dev.project.folderRemove': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.project.folderRemove'].request(command.body)
      const projectId = requireProjectId(body.projectId)
      const folder = reconciled(projectId).find((entry) => entry.id === body.folderId)
      if (!folder) throw devError('not_found', 'the project has no such folder')
      if (folder.hostId === 'local') {
        const repoId = folder.repoId
        if (!repoId) throw devError('corrupt_state', 'the folder names no repository')
        const release = input.releaseLocalRepo
        // The binding goes; the next reconcile drops the folder's entry with it. The root
        // bookmark stays authorized: the folder is still on disk and can be added again.
        input.projects.removeLocalRepo({
          projectId,
          repoId,
          ...(release
            ? { beforeRemove: (remaining) => release({ projectId, repoId, remaining }) }
            : {}),
        })
        reconciled(projectId)
        return folder
      }
      const removed = guarded(() => input.store.remove(folder.id)) ?? folder
      reconciled(projectId)
      return withInstance(removed, folder)
    },
  }

  for (const [operation, handler] of Object.entries(handlers))
    input.authority.registerCommandProvider(operation as DevOperation, handler)

  return { folders: (projectId) => reconciled(projectId) }
}

/**
 * What a harness started in the project is told about its folders: one line per folder, named by
 * the machine it is on, when the project has more than one. Undefined for a project with one
 * folder or none, since the harness already runs in that one.
 */
export function projectFoldersContext(
  folders: readonly ProjectFolder[],
  machineName: (folder: ProjectFolder) => string
): string | undefined {
  if (folders.length < 2) return undefined
  const lines = folders.map((folder) => {
    const where = folder.hostId === 'local' ? 'This computer' : machineName(folder)
    return `- ${where}: ${folder.path}${folder.repoIdentity ? ` (${folder.repoIdentity})` : ''}`
  })
  return [
    'This project has these folders. You run in one of them; the others are on the machines named.',
    ...lines,
  ].join('\n')
}
