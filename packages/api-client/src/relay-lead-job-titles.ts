import type { SealedTextField } from '@adea-ai/types'

import { leadJobTaskIdFor } from './client/sealed-names.js'
import type { ApiLeadTurnChildrenResponse } from './lead-turns.js'
import { isRecord } from './record.js'

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

/** How a session opens the titles a machine sealed, and seals them for Adea's Tasks. */
export type JobTitles = Readonly<{
  /** How to seal a name in this workspace, or undefined while names are written readable. */
  sealer: () => Promise<
    ((recordId: string, field: SealedTextField, text: string) => Promise<string>) | undefined
  >
  open: (messageId: string, field: string, seal: Seal) => Promise<string>
}>

/** The field a machine seals the titles of a turn's jobs under: JSON, by delegation id. */
const FIELD = 'job-titles'

const isSeal = (value: unknown): value is Seal =>
  isRecord(value) &&
  typeof value.ckv === 'number' &&
  typeof value.nonce === 'string' &&
  typeof value.ciphertext === 'string'

/** The titles of a turn's jobs between its machine and the person, past Adea. */
export function jobTitles(workspaceId: string, options: JobTitles | undefined) {
  return {
    /** Whether the machine is asked to seal them. */
    sealing: async () => (await options?.sealer()) !== undefined,

    /** The titles of one answer by delegation. A title that does not open is left out. */
    async read(
      messageId: string,
      data: Record<string, unknown>
    ): Promise<ReadonlyMap<string, string>> {
      if (!options || !isSeal(data.jobTitles)) return new Map()
      try {
        const titles: unknown = JSON.parse(await options.open(messageId, FIELD, data.jobTitles))
        return new Map(
          Object.entries(isRecord(titles) ? titles : {}).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )
      } catch {
        // The job is named by its role until a later read opens it.
        return new Map()
      }
    },

    /** What Adea stores of them: each sealed for the Task that records the job. */
    async forAdea(titles: ReadonlyMap<string, string>): Promise<{ titles?: unknown }> {
      const seal = titles.size > 0 ? await options?.sealer() : undefined
      if (!seal) return {}
      const sealed = await Promise.all(
        [...titles].map(async ([delegationId, text]) => {
          const id = await leadJobTaskIdFor(workspaceId, delegationId)
          const [title, objective] = await Promise.all([
            seal(id, 'task-title', text),
            seal(id, 'task-objective', text),
          ])
          return [delegationId, { title, objective }] as const
        })
      )
      return { titles: Object.fromEntries(sealed) }
    },

    /** Adea's answer with the titles it was not told. */
    shown(
      answer: ApiLeadTurnChildrenResponse,
      titles: ReadonlyMap<string, string>
    ): ApiLeadTurnChildrenResponse {
      const page = answer.childObservations
      if (titles.size === 0 || page?.availability !== 'available') return answer
      const children = page.children.map((child) => {
        const title = titles.get(child.delegationId)
        return title === undefined ? child : { ...child, title }
      })
      return { ...answer, childObservations: { ...page, children } }
    },
  }
}
