import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AccountDirectoryPageInput } from '@adea-ai/types/account-directory'

// Every TanStack Query key this package writes. They live apart from the
// query options and hooks in index.ts so the event stream (events.ts), which
// index.ts re-exports, can name them without importing index.ts back.

export const workspaceQueryKeys = {
  all: ['workspaces'] as const,
  archived: ['workspaces', 'archived'] as const,
  bootstrap: ['workspaces', 'bootstrap'] as const,
  detail: (workspaceId: string) => ['workspaces', 'detail', workspaceId] as const,
  list: ['workspaces', 'list'] as const,
}

export const agentQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'agents'] as const,
  detail: (workspaceId: string, agentId: string) =>
    ['workspaces', workspaceId, 'agents', 'detail', agentId] as const,
  list: (workspaceId: string) => ['workspaces', workspaceId, 'agents', 'list'] as const,
}

export const taskQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'tasks'] as const,
  detail: (workspaceId: string, taskId: string) =>
    ['workspaces', workspaceId, 'tasks', 'detail', taskId] as const,
  list: (workspaceId: string) => ['workspaces', workspaceId, 'tasks', 'list'] as const,
}

export const artifactQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'artifacts'] as const,
  detail: (workspaceId: string, artifactId: string) =>
    ['workspaces', workspaceId, 'artifacts', 'detail', artifactId] as const,
  list: (workspaceId: string) => ['workspaces', workspaceId, 'artifacts', 'list'] as const,
}

/**
 * User-scoped account queries. They sit outside the per-workspace
 * `['workspaces', workspaceId]` prefix, so a workspace switch (which releases
 * that prefix) keeps them, and they describe every workspace at once. The
 * directory and inbox carry their page input in the key: cached pages are
 * scoped to the signed-in account's authorization context — the server answers
 * from the caller's own memberships alone, and no workspace id participates.
 */
export const accountQueryKeys = {
  all: ['account'] as const,
  summary: ['account', 'summary'] as const,
  directoryAll: ['account', 'directory'] as const,
  directory: (input: AccountDirectoryPageInput = {}) => ['account', 'directory', input] as const,
  inboxAll: ['account', 'inbox'] as const,
  inbox: (input: AccountDirectoryPageInput = {}) => ['account', 'inbox', input] as const,
}

export const readStateQueryKeys = {
  detail: (workspaceId: string) => ['workspaces', workspaceId, 'read-state'] as const,
}

export const workspaceSearchQueryKeys = {
  search: (workspaceId: string, query: string) =>
    ['workspaces', workspaceId, 'search', { query }] as const,
}

export const channelQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'channels'] as const,
  detail: (workspaceId: string, channelId: string) =>
    ['workspaces', workspaceId, 'channels', 'detail', channelId] as const,
  list: (workspaceId: string) => ['workspaces', workspaceId, 'channels', 'list'] as const,
  /** Message activity: a local cue that message events refresh, never a server read. */
  activity: (workspaceId: string) => ['workspaces', workspaceId, 'channels', 'activity'] as const,
}

export const projectQueryKeys = {
  archived: (workspaceId: string) => ['workspaces', workspaceId, 'projects', 'archived'] as const,
  all: (workspaceId: string) => ['workspaces', workspaceId, 'projects'] as const,
  detail: (workspaceId: string, projectId: string) =>
    ['workspaces', workspaceId, 'projects', 'detail', projectId] as const,
  list: (workspaceId: string) => ['workspaces', workspaceId, 'projects', 'list'] as const,
}

/** One message page: forward after a sequence, or backward from the tail or before a sequence. */
export type MessagePageOptions = NonNullable<Parameters<AgentHqApiClient['listMessages']>[2]>
export const messageQueryKeys = {
  all: (workspaceId: string, channelId: string) =>
    ['workspaces', workspaceId, 'channels', channelId, 'messages'] as const,
  detail: (workspaceId: string, messageId: string) =>
    ['workspaces', workspaceId, 'messages', 'detail', messageId] as const,
  list: (workspaceId: string, channelId: string) =>
    ['workspaces', workspaceId, 'channels', channelId, 'messages', 'list'] as const,
  page: (workspaceId: string, channelId: string, options: MessagePageOptions) =>
    ['workspaces', workspaceId, 'channels', channelId, 'messages', 'list', options] as const,
}

/**
 * The channel of a cached message query (`messageQueryKeys.all`, `.list` or `.page`), or undefined
 * for any other key. The one place outside messageQueryKeys that knows where a message key keeps
 * its channel.
 */
export function messageKeyChannel(queryKey: readonly unknown[]): string | undefined {
  const [root, , subtree, channelId, group] = queryKey
  return root === 'workspaces' &&
    subtree === 'channels' &&
    group === 'messages' &&
    typeof channelId === 'string'
    ? channelId
    : undefined
}
