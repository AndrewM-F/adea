// The subagents of a turn in Pi Roam, as the jobs the app shows for any agent. One piece of work of a
// subagent is one job with one record here, under ids made from the turn that started it. So it is
// one Task however often Roam tells it, also after a restart, and only its own record moves.
//
// Roam names a subagent's conversation and says how it runs. It keeps them past the turn: one may
// work on while the next message is answered, or be given more work by it, which is another job.
// A session's jobs are in one file, and the words in it are sealed as the conversation's are.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RelayLeadContent } from '@adea-ai/api-client/relay-lead'

import type {
  RoamEntriesPage,
  RoamEntry,
} from '../../../../../packages/types/src/roam/conversation'
import type {
  RoamAgentRow,
  RoamSessionAgent,
} from '../../../../../packages/types/src/roam/sessions'
import { writeFileDurably } from '../durable-file'
import type { RoamModel } from './roam-closed-session'
import type { RoamSession } from './roam-routes'
import { createRoamTurnLog, stableId, type RoamTurnLog } from './roam-turn-events'

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>
type Over = 'completed' | 'failed' | 'cancelled'
type Job = {
  delegationId: string
  /** The turn that started it, and the message its words are sealed under. */
  intentId: string
  messageId: string
  conversation: string
  title: Seal
  state: 'dispatched' | 'running' | 'awaiting_input' | Over
  stopRequested?: true
  acceptedAt: string
  updatedAt: string
  revision: number
  /** The entries of its conversation that are this job's: after `after`, up to `last` once it ended. */
  after: number
  last?: number
  /** When its conversation last changed, as Roam said when it ended. */
  seen?: number
  failure?: string
  conclusion?: Seal
  /** The replies of the person that it took. */
  replies?: readonly string[]
}

/** The turn that speaks for a session now. */
export type RoamJobsOwner = Readonly<{
  intentId: string
  messageId: string
  session: string
  roam: RoamSession
  content: RelayLeadContent
  /** Whether work that is not known yet is this turn's. */
  claims: boolean
  /** The model of subagents that were given none, when it is not the agent's own. */
  model?: RoamModel
  /** Tells the turn's reader how one of its jobs stands. */
  told?: (job: Readonly<{ delegationId: string; name: string; state: Job['state'] }>) => void
}>

export type RoamJobsPort = Readonly<{
  dir: string
  now: () => Date
  call: (roam: RoamSession, op: string, input: unknown) => Promise<unknown>
  /** The first value of a watch that `take` accepts, or null when none came in `ms`. */
  look: <T>(
    roam: RoamSession,
    op: string,
    input: unknown,
    take: (value: Record<string, unknown>) => T | undefined,
    ms?: number
  ) => Promise<T | null>
  /** The app's code for why a run failed. */
  failure: (reason: string | undefined) => string
  log?: ((line: string) => void) | undefined
}>

/** Roam's subagents have no roles: what one is for is in its name, which is the model's words. */
const ROLE = 'subagent'
const TITLE_MAX = 120
/** A conclusion is delivered as one short message; the whole answer is in the job's own transcript. */
const CONCLUSION_BYTES = 2_900
const PAGE = 100
const TRANSCRIPTS = 16
const REPLIES_KEPT = 20

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const over = (state: Job['state']): state is Over =>
  state === 'completed' || state === 'failed' || state === 'cancelled'
const gone = (error: unknown) =>
  ['not_found', 'session_gone'].includes(String((error as { roam?: unknown }).roam))

function shortened(text: string, bytes: number): string {
  const whole = text.trim().toWellFormed()
  if (Buffer.byteLength(whole) <= bytes) return whole
  const cut = new TextDecoder().decode(Buffer.from(whole).subarray(0, bytes))
  return `${cut.replace(/\uFFFD+$/, '')}…`
}

/** How a subagent stands. One that rests and never did anything has not begun. */
const stateOf = ({ run, lastActivityAt }: RoamAgentRow): Job['state'] => {
  if (run === 'busy') return 'running'
  if (run === 'failed') return 'failed'
  if (run === 'stopped') return 'cancelled'
  return lastActivityAt === 0 ? 'dispatched' : 'completed'
}

/** The words of the answer that ended a run. */
function conclusionIn(entries: readonly RoamEntry[]): string {
  const last = entries.findLast(({ type }) => type === 'answer')
  if (last?.type !== 'answer' || (last.stop !== 'stop' && last.stop !== 'length')) return ''
  return last.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')
}

/** One text for one choice of model, however its parts are ordered. */
const named = (model: object | null | undefined) =>
  model && JSON.stringify(Object.entries(model).toSorted(([a], [b]) => (a < b ? -1 : 1)))

const idsOf = ({ delegationId }: Job) => ({
  delegationId,
  childExecutionId: stableId('exe', delegationId),
  childAttemptId: stableId('att', delegationId),
})
const transcriptOf = ({ delegationId }: Job) => stableId('ses', delegationId)

export function createRoamJobs(port: RoamJobsPort) {
  const { dir, now, call, look } = port
  const suffix = '.jobs'
  const fileOf = (session: string) => join(dir, `${hash(session)}${suffix}`)
  type Kept = { session: string; jobs: Job[] }

  function load(session: string): Kept {
    try {
      return JSON.parse(readFileSync(fileOf(session), 'utf8')) as Kept
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { session, jobs: [] }
      // Made anew, old work would be told as new.
      throw error
    }
  }
  const save = (kept: Kept) => writeFileDurably(fileOf(kept.session), JSON.stringify(kept))

  /** One change of a session's jobs at a time. */
  const queues = new Map<string, Promise<unknown>>()
  function alone<T>(session: string, work: () => Promise<T>): Promise<T> {
    const next = (queues.get(session) ?? Promise.resolve()).then(work, work)
    const rest = next.catch(() => {})
    queues.set(session, rest)
    void rest.then(() => {
      if (queues.get(session) === rest) queues.delete(session)
    })
    return next
  }

  /** Names by job, as Roam said them or as they were opened. */
  const names = new Map<string, string>()
  async function nameOf(job: Job, content: RelayLeadContent): Promise<string> {
    const known = names.get(job.delegationId)
    if (known !== undefined) return known
    const name = await content.openField(job.messageId, `job:${job.delegationId}`, job.title)
    names.set(job.delegationId, name)
    return name
  }

  /** The entries of a conversation after one of them, oldest first. */
  async function entriesAfter(
    roam: RoamSession,
    at: Readonly<{ session: string; conversation: string }>,
    after: number
  ): Promise<RoamEntry[]> {
    const all: RoamEntry[] = []
    for (let before: number | undefined; ;) {
      const page = (await call(roam, 'conversation.entries', {
        ...at,
        limit: PAGE,
        ...(before === undefined ? {} : { before }),
      })) as RoamEntriesPage
      all.unshift(...page.entries)
      before = page.before
      if (before === undefined || !page.entries.length || page.entries[0]!.id <= after)
        return all.filter(({ id }) => id > after)
    }
  }

  function move(job: Job, changes: Partial<Job>): boolean {
    if (Object.entries(changes).every(([key, value]) => job[key as keyof Job] === value))
      return false
    // A clock that was set back must not date a change before the job.
    const at = Math.max(now().getTime(), Date.parse(job.updatedAt))
    Object.assign(job, changes, {
      updatedAt: new Date(at).toISOString(),
      revision: job.revision + 1,
    })
    return true
  }

  async function finish(
    owner: RoamJobsOwner,
    job: Job,
    state: Over,
    row: RoamAgentRow | undefined
  ): Promise<void> {
    const { roam, session, content } = owner
    const at = { session, conversation: job.conversation }
    const entries = row ? await entriesAfter(roam, at, job.after) : []
    const words = state === 'completed' ? shortened(conclusionIn(entries), CONCLUSION_BYTES) : ''
    move(job, {
      state,
      last: entries.at(-1)?.id ?? job.after,
      ...(row ? { seen: row.lastActivityAt } : {}),
      ...(state === 'failed' ? { failure: port.failure(row ? row.reason : 'interrupted') } : {}),
      ...(words
        ? {
            conclusion: await content.sealField(
              job.messageId,
              `conclusion:${job.delegationId}`,
              words
            ),
          }
        : {}),
    })
  }

  async function begin(owner: RoamJobsOwner, kept: Kept, row: RoamAgentRow, before?: Job) {
    const { conversation, name } = row
    const round = kept.jobs.filter((job) => job.conversation === conversation).length
    const { intentId, messageId, session } = owner
    const delegationId = stableId('dlg', JSON.stringify([intentId, session, conversation, round]))
    const line = name
      .toWellFormed()
      .replaceAll(/[\s\p{Cc}]+/gu, ' ')
      .trim()
    const title = line.slice(0, TITLE_MAX).toWellFormed().trim() || 'Subagent'
    const at = now().toISOString()
    const job: Job = {
      delegationId,
      intentId,
      messageId,
      conversation,
      title: await owner.content.sealField(messageId, `job:${delegationId}`, title),
      state: 'dispatched',
      acceptedAt: at,
      updatedAt: at,
      revision: 1,
      after: before?.last ?? 0,
    }
    names.set(delegationId, title)
    kept.jobs.push(job)
    return job
  }

  const agentOf = ({ roam, session }: RoamJobsOwner) =>
    look(roam, 'sessions.agent', { session }, (value) =>
      Array.isArray(value.subagents) ? (value as unknown as RoamSessionAgent) : undefined
    )

  /** The main agent is asked to give its subagents their model (./roam-turns), so they have it from
   * their first request. One it forgot is on its agent's, and changes at its next request. */
  async function onItsModel(owner: RoamJobsOwner, row: RoamAgentRow): Promise<void> {
    const { model, roam, session } = owner
    if (!model || over(stateOf(row))) return
    const { conversation } = row
    try {
      // One that was given a model by name keeps it: the person may have asked for that.
      if (row.model && named(row.model) !== named((await agentOf(owner))?.model)) return
      await call(roam, 'sessions.setModel', { session, conversation, model })
    } catch {
      port.log?.('local agent: a subagent stays on the model of its agent')
    }
  }

  /** Whether an ended job's subagent worked again since. */
  async function again(owner: RoamJobsOwner, job: Job, row: RoamAgentRow): Promise<boolean> {
    if (row.run === 'busy') return true
    if (row.lastActivityAt <= (job.seen ?? 0)) return false
    const { roam, session } = owner
    const at = { session, conversation: job.conversation }
    const since = await entriesAfter(roam, at, job.last ?? 0)
    return since.some(({ type }) => type === 'answer')
  }

  /**
   * Brings the session's jobs up to what Roam says: `rows` are the subagents it told of, or it is
   * asked. `asking` are the conversations that wait for the person. With `ended`, the turn is over,
   * and what never began will not.
   */
  function follow(
    owner: RoamJobsOwner,
    rows?: readonly RoamAgentRow[],
    asking: ReadonlySet<string> = new Set(),
    ended = false
  ): Promise<void> {
    return alone(owner.session, async () => {
      const kept = load(owner.session)
      const newest = new Map(kept.jobs.map((job) => [job.conversation, job]))
      const going = [...newest.values()].filter(({ state }) => !over(state))
      let all = rows
      let whole = false
      if (
        !rows ||
        going.some((job) => !rows.some((row) => row.conversation === job.conversation))
      ) {
        // One that answered may be put away at once, and is then among the archived.
        const agent = await agentOf(owner).catch((error: unknown) => {
          if (gone(error)) return { subagents: [], archivedSubagents: [] }
          throw error
        })
        if (!agent) return
        all = [...agent.subagents, ...agent.archivedSubagents]
        whole = true
      }
      const before = JSON.stringify(kept)
      try {
        for (const row of all ?? []) {
          let job = newest.get(row.conversation)
          if (!job || over(job.state)) {
            if (!owner.claims || (job && !(await again(owner, job, row)))) continue
            job = await begin(owner, kept, row, job)
            await onItsModel(owner, row)
          }
          const state = stateOf(row)
          if (over(state)) await finish(owner, job, state, row)
          else if (ended && state === 'dispatched') await finish(owner, job, 'failed', row)
          else
            move(job, {
              state: state === 'running' && asking.has(row.conversation) ? 'awaiting_input' : state,
            })
        }
        if (whole)
          for (const job of going)
            if (!over(job.state) && !all?.some((row) => row.conversation === job.conversation))
              await finish(owner, job, 'failed', undefined)
      } finally {
        if (JSON.stringify(kept) !== before) save(kept)
      }
      for (const job of kept.jobs)
        if (job.intentId === owner.intentId && owner.told)
          owner.told({
            delegationId: job.delegationId,
            name: await nameOf(job, owner.content),
            state: job.state,
          })
    })
  }

  const jobsOf = (session: string, intentId: string) =>
    load(session)
      .jobs.filter((job) => job.intentId === intentId)
      .toSorted(
        (left, right) =>
          Date.parse(left.acceptedAt) - Date.parse(right.acceptedAt) ||
          (left.delegationId < right.delegationId ? -1 : 1)
      )

  const outcomeOf = (job: Job) => ({
    ...(job.state === 'completed' ? { resultRef: stableId('art', job.delegationId) } : {}),
    ...(job.state === 'failed' ? { failureCode: job.failure ?? port.failure(undefined) } : {}),
  })

  /** A job as the app reads any agent's. */
  async function shown(job: Job, content: RelayLeadContent) {
    const { state, acceptedAt, updatedAt, revision } = job
    return {
      ...idsOf(job),
      runtimeSessionId: transcriptOf(job),
      role: ROLE,
      title: await nameOf(job, content),
      state,
      awaitingInput: state === 'awaiting_input',
      stopRequested: job.stopRequested === true,
      acceptedAt,
      updatedAt,
      revision,
      ...(over(state)
        ? { outcome: { state, ...outcomeOf(job), publication: { status: 'published' as const } } }
        : {}),
    }
  }

  /** How an ended job is delivered to the conversation. */
  const published = (job: Job) =>
    over(job.state)
      ? {
          schemaVersion: 'pi-child-publication/v1' as const,
          ...idsOf(job),
          role: ROLE,
          state: job.state,
          ...outcomeOf(job),
          ...(job.conclusion ? { sealedConclusion: job.conclusion } : {}),
          occurredAt: job.updatedAt,
        }
      : undefined

  function change(session: string, delegationId: string, to: (job: Job) => Partial<Job>) {
    return alone(session, async () => {
      const kept = load(session)
      const job = kept.jobs.find((one) => one.delegationId === delegationId)
      if (job && move(job, to(job))) save(kept)
      return job
    })
  }

  /** A job by its transcript, which names no session. */
  function byTranscript(id: string): { session: string; job: Job } | undefined {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(suffix)) continue
      try {
        const { session, jobs } = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Kept
        const job = jobs.find((one) => transcriptOf(one) === id)
        if (job) return { session, job }
      } catch {
        // One damaged file leaves the others readable.
      }
    }
    return undefined
  }

  const transcripts = new Map<string, { log: RoamTurnLog; last: number; at: number }>()
  /**
   * What a job did so far, from the entries of its conversation alone. They never change, so its
   * events have the same numbers whenever they are read, and nothing of them is kept.
   */
  async function transcript(roam: RoamSession, session: string, job: Job): Promise<RoamTurnLog> {
    const id = transcriptOf(job)
    const known = transcripts.get(id)
    const mine = known ?? {
      last: job.after,
      at: Date.parse(job.acceptedAt),
      log: undefined as never,
    }
    if (!known) {
      mine.log = createRoamTurnLog({
        dispatchId: id,
        runtimeSessionId: id,
        people: true,
        told: () => {},
        outcome: async () => undefined,
        now: () => new Date(mine.at),
      })
      transcripts.set(id, mine)
      if (transcripts.size > TRANSCRIPTS) transcripts.delete(transcripts.keys().next().value!)
    }
    if (!mine.log.all().at(-1)?.kind.startsWith('run.')) {
      const at = { session, conversation: job.conversation }
      const entries = await entriesAfter(roam, at, mine.last)
      // Two readers may have asked for the same ones.
      for (const entry of entries)
        if (entry.id > mine.last && entry.id <= (job.last ?? Infinity)) {
          mine.last = entry.id
          mine.at = entry.at ?? mine.at
          mine.log.take({ type: 'progress', entries: [entry] })
        }
      if (over(job.state)) {
        mine.at = Math.max(mine.at, Date.parse(job.updatedAt))
        mine.log.end(job.state)
      }
    }
    return mine.log
  }

  return {
    follow,
    jobsOf,
    shown,
    published,
    byTranscript,
    transcript,
    /** Notes that the person asked to stop it; it ends when Roam says so. */
    stopping: (session: string, delegationId: string) =>
      change(session, delegationId, ({ state }) => (over(state) ? {} : { stopRequested: true })),
    replied: (session: string, delegationId: string, requestId: string) =>
      change(session, delegationId, ({ replies = [] }) => ({
        replies: [...replies, requestId].slice(-REPLIES_KEPT),
      })),
    ended: (job: Job) => over(job.state),
    /** Waits until a job's conversation says more than `last`, at most `ms`. */
    async more(roam: RoamSession, session: string, job: Job, ms: number): Promise<void> {
      const last = transcripts.get(transcriptOf(job))?.last ?? job.after
      const at = { session, conversation: job.conversation }
      await look(
        roam,
        'conversation.watch',
        at,
        ({ entries }) =>
          Array.isArray(entries) && (entries as RoamEntry[]).some(({ id }) => id > last)
            ? true
            : undefined,
        ms
      )
    },
  }
}

export type RoamJob = Job
