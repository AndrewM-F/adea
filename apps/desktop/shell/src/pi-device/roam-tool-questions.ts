// A workspace that pays for a chat may want the person asked before the agent uses a tool on their
// computer. The server that answers the model holds the tool back meanwhile (docs/control-plane-
// credentials.md). Here the question becomes an approval in the turn that it belongs to, and the
// answer goes back as the signed-in person.
import type { RoamSession } from '../local-agent/roam-routes'
import type { RoamTurnInSession } from '../local-agent/roam-turns'
import { boundedPrompt, quoted } from './roam-machine-words'
import { record } from './roam-tools'

const POLL_MS = 3_000
/** The longest wait after the server could not be asked. */
const WAIT_MAX_MS = 30_000

type Call = Readonly<{ name: string; arguments: string; cut: boolean }>
type Question = Readonly<{ approvalId: string; conversation: string; calls: readonly Call[] }>
type Cloud = (
  method: string,
  path: string,
  body?: unknown
) => Promise<Readonly<{ status: number; body: unknown }>>

export type RoamToolQuestions = (
  chat: Readonly<{ roam: Pick<RoamSession, 'call'>; session: string }>,
  turn: Pick<RoamTurnInSession, 'approve'>,
  /** The turn is no longer followed. */
  over: AbortSignal
) => Promise<void>

export function createRoamToolQuestions(
  options: Readonly<{
    /** ADEA's server as the signed-in person, or undefined while signed out. */
    cloud: () => Cloud | undefined
    /** The signed-in workspace that pays. */
    workspace: () => string | undefined
    pollMs?: number
  }>
): RoamToolQuestions {
  const { pollMs = POLL_MS } = options
  return async ({ roam, session }, turn, over) => {
    const workspace = options.workspace()
    if (!workspace) return
    const path = `/api/v1/workspaces/${encodeURIComponent(workspace)}/roam-spending/tool-approvals`
    const ask = async (method: string, body?: unknown) =>
      (await options
        .cloud()?.(method, path, body)
        .catch(() => undefined)) ?? { status: 0, body: undefined }
    /** Every question seen here, until the server has it no more. */
    const open = new Map<string, AbortController>()
    /** What the server calls this chat and its subagents. */
    let mine: ReadonlySet<unknown> = new Set()

    async function put({ approvalId, calls }: Question, gone: AbortSignal) {
      const decision = await turn.approve(
        { prompt: promptOf(calls), effect: { approvalId, calls } },
        gone
      )
      if (decision === 'gone') return
      // The agent waits for this one, so a lost answer is said again until the question is closed.
      do {
        const { status } = await ask('POST', { approvalId, decision })
        if (status === 200 || status === 409) return
      } while (await waited(pollMs, gone))
    }

    let wait = pollMs
    while (await waited(wait, over)) {
      const { status, body } = await ask('GET')
      // This server does not ask, or the workspace pays no more.
      if (status === 404) return
      if (status !== 200) {
        wait = Math.min(wait * 2, WAIT_MAX_MS)
        continue
      }
      wait = pollMs
      const questions = questionsOf(body)
      for (const [id, gone] of open)
        if (!questions.some(({ approvalId }) => approvalId === id)) {
          gone.abort()
          open.delete(id)
        }
      const unseen = questions.filter(({ approvalId }) => !open.has(approvalId))
      // A new subagent has a name of its own. One that is no one's here is another chat's.
      if (unseen.some(({ conversation }) => !mine.has(conversation))) {
        const told = await roam.call('turns.providerIds', { session }, over).catch(() => undefined)
        const rows = told && 'ok' in told && Array.isArray(told.ok) ? told.ok : []
        mine = new Set(rows.map((row) => record(row)?.id))
      }
      for (const question of unseen) {
        if (!mine.has(question.conversation)) continue
        const gone = new AbortController()
        open.set(question.approvalId, gone)
        // Not shown, it is not allowed either: the server gives up by itself.
        void put(question, AbortSignal.any([over, gone.signal])).catch(() => {})
      }
    }
  }
}

/** False when the signal came first. */
function waited(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const end = (whole: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cut)
      resolve(whole)
    }
    const cut = () => end(false)
    const timer = setTimeout(() => end(true), ms)
    signal.addEventListener('abort', cut, { once: true })
  })
}

function questionsOf(body: unknown): Question[] {
  const approvals = record(body)?.approvals
  return (Array.isArray(approvals) ? approvals : []).flatMap((value) => {
    const { approvalId, conversation, calls } = record(value) ?? {}
    if (typeof approvalId !== 'string' || typeof conversation !== 'string') return []
    const read = (Array.isArray(calls) ? calls : []).flatMap((call): Call[] => {
      const { name, arguments: text, cut } = record(call) ?? {}
      return typeof name === 'string' && typeof text === 'string'
        ? [{ name, arguments: text, cut: cut === true }]
        : []
    })
    // A call that can't be read is never left out of the question: then nobody is asked.
    return Array.isArray(calls) && read.length === calls.length && read.length > 0
      ? [{ approvalId, conversation, calls: read }]
      : []
  })
}

/** What the agent wants to do: each tool with everything it is given, the longest last, so that a cut
 * prompt still shows the rest. */
function promptOf(calls: readonly Call[]): string {
  const what = calls.map(({ name, arguments: text, cut }) => {
    const tool = /^[\w.-]{1,128}$/.test(name) ? name : quoted(name)
    if (cut) return `${tool} [Longer than shown] ${quoted(text)}`
    const fields = Object.entries(fieldsOf(text) ?? { given: text })
      .map(([key, value]) => `${/^\w{1,64}$/.test(key) ? key : quoted(key)} ${quoted(value)}`)
      .toSorted((a, b) => a.length - b.length)
    return fields.length > 0 ? `${tool} (${fields.join(', ')})` : tool
  })
  const tools = calls.length > 1 ? `${calls.length} tools` : 'a tool'
  return boundedPrompt(`Use ${tools} on this computer: ${what.join('; ')}`.toWellFormed()).prompt
}

function fieldsOf(text: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text))
  } catch {
    return undefined
  }
}
