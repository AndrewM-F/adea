// Exact channel row and project-write access checks used across mutations.
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq } from 'drizzle-orm'
import { requireProjectAccessScope, requireProjectWrite } from '../project-access'
import { channels } from '../schema'
import type { ChannelRow, Database } from './shared'

export async function requireChannel(
  database: Database,
  workspaceId: string,
  channelId: string,
  options: Readonly<{ forUpdate?: boolean; includeArchived?: boolean }> = {}
) {
  const condition = and(
    eq(channels.id, channelId),
    eq(channels.workspaceId, workspaceId),
    ...(options.includeArchived ? [] : [eq(channels.lifecycleState, 'active')])
  )
  const [channel] = options.forUpdate
    ? await database.select().from(channels).where(condition).limit(1).for('update')
    : await database.select().from(channels).where(condition).limit(1)
  if (!channel) throw new Error('Channel unavailable')
  return channel
}

export async function requireChannelProjectWrite(
  database: Database,
  workspaceId: string,
  channel: ChannelRow,
  principal: UserPrincipalRef
) {
  const scope = await requireProjectAccessScope(
    database,
    workspaceId,
    principal,
    'Channel unavailable'
  )
  requireProjectWrite(scope, channel.projectId, 'Channel unavailable')
}
