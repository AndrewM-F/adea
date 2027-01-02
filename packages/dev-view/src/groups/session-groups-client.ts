// Session group reads and edits (adea#397). Loaded on first use. An edit names the version it read;
// the host refuses one made on a group that changed meanwhile (`stale_version`), and the sidebar
// reads the groups again so the person sees the other edit before trying theirs once more.
import type {
  Scope,
  SessionGroup,
  SessionGroupMember,
  SessionGroupProject,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_sessionGroup_delete,
  devOperationMetadataFor_dev_sessionGroup_list,
  devOperationMetadataFor_dev_sessionGroup_put,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { run, type DevNavActionResult, type Execute } from '../sidebar/runtime-actions'

/** The workspace's groups as the host lists them (pinned first, then by order), or undefined. */
export async function listSessionGroups(
  runtime: Execute,
  scope: Scope
): Promise<readonly SessionGroup[] | undefined> {
  const result = await run<{ items?: unknown }>(
    runtime,
    devOperationMetadataFor_dev_sessionGroup_list,
    { scope, body: {} }
  )
  if (!result.ok || !Array.isArray(result.value?.items)) return undefined
  // The host decodes what it stores; a row without the fields the list draws is left out.
  return (result.value.items as SessionGroup[]).filter(
    (group) =>
      typeof group?.id === 'string' &&
      typeof group.name === 'string' &&
      typeof group.version === 'number' &&
      Array.isArray(group.members)
  )
}

export type SessionGroupFields = Readonly<{
  name: string
  objective?: string
  taskId?: string
  pinned: boolean
  order: number
  members: readonly SessionGroupMember[]
  projects?: readonly SessionGroupProject[]
}>

/** Creates a group (no `group`) or saves new fields over the version of `group` the caller read. */
export function saveSessionGroup(
  runtime: Execute,
  scope: Scope,
  fields: SessionGroupFields,
  group?: Pick<SessionGroup, 'id' | 'version'>
): Promise<DevNavActionResult<SessionGroup>> {
  return run(runtime, devOperationMetadataFor_dev_sessionGroup_put, {
    scope,
    body: {
      ...(group ? { groupId: group.id, expectedVersion: group.version } : {}),
      name: fields.name,
      ...(fields.objective ? { objective: fields.objective } : {}),
      ...(fields.taskId ? { taskId: fields.taskId } : {}),
      pinned: fields.pinned,
      order: fields.order,
      members: fields.members.map((member) => ({ ...member })),
      // Sent only when there are some: a host from before projects could join a group refuses it.
      ...(fields.projects?.length
        ? { projects: fields.projects.map((project) => ({ ...project })) }
        : {}),
    },
  })
}

/** Deletes a group; its projects and sessions are untouched. */
export function deleteSessionGroup(
  runtime: Execute,
  scope: Scope,
  group: Pick<SessionGroup, 'id' | 'version'>
): Promise<DevNavActionResult<SessionGroup>> {
  return run(runtime, devOperationMetadataFor_dev_sessionGroup_delete, {
    scope,
    body: { groupId: group.id, expectedVersion: group.version },
  })
}

/** The fields of a saved group, to change one and save the rest as they are. */
export function fieldsOf(group: SessionGroup): SessionGroupFields {
  return {
    name: group.name,
    ...(group.objective ? { objective: group.objective } : {}),
    ...(group.taskId ? { taskId: group.taskId } : {}),
    pinned: group.pinned,
    order: group.order,
    members: group.members,
    ...(group.projects ? { projects: group.projects } : {}),
  }
}
