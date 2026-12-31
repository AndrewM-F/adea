// Project chats are product records, not a second Core session or a new lead-turn authority.
import { createHash, randomUUID } from 'node:crypto'
import type { Scope } from '../../../../../packages/types/src/dev-runtime'
import type { DesktopIdentityAuthority } from '../dev-runtime/channel/identity'
import { createLocalProjectAuthorization } from './projects'
import type { LocalAgentStore, ProjectChannelDirectory, StoredChannel } from './store'

export type ProjectConversationAccess = Readonly<{ scope: Scope; assertCurrent(): void }>
export type ProjectConversationAuthorization = (
  workspaceId: string
) => Promise<ProjectConversationAccess>

export function createProjectConversationAuthorization(
  identity: DesktopIdentityAuthority,
  isPaused: (workspaceId: string) => boolean
): ProjectConversationAuthorization {
  const authorize = createLocalProjectAuthorization(identity, isPaused)
  return async (workspaceId) => {
    const assertCurrent = await authorize(workspaceId)
    const scope = identity.currentScope()
    const fence = () => {
      assertCurrent()
      identity.assertLocalNodeEligible()
    }
    fence()
    return { scope, assertCurrent: fence }
  }
}

const sameScope = (a: Scope, b: Scope) =>
  a.accountId === b.accountId &&
  a.workspaceId === b.workspaceId &&
  a.runtimeNodeId === b.runtimeNodeId

export function projectChannelKey(scope: Scope, key: string): string {
  return `project:${createHash('sha256')
    .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId, key]))
    .digest('hex')}`
}

type ProjectConversationReadStore = Pick<
  LocalAgentStore,
  'project' | 'projectChannelBinding' | 'projectChannelOwner'
>

function activeProject(
  store: ProjectConversationReadStore,
  access: ProjectConversationAccess,
  projectId: string,
  directory?: ProjectChannelDirectory
) {
  access.assertCurrent()
  const owner = directory
    ? directory.owners.get(projectId)
    : store.projectChannelOwner(access.scope.workspaceId, projectId)
  if (owner && !sameScope(owner, access.scope)) return undefined
  const project = directory
    ? directory.projects.get(projectId)
    : store.project(access.scope.workspaceId, projectId)
  return project && !project.deleted && project.summary.lifecycleState === 'active'
    ? project.summary
    : undefined
}

function projectConversationVisible(
  store: ProjectConversationReadStore,
  channel: StoredChannel,
  access?: ProjectConversationAccess,
  directory?: ProjectChannelDirectory
): boolean {
  if (channel.kind !== 'project') return true
  if (!access) return false
  access.assertCurrent()
  const binding = directory
    ? directory.bindings.get(channel.id)
    : store.projectChannelBinding(channel.id)
  return Boolean(
    binding &&
    sameScope(binding.scope, access.scope) &&
    activeProject(store, access, binding.projectId, directory)
  )
}

type ProjectDirectorySnapshot = Readonly<{
  directory: ProjectChannelDirectory
  channelsByKey: Map<string, StoredChannel>
}>

export function createProjectConversations(store: LocalAgentStore) {
  const visible = (
    channel: StoredChannel,
    access?: ProjectConversationAccess,
    directory?: ProjectChannelDirectory
  ) => projectConversationVisible(store, channel, access, directory)
  function createWith(
    access: ProjectConversationAccess,
    input: { projectId: string; title: string; key: string; primary?: boolean },
    stamp: string,
    snapshot?: ProjectDirectorySnapshot
  ): StoredChannel | undefined {
    const directory = snapshot?.directory
    if (!activeProject(store, access, input.projectId, directory)) return undefined
    const key = projectChannelKey(access.scope, input.key)
    const existing = snapshot ? snapshot.channelsByKey.get(key) : store.channelByKey(key)
    if (existing) {
      const binding = directory
        ? directory.bindings.get(existing.id)
        : store.projectChannelBinding(existing.id)
      return visible(existing, access, directory) &&
        binding?.projectId === input.projectId &&
        binding.primary === Boolean(input.primary) &&
        (input.primary || existing.title === input.title)
        ? existing
        : undefined
    }
    access.assertCurrent()
    const binding = {
      scope: access.scope,
      projectId: input.projectId,
      primary: Boolean(input.primary),
    }
    const created = store.insertProjectChannel(
      {
        id: randomUUID(),
        kind: 'project',
        title: input.title,
        agentId: null,
        version: 1,
        lifecycleState: 'active',
        visibility: 'workspace',
        sortOrder: store.listChannels().length,
        createdAt: stamp,
        updatedAt: stamp,
        idempotencyKey: key,
      },
      binding
    )
    if (snapshot) {
      snapshot.directory.bindings.set(created.id, binding)
      if (!snapshot.directory.owners.has(input.projectId))
        snapshot.directory.owners.set(input.projectId, binding.scope)
      if (created.idempotencyKey) snapshot.channelsByKey.set(created.idempotencyKey, created)
    }
    return created
  }
  function create(
    access: ProjectConversationAccess,
    input: { projectId: string; title: string; key: string; primary?: boolean },
    stamp: string
  ): StoredChannel | undefined {
    return createWith(access, input, stamp)
  }
  function ensurePrimary(
    access: ProjectConversationAccess,
    stamp: string,
    directory?: ProjectChannelDirectory
  ) {
    access.assertCurrent()
    const snapshot = directory
      ? {
          directory,
          channelsByKey: new Map(
            store
              .channelsByKeyPrefix('project:')
              .flatMap((channel) =>
                channel.idempotencyKey ? [[channel.idempotencyKey, channel] as const] : []
              )
          ),
        }
      : undefined
    for (const project of directory
      ? directory.listed
      : store.listProjects(access.scope.workspaceId)) {
      if (project.lifecycleState === 'active')
        createWith(
          access,
          {
            projectId: project.id,
            title: project.name,
            key: `primary:${project.id}`,
            primary: true,
          },
          stamp,
          snapshot
        )
    }
  }
  return {
    visible,
    create,
    ensurePrimary,
    activeProject: (access: ProjectConversationAccess, projectId: string) =>
      activeProject(store, access, projectId),
  }
}
