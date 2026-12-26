// The workspace's computers for the agents of Pi Roam chats: they list them, run Dev work on one, and
// publish what they finished. The machine asked still decides by its own grant (./octy-machines), and
// a change there first needs the person's approval in the chat, or one of their standing rules.
//
// Roam gives a call up after 30 seconds and never runs it again. So a call that takes longer, above
// all one that waits for the person, answers "waiting" and goes on here: the same call made again
// joins it, and one change is never sent twice.
import { createHash } from 'node:crypto'

import { PEER_DEV_MAX_BODY_BYTES, peerDevTier } from '../../../../../packages/types/src/peer-dev'
import { canonicalJson } from '../app-packages/catalog'
import { ROAM_CALL_HOLD_MS } from '../local-agent/roam-turn-events'
import type { RoamTurnInSession } from '../local-agent/roam-turns'
import type { OctyMachines, OctyMachinesAnswer } from './octy-machines'
import { machineRunPrompt, machineRunRule, type RoamMachineRun } from './roam-machine-words'
import { createRoamToolServer, record, type RoamToolAnswer, type RoamToolChat } from './roam-tools'

export const ROAM_MACHINES_SERVER = 'Adea computers'

/** How often an open approval is checked against the machine's grant, which may be taken back. */
const RECHECK_MS = 30_000
/** How long an approval stays open: its agent asks for the answer all the while. */
const ASK_MS = 60 * 60_000
const ANSWER_CHARS_MAX = 64 * 1024
const OUTCOME_UNKNOWN = 'OCTY_MACHINES_OUTCOME_UNKNOWN'
const AGAIN =
  'Make the same call again, with exactly the same arguments, until its status is not "waiting"; the person may take an hour. Do it in one script, without a limit: let r; do { r = await tools.mcp__adea_computers__run_on_machine(call) } while (r.structuredContent.status === "waiting"); return r.structuredContent'

const text = (description: string, maxLength: number) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  description,
})
const TOOLS = [
  {
    name: 'list_machines',
    title: 'List machines',
    description:
      "List the workspace's machines with your access on each: off, view (read only), full (start work), pending (its person was asked) or unknown (not reachable now). Each machine's own person decides your access there.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'run_on_machine',
    title: 'Run on a machine',
    description: `Run one Dev operation on one of the workspace's machines. The machine checks your access there: view allows reads, full also starts or changes work. An operation that changes something may first ask the person in this conversation (Allow once, Always allow or Deny); meanwhile the call answers { status: "waiting" }. ${AGAIN} Without access the machine's person is asked, and the call is refused meanwhile (CONTROL_GRANT_PENDING); tell the user and do not retry at once. A refusal's message says what to fix. The result is the machine's answer.`,
    inputSchema: {
      type: 'object',
      properties: {
        machineId: text('The machine, by the machineId list_machines gives.', 128),
        operation: text(
          'The Dev operation. Reads: dev.project.list, dev.worktree.list, dev.session.list, dev.session.get, dev.terminal.list, peer.terminal.read. Changes (the person may be asked first): dev.session.create, dev.terminal.create, peer.terminal.write, dev.session.launchHarness, dev.files.list, dev.files.read, dev.files.write.',
          64
        ),
        body: {
          type: 'object',
          description:
            'The operation\'s request body, a JSON object; defaults to {}. dev.session.create: { projectId, repoId, worktreeId } from dev.project.list and dev.worktree.list. dev.terminal.create: { runtimeSessionId, worktreeId, cols: 120, rows: 32 }. peer.terminal.write: { terminalId, generation, text } (plain text; end a command with \\n). peer.terminal.read: { terminalId, generation, fromSequence: "0" }, then the nextSequence it answered. dev.files.list and dev.files.read: { worktreeId, path }. dev.files.write: { worktreeId, path, text }, which saves text as the whole file, new or not (32 KiB at most). path is relative to the worktree\'s folder, with forward slashes ("src/main.ts"; "." is the folder itself), never absolute. A refusal\'s message and expected say what the body was missing.',
        },
      },
      required: ['machineId', 'operation'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'publish_result',
    title: 'Publish a result',
    description:
      'Put one finished deliverable on the user\'s Results shelf, linked to this conversation: a file you made on one of the workspace\'s machines (machineId and its absolute path), or an https link (url). Publish only what the user asked for and you finished, once each; not drafts or scratch files. The result has status "published" or "refused" with a reason.',
    inputSchema: {
      type: 'object',
      properties: {
        title: text(
          'What it is, one line, as the Results shelf shows it ("Q3 pricing brief.md").',
          120
        ),
        summary: { ...text('One or two sentences on what it holds.', 500), minLength: 0 },
        url: text(
          'An https link to the deliverable (a merge request, a shared doc). Not with path.',
          1024
        ),
        machineId: text(
          'The machine that holds the file, by the machineId list_machines gives.',
          128
        ),
        path: text('The absolute path of the file on that machine.', 1024),
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
]

export type RoamMachinesOptions = Readonly<{
  /** The signed-in workspace's machines, while this computer may reach them. */
  machines: (workspaceId: string) => OctyMachines | undefined
  /** The turn that runs in a chat now: where the person is asked. */
  turn: (workspaceId: string, chatId: string) => RoamTurnInSession | undefined
  /** The ADEA conversation of a chat, which a result links back to. */
  conversationOf: (chatId: string) => string | undefined
  /** An agent's standing rules, as this machine's `standing-rule.list` answers. */
  rules: (workspaceId: string, profileId: string) => Promise<unknown>
  now?: () => Date
  holdMs?: number
  recheckMs?: number
  askMs?: number
}>

type Told = Readonly<Record<string, unknown>>
type Job = { done: Promise<Told>; turn: string; chatId: string; over: boolean }

const refused = (code: string, message?: string): Told => ({
  status: 'refused',
  code,
  ...(message ? { message } : {}),
})

const ENDED = refused(
  'TURN_ENDED',
  'The turn was stopped before this was sent. Nothing was changed on the machine.'
)

/** A refusal's own words, on one line and bounded, when it gave any. */
function words(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  // oxlint-disable-next-line no-control-regex
  const line = value.replace(/[\u0000- \u007f]+/gu, ' ').trim()
  return line ? line.slice(0, max) : undefined
}

function resultOf({ status, body }: OctyMachinesAnswer): Told {
  if (status >= 200 && status < 300) return { status: 'ok', machineStatus: status, result: body }
  const { code, message, expected } = record(body) ?? {}
  if (code === OUTCOME_UNKNOWN)
    return {
      status: 'unknown',
      code,
      message:
        'This call may have reached the machine but its answer was lost. Check the machine (for example dev.session.list or peer.terminal.read) before you try again.',
    }
  const said = words(message, 512)
  const wanted = words(expected, 1024)
  return {
    status: 'refused',
    machineStatus: status,
    code: typeof code === 'string' ? code : 'refused',
    ...(said ? { message: said } : {}),
    ...(wanted ? { expected: wanted } : {}),
  }
}

/** Whether a check says for certain that the change would be refused; anything else decides nothing. */
const certain = (answer: OctyMachinesAnswer | undefined): answer is OctyMachinesAnswer =>
  answer !== undefined && answer.status >= 400 && answer.status < 500

function runOf(input: Record<string, unknown>): RoamMachineRun | undefined {
  const { machineId, operation, body = {}, ...more } = input
  const given = record(body)
  if (typeof machineId !== 'string' || machineId === '' || machineId.length > 128) return undefined
  if (typeof operation !== 'string' || !/^[a-z][A-Za-z.]{0,63}$/u.test(operation)) return undefined
  return given && Object.keys(more).length === 0 ? { machineId, operation, body: given } : undefined
}

export function createRoamMachines(options: RoamMachinesOptions) {
  const now = options.now ?? (() => new Date())
  const { holdMs = ROAM_CALL_HOLD_MS, recheckMs = RECHECK_MS, askMs = ASK_MS } = options
  /** Calls whose answer was not taken yet, by what they ask in which turn. */
  const jobs = new Map<string, Job>()

  async function ruled(
    workspaceId: string,
    profileId: string,
    { tool, action, scope }: ReturnType<typeof machineRunRule>
  ): Promise<boolean> {
    // Rules that cannot be read waive nothing.
    const told = await options.rules(workspaceId, profileId).catch(() => undefined)
    const rules = record(told)?.rules
    return (Array.isArray(rules) ? rules : []).some((value) => {
      const rule = record(value) ?? {}
      const covers =
        typeof rule.scope === 'string' &&
        (rule.scope.endsWith('*')
          ? scope.startsWith(rule.scope.slice(0, -1))
          : rule.scope === scope)
      const live =
        rule.revokedAt === undefined || Date.parse(String(rule.revokedAt)) > now().getTime()
      return rule.tool === tool && rule.action === action && covers && live
    })
  }

  /** Nothing when the person, or a rule of theirs, allows the change; otherwise why it is not made. */
  async function denied(
    machines: OctyMachines,
    workspaceId: string,
    turn: RoamTurnInSession | undefined,
    run: RoamMachineRun
  ): Promise<Told | undefined> {
    if (!turn)
      return refused(
        'APPROVAL_UNAVAILABLE',
        'This changes something on the machine, and nobody can approve it now. Tell the person what you wanted to do.'
      )
    const rule = machineRunRule(run)
    if (await ruled(workspaceId, turn.profileId, rule)) return undefined
    // Nobody is asked about a change that is certain to be refused.
    const checked = await machines.check(run).catch(() => undefined)
    if (certain(checked)) return resultOf(checked)
    const { prompt, complete } = machineRunPrompt(run)
    const withdrawn = new AbortController()
    const { machineId, operation } = run
    const recheck = setInterval(() => {
      void machines.check({ machineId, operation }).then(
        (checks) => certain(checks) && withdrawn.abort(),
        () => {}
      )
    }, recheckMs)
    const late = AbortSignal.timeout(askMs)
    const decision = await turn
      .approve(
        // Nobody makes a rule from an action they could not read whole.
        { prompt, effect: run, ...(complete ? { standingRule: rule } : {}) },
        AbortSignal.any([withdrawn.signal, late])
      )
      .finally(() => clearInterval(recheck))
    if (decision === 'approve') return undefined
    if (decision === 'deny')
      return refused('DENIED', 'The person denied this. Do not try it again in this turn.')
    if (withdrawn.signal.aborted)
      return refused(
        'APPROVAL_WITHDRAWN',
        'The machine stopped allowing this before the person answered, so the request was closed. list_machines shows your access now.'
      )
    if (late.aborted)
      return refused(
        'APPROVAL_EXPIRED',
        'The person did not answer in time. Tell them what you wanted to do, and end your turn.'
      )
    return ENDED
  }

  async function answer(
    { workspaceId, chatId }: RoamToolChat,
    tool: unknown,
    input: Record<string, unknown>,
    turn: RoamTurnInSession | undefined
  ): Promise<Told> {
    const machines = options.machines(workspaceId)
    if (!machines) return refused('OCTY_MACHINES_UNAVAILABLE')
    if (tool === 'list_machines') return resultOf(await machines.list())
    if (tool === 'publish_result') {
      const { conversationRef: _never, ...result } = input
      const conversationRef = options.conversationOf(chatId)
      const told = resultOf(
        await machines.publish({ ...result, ...(conversationRef ? { conversationRef } : {}) })
      )
      return told.status === 'ok'
        ? { status: 'published' }
        : {
            status: 'refused',
            reason: told.code,
            ...(told.message ? { message: told.message } : {}),
          }
    }
    const run = tool === 'run_on_machine' ? runOf(input) : undefined
    if (!run) return refused(tool === 'run_on_machine' ? 'invalid_arguments' : 'unknown_tool')
    if (peerDevTier(run.operation) !== 'read') {
      const why = await denied(machines, workspaceId, turn, run)
      if (why) return why
      // Its person may have stopped the turn while the rules were read.
      if (!turn?.live()) return ENDED
    }
    return resultOf(await machines.run(run))
  }

  async function call(
    chat: RoamToolChat,
    tool: unknown,
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RoamToolAnswer> {
    const turn = options.turn(chat.workspaceId, chat.chatId)
    const during = turn?.id ?? ''
    for (const [key, job] of jobs)
      if (job.over && job.chatId === chat.chatId && job.turn !== during) jobs.delete(key)
    const key = createHash('sha256')
      .update(canonicalJson({ ...chat, during, tool: String(tool), input }))
      .digest('hex')
    let job = jobs.get(key)
    if (!job) {
      const made: Job = {
        chatId: chat.chatId,
        turn: during,
        over: false,
        done: answer(chat, tool, input, turn)
          .catch(() => refused('OCTY_MACHINES_UNAVAILABLE'))
          .finally(() => {
            made.over = true
          }),
      }
      jobs.set(key, made)
      job = made
    }
    const held = Promise.withResolvers<undefined>()
    const timer = setTimeout(held.resolve, holdMs)
    const gone = () => held.resolve(undefined)
    signal.addEventListener('abort', gone, { once: true })
    const told = await Promise.race([job.done, held.promise])
    clearTimeout(timer)
    signal.removeEventListener('abort', gone)
    // An answer nobody hears is kept for the same call made again.
    if (!told || signal.aborted) return { value: { status: 'waiting', message: AGAIN } }
    if (jobs.get(key) === job) jobs.delete(key)
    const whole = JSON.stringify(told)
    if (whole.length <= ANSWER_CHARS_MAX) return { value: told }
    const { result: _long, ...rest } = told
    return {
      value: {
        ...rest,
        message: `The answer was ${whole.length} characters. Only its start is here; ask for less.`,
        start: whole.slice(0, ANSWER_CHARS_MAX).toWellFormed(),
      },
    }
  }

  const { address, forget, stop } = createRoamToolServer({
    name: 'adea-computers',
    instructions:
      "The workspace's computers, and the Results shelf. Work on them only when the person asks for something there.",
    tools: TOOLS,
    requestBytesMax: PEER_DEV_MAX_BODY_BYTES + 4_096,
    call,
  })
  return {
    offered: (workspaceId: string) => options.machines(workspaceId) !== undefined,
    address,
    forget(chatId: string): void {
      forget(chatId)
      for (const [key, job] of jobs) if (job.chatId === chatId) jobs.delete(key)
    },
    stop,
  }
}

export type RoamMachines = ReturnType<typeof createRoamMachines>
