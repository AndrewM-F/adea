// Project chats are product records, not a second Core session or a new lead-turn authority.
import { createHash, randomUUID } from 'node:crypto'
import type { Scope } from '../../../../../packages/types/src/dev-runtime'
import type { DesktopIdentityAuthority } from '../dev-runtime/channel/identity'
import { createLocalProjectAuthorization } from './projects'
import type { LocalAgentStore, StoredChannel } from './store'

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

export const sameScope = (a: Scope, b: Scope) =>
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
  projectId: string
) {
  access.assertCurrent()
  const owner = store.projectChannelOwner(access.scope.workspaceId, projectId)
  if (owner && !sameScope(owner, access.scope)) return undefined
  const project = store.project(access.scope.workspaceId, projectId)
  return project && !project.deleted && project.summary.lifecycleState === 'active'
    ? project.summary
    : undefined
}

export function projectConversationVisible(
  store: ProjectConversationReadStore,
  channel: StoredChannel,
  access?: ProjectConversationAccess
): boolean {
  if (channel.kind !== 'project') return true
  if (!access) return false
  access.assertCurrent()
  const binding = store.projectChannelBinding(channel.id)
  return Boolean(
    binding &&
    sameScope(binding.scope, access.scope) &&
    activeProject(store, access, binding.projectId)
  )
}

export function createProjectConversations(store: LocalAgentStore) {
  const visible = (channel: StoredChannel, access?: ProjectConversationAccess) =>
    projectConversationVisible(store, channel, access)
  function create(
    access: ProjectConversationAccess,
    input: { projectId: string; title: string; key: string; primary?: boolean },
    stamp: string
  ): StoredChannel | undefined {
    if (!activeProject(store, access, input.projectId)) return undefined
    const key = projectChannelKey(access.scope, input.key)
    const existing = store.channelByKey(key)
    if (existing) {
      const binding = store.projectChannelBinding(existing.id)
      return visible(existing, access) &&
        binding?.projectId === input.projectId &&
        binding.primary === Boolean(input.primary) &&
        (input.primary || existing.title === input.title)
        ? existing
        : undefined
    }
    access.assertCurrent()
    return store.insertProjectChannel(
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
      { scope: access.scope, projectId: input.projectId, primary: Boolean(input.primary) }
    )
  }
  function ensurePrimary(access: ProjectConversationAccess, stamp: string) {
    access.assertCurrent()
    for (const project of store.listProjects(access.scope.workspaceId)) {
      if (project.lifecycleState === 'active')
        create(
          access,
          {
            projectId: project.id,
            title: project.name,
            key: `primary:${project.id}`,
            primary: true,
          },
          stamp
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
