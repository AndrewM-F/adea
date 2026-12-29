import type { Scope } from '../../../../../packages/types/src/dev-runtime'

/** The sessions one carry moved, and the ids that changed. */
export type CarriedSessions = Readonly<{
  from: Scope
  to: Scope
  /** Only ids that could not stay: the destination has the folder, or another account the project. */
  ids: Readonly<Record<string, string>>
  sessions: readonly string[]
}>
