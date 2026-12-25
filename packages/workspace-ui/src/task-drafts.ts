/*
 * Task edits, and new tasks, being typed or whose write has not succeeded: kept until their task (or New task)
 * opens again, on this device too, so that a reload, a crash or a quit does not lose them.
 */
import { onAccountStorageCleared } from './account-storage'
import { keepText, keptText } from './roam/kept-drafts'
import type { TaskDraft } from './task-detail'

const TEXTS = ['title', 'objective', 'kind', 'priority'] as const
const IDS = ['agentId', 'projectId'] as const

const fieldsOf = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const fields = value as Record<string, unknown>
  const dependencies = fields['dependencyIds'] ?? []
  return (
    TEXTS.every((name) => ['undefined', 'string'].includes(typeof fields[name])) &&
    IDS.every((name) => fields[name] == null || typeof fields[name] === 'string') &&
    Array.isArray(dependencies) &&
    dependencies.every((id) => typeof id === 'string')
  )
}

const name = (key: string) => `task:${key}`

function stored(key: string): TaskDraft | undefined {
  try {
    const draft = JSON.parse(keptText(name(key)) ?? 'null') as TaskDraft | null
    if (!draft || !fieldsOf(draft.changes) || !fieldsOf(draft.from)) return undefined
    return [...TEXTS, 'dependencyIds' as const].every((field) => draft.from[field] !== undefined)
      ? draft
      : undefined
  } catch {
    return undefined
  }
}

export type TaskDrafts = ReturnType<typeof createTaskDrafts>

function createTaskDrafts() {
  let signedOut = false
  const held = new Map<string, TaskDraft>()
  /** What is on its way now, by key: not an edit to carry on with unless the app stops first. */
  const sending = new Map<string, string>()
  const keep = (key: string, text: string) => {
    if (!signedOut) keepText(name(key), text)
  }
  return {
    /** The draft to carry on with. */
    get: (key: string): TaskDraft | undefined =>
      held.get(key) ?? (sending.has(key) || signedOut ? undefined : stored(key)),
    /** What the open panel holds now, which is nothing while it changes nothing. */
    hold(key: string, draft: TaskDraft | undefined) {
      if (sending.has(key)) return
      if (draft) held.set(key, draft)
      else held.delete(key)
      keep(key, draft ? JSON.stringify(draft) : '')
    },
    /** Keeps a draft while its write is on its way; call the result with whether it arrived. */
    send(key: string, draft: TaskDraft): (arrived: boolean) => void {
      const text = JSON.stringify(draft)
      held.delete(key)
      sending.set(key, text)
      keep(key, text)
      return (arrived) => {
        if (!arrived) held.set(key, draft)
        // A later save of the same task keeps its own.
        if (sending.get(key) !== text) return
        sending.delete(key)
        if (arrived) keep(key, '')
      }
    },
    signOut() {
      signedOut = true
    },
  }
}

let current = createTaskDrafts()
onAccountStorageCleared(() => {
  current.signOut()
  current = createTaskDrafts()
})

/** This account's drafts. A board of an account that signed out keeps the ones it had. */
export const taskDrafts = (): TaskDrafts => current
