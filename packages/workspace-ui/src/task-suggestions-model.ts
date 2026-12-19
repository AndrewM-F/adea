import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  decodeOctySuggestion,
  octyProactiveKindOf,
  type OctySuggestion,
  type OpenedMessage,
  type TaskSummary,
} from '@adea-ai/types'

import { createClientRequestId } from './request-id'

/**
 * Suggested tasks (adea#446): a task Octy proposes is a message in its own conversation from the
 * `octy.suggestion` sender, keyed by its source item. It waits there for the person: Accept makes
 * it a normal Task for Octy (queued, so Octy starts it like any card queued for it) and Dismiss
 * removes it. Either way the message is deleted, and since its key stays taken, the same source
 * item is never suggested again. Nothing runs before Accept.
 */

export type PendingSuggestion = Readonly<{
  messageId: string
  version: number
  createdAt: string
  suggestion: OctySuggestion
}>

/** The suggestions still waiting for the person, newest first. */
export function pendingSuggestions(messages: readonly OpenedMessage[]): PendingSuggestion[] {
  return messages
    .flatMap((message) => {
      if (message.deleted || message.sender.kind !== 'system') return []
      if (octyProactiveKindOf(message.sender.systemId) !== 'suggestion') return []
      const suggestion = decodeOctySuggestion(message.bodyText)
      return suggestion
        ? [
            {
              messageId: message.id,
              version: message.version,
              createdAt: message.createdAt,
              suggestion,
            },
          ]
        : []
    })
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
}

/** What the accepted Task asks Octy to do: the why, then the first step it proposed. */
export function suggestionObjective(suggestion: OctySuggestion): string {
  return [suggestion.why, ...(suggestion.firstStep ? [`First step: ${suggestion.firstStep}`] : [])]
    .filter((line) => line.trim())
    .join('\n\n')
}

type SuggestionClient = Pick<AgentHqApiClient, 'createTask' | 'queueTask' | 'deleteMessage'>

const taskCommand = (key: string, expectedVersion?: number) => ({
  idempotencyKey: key,
  requestId: createClientRequestId(),
  ...(expectedVersion === undefined ? {} : { expectedVersion }),
})

/**
 * The person's Accept: a Task for the agent, queued so it starts like any card queued for it, then
 * the suggestion is taken down. Each write is keyed by the suggestion, so a retry after a lost
 * answer lands on the same Task.
 */
export async function acceptSuggestion(
  client: SuggestionClient,
  workspaceId: string,
  agentId: string,
  pending: PendingSuggestion
): Promise<TaskSummary> {
  // A Task always has an objective: the title stands in when Octy gave no reason.
  const objective = suggestionObjective(pending.suggestion) || pending.suggestion.title
  const created = (
    await client.createTask(
      workspaceId,
      { title: pending.suggestion.title, objective, agentId },
      taskCommand(`suggestion:${pending.messageId}`)
    )
  ).task
  const queued =
    created.lifecycleState === 'created'
      ? (
          await client.queueTask(
            workspaceId,
            created.id,
            taskCommand(`suggestion-queue:${pending.messageId}`, created.version)
          )
        ).task
      : created
  await client.deleteMessage(workspaceId, pending.messageId, pending.version).catch(() => undefined)
  return queued
}

/** The person's Dismiss: the suggestion is taken down, and its source is not suggested again. */
export async function dismissSuggestion(
  client: SuggestionClient,
  workspaceId: string,
  pending: PendingSuggestion
): Promise<void> {
  await client.deleteMessage(workspaceId, pending.messageId, pending.version)
}
