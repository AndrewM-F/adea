import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { pendingLeadApprovals, pendingLeadQuestions } from './lead-approval-decision'

/** One page of a turn's or a job's events, as the machine that runs it answers. */
type EventSource = Readonly<{
  events(
    afterSeq: number,
    waitMs: number
  ): Promise<Readonly<{ events: readonly RuntimeEvent[]; nextSeq: number; complete: boolean }>>
}>

type Read = { after: number; asks: RuntimeEvent[] }

const MAX_EVENT_PAGES = 10
/** A row shows one line of it; the rest is in the task. */
const ASK_MAX = 200

const isAsk = ({ kind }: RuntimeEvent) =>
  kind.startsWith('question.') || kind.startsWith('approval.')

/** What the oldest request still open asks, on one line. */
export function openAsk(events: readonly RuntimeEvent[]): string | undefined {
  const prompt = pendingLeadQuestions(events)[0]?.prompt ?? pendingLeadApprovals(events)[0]?.prompt
  const line = prompt?.replaceAll(/\s+/g, ' ').trim()
  if (!line) return undefined
  const letters = [...line]
  return letters.length > ASK_MAX ? `${letters.slice(0, ASK_MAX - 1).join('')}…` : line
}

/** One turn or job that waits on the person, and where its events are read. */
export type WaitingAsk = Readonly<{
  /** What the answer is listed under: a conversation, or a job. */
  id: string
  /** The run whose events these are: another run under the same id is read from its start. */
  run: string
  source: EventSource | undefined
}>

/**
 * What the turns and jobs that wait on the person ask, for their rows. The question is part of the
 * conversation, so Adea's server never has it: each read goes to the machine that runs the turn,
 * and the answer is kept in this view's memory alone. A later read takes only what is new, and a
 * machine that is out of reach leaves the row with "Waiting on you".
 */
export function createTaskAsks() {
  let reads = new Map<string, Read>()

  const readAsk = async (run: string, source: EventSource): Promise<string | undefined> => {
    const read = reads.get(run) ?? { after: 0, asks: [] }
    let { after } = read
    const asks = [...read.asks]
    for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
      const next = await source.events(after, 0)
      asks.push(...next.events.filter(isAsk))
      if (next.events.length) after = next.nextSeq
      if (next.complete || !next.events.length) break
    }
    reads.set(run, { after, asks })
    return openAsk(asks)
  }

  return async (waiting: readonly WaitingAsk[]): Promise<ReadonlyMap<string, string>> => {
    const kept = new Set(waiting.map(({ run }) => run))
    reads = new Map([...reads].filter(([run]) => kept.has(run)))
    const asks = new Map<string, string>()
    await Promise.all(
      waiting.map(async ({ id, run, source }) => {
        try {
          const ask = source && (await readAsk(run, source))
          if (ask) asks.set(id, ask)
        } catch {
          // Its machine is out of reach: the row says only that it waits.
        }
      })
    )
    return asks
  }
}

/** The asks as they were when nothing in them changed, so the rows are not drawn again. */
export function sameAsks(
  current: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  return next.size === current.size && [...next].every(([id, ask]) => current.get(id) === ask)
    ? current
    : next
}
