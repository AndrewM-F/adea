// What Adea adds around the workspace's Pi Roam session: a chat has its long-term memory, and one of
// ADEA's own conversations also the workspace's computers, before its agent starts. And the list of
// chats is kept, so that Home backup and synced history know every chat of this computer also while
// Roam is off.
import { readFileSync } from 'node:fs'

import { writeFileDurably } from '../durable-file'
import type { RoamSession } from '../local-agent/roam-routes'
import { isRoamTurnSession } from '../local-agent/roam-turns'
import { roamHistoryOf, type RoamChat, type RoamHistoryAccess } from './roam-history'
import { ROAM_MACHINES_SERVER, type RoamMachines } from './roam-machines'
import { ROAM_MEMORY_SERVER, type RoamMemory } from './roam-memory'
import { attachRoamTools } from './roam-tools'

type Row = Readonly<Record<string, unknown>>
type Kept = Record<string, readonly RoamChat[]>

/** The operations that give a chat's agent work, with the name of the chat in their input. */
const STARTS: Readonly<Record<string, string>> = {
  'conversation.send': 'session',
  'sessions.ask': 'session',
  'turns.run': 'session',
  'reviews.send': 'session',
  'documents.comment': 'session',
  'canvas.send': 'workspace',
  'widgets.send': 'workspace',
}
const LIST_MS = 15_000
/** Beside the workspaces in a file that replaced a damaged one: what is not in it is not known. */
const UNREAD = '*'
/** These tools help an answer, they never hold one up for longer than this. */
const ATTACH_WAIT_MS = 10_000

const record = (value: unknown): Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {}
/** The chats of a list. The sessions behind ADEA's own conversations are not among them: ADEA lists
 * and backs up those conversations itself. */
const rowsOf = (value: unknown): Row[] => {
  const { sessions } = record(value)
  return Array.isArray(sessions)
    ? sessions
        .map(record)
        .filter((row) => typeof row.id === 'string' && !isRoamTurnSession(row.name))
    : []
}
const iso = (at: unknown, or: string) =>
  typeof at === 'number' && at > 0 ? new Date(at).toISOString() : or

const startedChat = (op: string, input: unknown) => {
  const name = Object.hasOwn(STARTS, op) ? STARTS[op] : undefined
  const named = name && record(input)[name]
  // `sessions.ask` names its chat as `{ id }`.
  const chatId = record(named).id ?? named
  return typeof chatId === 'string' && chatId ? chatId : undefined
}

/** The list as Roam has it now, or undefined while Roam does not answer. */
async function listed(roam: RoamSession): Promise<readonly Row[] | undefined> {
  const answer = Promise.withResolvers<readonly Row[] | undefined>()
  const timer = setTimeout(answer.resolve, LIST_MS)
  const stop = roam.watch(
    'sessions.list',
    {},
    { event: (value) => answer.resolve(rowsOf(value)), end: () => answer.resolve(undefined) }
  )
  const rows = await answer.promise
  clearTimeout(timer)
  stop()
  return rows
}

export function createRoamChats(
  options: Readonly<{
    /** Where the list is kept. Titles and times only. */
    file: string
    session: (workspaceId: string) => RoamSession | undefined
    /** The workspace that is open now, the only one Roam serves. */
    current: () => string | undefined
    memory: Pick<RoamMemory, 'address' | 'forget'>
    /** The workspace's computers, for the agents of ADEA's own conversations: only there can the
     * person be asked before one is changed. */
    machines?: Pick<RoamMachines, 'offered' | 'address' | 'forget'>
    now?: () => Date
    attachWaitMs?: number
    /** Receives codes only. */
    log?: (code: string) => void
  }>
) {
  const now = options.now ?? (() => new Date())
  /** Chats whose tools are set, or being set, in this run of the app, and which. */
  const attached = new Map<string, Readonly<{ names: string; done: Promise<void> }>>()

  /** ADEA's own conversations by the Roam session behind each, as far as this run of the app asked. */
  const conversations = new Map<string, string>()

  /** Throws on a file that cannot be read, because a copy must never pass for whole without its
   * chats. A whole list from Roam replaces such a file, or what it held for that workspace. The
   * other workspaces' chats went with a file replaced so, and stay unread until Roam lists them. */
  function kept(workspaceId: string, replacing = false): { all: Kept; mine: readonly RoamChat[] } {
    let all: Kept = { [UNREAD]: [] }
    try {
      const value: unknown = JSON.parse(readFileSync(options.file, 'utf8'))
      if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('not a list of chats')
      all = value as Kept
      const mine: unknown = all[workspaceId]
      if (mine === undefined && !(UNREAD in all)) return { all, mine: [] }
      if (Array.isArray(mine) && mine.every((chat) => typeof record(chat).id === 'string'))
        return { all, mine: mine as RoamChat[] }
      throw new Error('unread')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { all: {}, mine: [] }
      if (replacing) return { all, mine: [] }
      throw new Error('ROAM_CHATS_UNREADABLE', { cause: error })
    }
  }

  function keep(workspaceId: string, all: Kept, rows: readonly RoamChat[]): void {
    const known = all[workspaceId] ?? (UNREAD in all ? undefined : [])
    if (JSON.stringify(known) === JSON.stringify(rows)) return
    writeFileDurably(options.file, `${JSON.stringify({ ...all, [workspaceId]: rows })}\n`)
  }

  function chatOf(row: Row, known: RoamChat | undefined): RoamChat {
    const createdAt = iso(row.madeAt, known?.createdAt ?? iso(row.archivedAt, now().toISOString()))
    return {
      id: row.id as string,
      title: typeof row.name === 'string' ? row.name : (known?.title ?? ''),
      createdAt,
      updatedAt: iso(row.touchedAt, known?.updatedAt ?? iso(row.archivedAt, createdAt)),
    }
  }

  /** `whole`: every chat there is, so one that is missing was deleted. */
  function learn(workspaceId: string, rows: readonly Row[], whole: boolean): readonly RoamChat[] {
    const { all, mine: before } = kept(workspaceId, whole)
    const found = new Map(whole ? [] : before.map((chat) => [chat.id, chat] as const))
    for (const row of rows) {
      const known = before.find(({ id }) => id === row.id)
      found.set(row.id as string, chatOf(row, known))
    }
    const next = [...found.values()]
    // A full disk does not make the list wrong: a copy goes on with it.
    quietly(() => keep(workspaceId, all, next))
    return next
  }

  function quietly(what: () => unknown): void {
    try {
      what()
    } catch {
      options.log?.('ROAM_CHATS_NOT_KEPT')
    }
  }

  async function chats(workspaceId: string): Promise<readonly RoamChat[]> {
    const roam = options.session(workspaceId)
    const live = roam && (await listed(roam))
    if (!roam || !live) return kept(workspaceId).mine
    const signal = AbortSignal.timeout(LIST_MS)
    const archived = await roam.call('sessions.archived', {}, signal)
    return 'ok' in archived
      ? learn(workspaceId, [...rowsOf(archived.ok), ...live], true)
      : learn(workspaceId, live, false)
  }

  /** Settles once the chat has its tools, could not get them, or took too long. */
  async function withTools(roam: RoamSession, workspaceId: string, chatId: string) {
    const { machines, memory } = options
    const wanted = [{ name: ROAM_MEMORY_SERVER, url: memory.address(workspaceId, chatId) }]
    if (conversations.has(chatId) && machines?.offered(workspaceId))
      wanted.push({ name: ROAM_MACHINES_SERVER, url: machines.address(workspaceId, chatId) })
    const names = wanted.map(({ name }) => name).join()
    let attaching = attached.get(chatId)
    if (attaching?.names !== names) {
      const done = attachRoamTools(roam, chatId, wanted).catch(() => {
        // The chat works without them; the next message tries again.
        if (attached.get(chatId) === attaching) attached.delete(chatId)
        options.log?.('ROAM_TOOLS_NOT_ATTACHED')
      })
      attaching = { names, done }
      attached.set(chatId, attaching)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      attaching.done,
      new Promise((resolve) => {
        timer = setTimeout(resolve, options.attachWaitMs ?? ATTACH_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
  }

  /** The workspace's Roam as every window, phone and command of this computer uses it, and ADEA's own
   * turns. Without `memory` a chat gets no tools of ADEA's at all: people outside write to it. */
  function session(
    workspaceId: string,
    { memory }: Readonly<{ memory: boolean }> = { memory: true }
  ): RoamSession | undefined {
    const roam = options.session(workspaceId)
    if (!roam) return undefined
    return {
      ...(roam.paid ? { paid: true } : {}),
      async call(op, input, signal) {
        const chatId = memory && startedChat(op, input)
        if (chatId) {
          await withTools(roam, workspaceId, chatId)
          if (signal.aborted) return { error: { code: 'cancelled' } }
        }
        const answer = await roam.call(op, input, signal)
        if (op === 'turns.create' && 'ok' in answer) {
          const ref = /conv_[a-f0-9]{64}$/.exec(String(record(input).name))?.[0]
          if (ref) conversations.set(String(record(answer.ok).session), ref)
        }
        const removed = op === 'sessions.remove' && 'ok' in answer && record(input).session
        if (typeof removed === 'string') {
          options.memory.forget(removed)
          options.machines?.forget(removed)
          attached.delete(removed)
          quietly(() => {
            const { all, mine: before } = kept(workspaceId)
            keep(
              workspaceId,
              all,
              before.filter(({ id }) => id !== removed)
            )
          })
        }
        return answer
      },
      watch(op, input, handlers) {
        const chatId = memory && startedChat(op, input)
        if (chatId) {
          let stopped = false
          let stop = () => {
            stopped = true
          }
          void withTools(roam, workspaceId, chatId).then(() => {
            if (!stopped) stop = roam.watch(op, input, handlers)
          })
          return () => stop()
        }
        if (op !== 'sessions.list') return roam.watch(op, input, handlers)
        return roam.watch(op, input, {
          event(value) {
            quietly(() => learn(workspaceId, rowsOf(value), false))
            const { sessions } = record(value)
            handlers.event(
              Array.isArray(sessions) ? { ...record(value), sessions: rowsOf(value) } : value
            )
          },
          end: handlers.end,
        })
      },
    }
  }

  /** What the encrypted copies read. It goes straight to Roam: reading starts no agent. */
  const history: RoamHistoryAccess = roamHistoryOf(() => {
    const workspaceId = options.current()
    return workspaceId === undefined ? undefined : options.session(workspaceId)
  }, chats)

  return {
    session,
    history,
    /** The ADEA conversation that a Roam session answers for. */
    conversationOf: (chatId: string) => conversations.get(chatId),
  }
}
