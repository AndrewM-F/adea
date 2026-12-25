import type { UserPrincipalRef, WorkspaceSearchPage, WorkspaceSearchResult } from '@adea-ai/types'
import { isSealedText } from '@adea-ai/types'
import { and, asc, eq, ilike, not, or } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  requireTaskAccessScope,
  visibleProjectCondition,
  visibleTaskCondition,
  visibleTaskRowCondition,
} from './project-access'
import { accessibleChannelCondition } from './read-state'
import { searchPageWindow } from './search-paging'
import { agents, artifacts, channels, projects, tasks } from './schema'
import { readableTextMatches } from './sealed-text'
import { inReadSnapshot } from './transactions'

type Database = AgentHqDatabase | AgentHqTransaction

function pattern(query: string) {
  return `%${query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
}

function snippet(value: string, query: string) {
  const normalized = value.toLocaleLowerCase()
  const index = normalized.indexOf(query.toLocaleLowerCase())
  if (index < 0) return value.slice(0, 160)
  const start = Math.max(0, index - 60)
  const end = Math.min(value.length, index + query.length + 100)
  return `${start ? '…' : ''}${value.slice(start, end)}${end < value.length ? '…' : ''}`
}

function compare(left: WorkspaceSearchResult, right: WorkspaceSearchResult) {
  return (
    left.label.localeCompare(right.label) ||
    left.kind.localeCompare(right.kind) ||
    left.id.localeCompare(right.id)
  )
}

/**
 * Searches the workspace's projects, conversations, agents, tasks and artifacts by name. Message
 * bodies are never matched here: they are searched on the reader's own device, over the history
 * it has opened, so the server needs no readable body to answer a search. A sealed name or
 * objective is searched there too.
 */
export function searchWorkspaceForUser(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  query: string,
  options: Readonly<{ limit?: number; offset?: number }> = {}
): Promise<WorkspaceSearchPage> {
  return inReadSnapshot(database, (snapshot) =>
    searchWorkspaceForUserInSnapshot(snapshot, workspaceId, principal, query, options)
  )
}

async function searchWorkspaceForUserInSnapshot(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  query: string,
  options: Readonly<{ limit?: number; offset?: number }>
): Promise<WorkspaceSearchPage> {
  const normalized = query.trim()
  if (normalized.length < 2 || normalized.length > 120) throw new Error('Search query invalid')
  const offset = Math.max(options.offset ?? 0, 0)
  // One call derives the clamped limit, the candidate scan, and the next
  // cursor together, so they cannot drift apart again.
  const window = searchPageWindow({ limit: options.limit, offset, resultCount: 0 })
  const limit = window.limit
  const candidateLimit = window.candidateLimit
  // Channels are matched under the same predicate read state uses, in the search statement
  // itself rather than by listing every accessible id first and sending them back. Channels and
  // tasks share one read of the scope and of the group admissions.
  const scope = await requireTaskAccessScope(database, workspaceId, principal, 'Search unavailable')
  const accessibleChannel = accessibleChannelCondition(
    workspaceId,
    principal,
    scope,
    scope.inForceGroupIds
  )
  const like = pattern(normalized)

  const [projectRows, channelRows, agentRows, taskRows, artifactRows] = await Promise.all([
    database
      .select({ id: projects.id, label: projects.name })
      .from(projects)
      .where(
        and(
          eq(projects.workspaceId, workspaceId),
          eq(projects.lifecycleState, 'active'),
          visibleProjectCondition(projects.id, scope),
          or(ilike(projects.name, like), ilike(projects.iconKey, like))
        )
      )
      .orderBy(asc(projects.name), asc(projects.id))
      .limit(candidateLimit),
    database
      .select({ id: channels.id, label: channels.title, projectId: channels.projectId })
      .from(channels)
      .where(and(accessibleChannel, readableTextMatches(channels.title, like)))
      .orderBy(asc(channels.title), asc(channels.id))
      .limit(candidateLimit),
    database
      .select({ id: agents.id, label: agents.name, roleSummary: agents.roleSummary })
      .from(agents)
      .where(
        and(
          eq(agents.workspaceId, workspaceId),
          eq(agents.lifecycleState, 'active'),
          visibleProjectCondition(agents.projectId, scope),
          or(ilike(agents.name, like), ilike(agents.roleSummary, like))
        )
      )
      .orderBy(asc(agents.name), asc(agents.id))
      .limit(candidateLimit),
    database
      .select({
        channelId: tasks.channelId,
        id: tasks.id,
        label: tasks.title,
        objective: tasks.objective,
        projectId: tasks.projectId,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          visibleTaskRowCondition(scope),
          not(eq(tasks.lifecycleState, 'archived')),
          or(readableTextMatches(tasks.title, like), readableTextMatches(tasks.objective, like))
        )
      )
      .orderBy(asc(tasks.title), asc(tasks.id))
      .limit(candidateLimit),
    database
      .select({
        id: artifacts.id,
        label: artifacts.filename,
        mediaType: artifacts.mediaType,
        taskId: artifacts.taskId,
      })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.workspaceId, workspaceId),
          eq(artifacts.deletionState, 'active'),
          visibleTaskCondition(database, artifacts.taskId, scope),
          or(readableTextMatches(artifacts.filename, like), ilike(artifacts.mediaType, like))
        )
      )
      .orderBy(asc(artifacts.filename), asc(artifacts.id))
      .limit(candidateLimit),
  ])
  const results: WorkspaceSearchResult[] = [
    ...projectRows.map((row) => ({
      id: row.id,
      kind: 'project' as const,
      label: row.label,
      secondary: 'Project',
      workspaceId,
    })),
    ...channelRows.map((row) => ({
      id: row.id,
      kind: 'channel' as const,
      label: row.label,
      ...(row.projectId ? { projectId: row.projectId } : {}),
      secondary: row.projectId ? 'Project conversation' : 'Conversation',
      workspaceId,
    })),
    ...agentRows.map((row) => ({
      id: row.id,
      kind: 'agent' as const,
      label: row.label,
      secondary: row.roleSummary ?? 'Agent',
      workspaceId,
    })),
    ...taskRows.map((row) => ({
      ...(row.channelId ? { channelId: row.channelId } : {}),
      id: row.id,
      kind: 'task' as const,
      label: row.label,
      ...(row.projectId ? { projectId: row.projectId } : {}),
      secondary:
        row.objective && !isSealedText(row.objective)
          ? snippet(row.objective, normalized)
          : 'Private objective',
      taskId: row.id,
      workspaceId,
    })),
    ...artifactRows.map((row) => ({
      id: row.id,
      kind: 'artifact' as const,
      label: row.label,
      secondary: row.mediaType,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      workspaceId,
    })),
  ].toSorted(compare)
  const page = results.slice(offset, offset + limit)
  const hasMore =
    searchPageWindow({ limit, offset, resultCount: results.length }).nextOffset !== undefined
  return Object.freeze({
    ...(hasMore ? { nextOffset: offset + limit } : {}),
    results: Object.freeze(page),
  })
}
