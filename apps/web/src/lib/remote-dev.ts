// The Dev companion on the web and the phone (adea#407): the account's Dev sessions on its machines,
// read and, where the machine allows it, started, answered, followed up and stopped from this
// browser. Nothing here is a new server or
// a new transcript store: every request is a Dev request sealed by this browser's approved relay
// session to one machine (`createAccountPeerLink`, PEER_DEV_RELAY_SCHEMA_VERSION) and opened and
// authorized there by its own grant for this browser. Adea carries only ciphertext. A machine that
// is offline is shown as offline with what this page last read, never rerouted to another one.
import type { AccountPeerLink, AccountPeerMachine } from '@adea-ai/workspace-ui/account-peer-link'
import type { PeerDevAnswer } from '@adea-ai/types/peer-dev-answer'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'
import type {
  DiffHunk,
  HarnessRun,
  LocalRuntimeSession,
  RuntimeSession,
  TerminalRecord,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import { ApiClientError } from '@adea-ai/api-client'

import { remoteClient } from './remote-client'
import { connectRemoteWorkspace, type RemoteWorkspaceAccess } from './remote-relay'
import { RemoteSignedOutError } from './remote-machines'

/** How many sessions, terminals and worktrees one read asks a machine for. */
const LIST_LIMIT = 100
/** The terminal output one excerpt reads back from the end: a screen or two, never a scrollback. */
const EXCERPT_BYTES = 8 * 1024
/** The lines of an excerpt shown. */
const EXCERPT_LINES = 40
/** Hunks one diff preview shows; the rest stays on the machine. */
const DIFF_HUNKS = 30
/** A read older than this is labelled stale. */
export const STALE_AFTER_MS = 60_000

/** What a session needs from the person, when its terminal program said so (OSC 7501). */
type RemoteDevNeed = 'permission' | 'question' | 'auth' | 'blocked'

export type RemoteDevSession = Readonly<{
  id: string
  title: string
  projectId: string
  worktreeId: string
  /** The session's generation: every change names it, and the machine refuses a stale one. */
  generation: number
  lifecycle: LocalRuntimeSession['lifecycle']
  branch?: string
  terminal?: Readonly<{ id: string; generation: number; lastSeq: string; running: boolean }>
  /** The program in the terminal says it is working now. */
  working: boolean
  need?: RemoteDevNeed
  /** What the program said it needs, in its own words. */
  needMessage?: string
}>

export type RemoteDevMachine = Readonly<{
  machineId: string
  name: string
  state: 'online' | 'offline'
  /** What this browser may do there: read, or also start and stop work. Unknown until it answered. */
  access?: 'full' | 'view'
  sessions: readonly RemoteDevSession[]
  /** When `sessions` were read; older than STALE_AFTER_MS reads as stale. */
  readAt?: number
  /** Why the machine did not answer, in words; the sessions are then the last ones read, if any. */
  unavailable?: string
}>

export type RemoteDevWorkspace = Readonly<{
  workspaceId: string
  workspaceName: string
  isPersonal: boolean
  access: RemoteWorkspaceAccess
  machines: readonly RemoteDevMachine[]
}>

/** The last sessions each machine answered with, so an offline machine still shows what it had. */
const lastRead = new Map<string, Readonly<{ at: number; sessions: readonly RemoteDevSession[] }>>()

const links = new Map<string, Promise<AccountPeerLink>>()

/** The relay route to one workspace's machines, sealed by this browser's approved session. */
function peerLink(workspaceId: string): Promise<AccountPeerLink> {
  let link = links.get(workspaceId)
  if (!link) {
    link = import('@adea-ai/workspace-ui/machine-relay').then(({ createAccountPeerLink }) =>
      createAccountPeerLink({ client: remoteClient(), workspaceId })
    )
    links.set(workspaceId, link)
    link.catch(() => links.delete(workspaceId))
  }
  return link
}

/** A Dev request's value, or a thrown error in words (the machine's own refusal, when it gave one). */
async function ask<T>(
  link: AccountPeerLink,
  machine: Pick<AccountPeerMachine, 'machineId' | 'name'>,
  request: PeerDevRequest
): Promise<T> {
  const answer: PeerDevAnswer = await link.send(machine.machineId, request)
  const { unwrapPeerAnswer } = await import('@adea-ai/types/peer-dev-answer')
  try {
    return unwrapPeerAnswer(answer, request.operation, machine.name) as T
  } catch (error) {
    const message =
      error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : `${machine.name} refused the request`
    throw new RemoteDevError(message, error)
  }
}

export class RemoteDevError extends Error {
  /** The machine's own refusal code (`stale_generation`, `stale_version`, …), when it gave one. */
  readonly code?: string
  constructor(
    message: string,
    readonly detail?: unknown
  ) {
    super(message)
    this.name = 'RemoteDevError'
    const code = detail && typeof detail === 'object' && 'code' in detail ? detail.code : undefined
    if (typeof code === 'string') this.code = code
  }
}

/** One session as the page shows it, from the machine's own records. */
export function remoteDevSessions(
  sessions: readonly LocalRuntimeSession[],
  terminals: readonly TerminalRecord[],
  worktrees: readonly Pick<Worktree, 'id' | 'title' | 'branchRef' | 'headRef'>[] = []
): RemoteDevSession[] {
  const byId = new Map(terminals.map((terminal) => [terminal.id, terminal]))
  const bySession = new Map<string, TerminalRecord>()
  for (const terminal of terminals)
    if (terminal.state !== 'exited' && !bySession.has(terminal.runtimeSessionId))
      bySession.set(terminal.runtimeSessionId, terminal)
  const trees = new Map(worktrees.map((tree) => [tree.id, tree]))
  const order: Record<RemoteDevSession['lifecycle'], number> = {
    active: 0,
    preparing: 1,
    ready: 2,
    disconnected: 3,
    failed: 4,
    completed: 5,
    cancelled: 6,
  }
  return sessions
    .filter((session) => !session.archived)
    .map((session): RemoteDevSession => {
      const terminal =
        (session.terminalId ? byId.get(session.terminalId) : undefined) ?? bySession.get(session.id)
      const tree = trees.get(session.worktreeId)
      const status = terminal?.agentStatus
      const branch = session.branch ?? shortRef(tree?.branchRef ?? tree?.headRef)
      const need: RemoteDevNeed | undefined =
        status?.state === 'blocked' ? (status.kind ?? 'blocked') : undefined
      return {
        id: session.id,
        title: session.displayName || tree?.title || branch || 'Session',
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        generation: session.generation,
        lifecycle: session.lifecycle,
        ...(branch ? { branch } : {}),
        ...(terminal
          ? {
              terminal: {
                id: terminal.id,
                generation: terminal.generation,
                lastSeq: terminal.lastSeq,
                running: terminal.state === 'running' || terminal.state === 'detached',
              },
            }
          : {}),
        working: status?.state === 'working',
        ...(need ? { need } : {}),
        ...(need && status?.message ? { needMessage: status.message } : {}),
      }
    })
    .toSorted(
      (left, right) =>
        Number(Boolean(right.need)) - Number(Boolean(left.need)) ||
        order[left.lifecycle] - order[right.lifecycle] ||
        left.title.localeCompare(right.title)
    )
}

const shortRef = (ref?: string) => ref?.replace(/^refs\/heads\//, '')

async function readMachine(
  link: AccountPeerLink,
  workspaceId: string,
  machine: AccountPeerMachine,
  now: () => number
): Promise<RemoteDevMachine> {
  const key = `${workspaceId}:${machine.machineId}`
  const cached = lastRead.get(key)
  const base = { machineId: machine.machineId, name: machine.name, state: machine.state }
  const stale = cached ? { sessions: cached.sessions, readAt: cached.at } : { sessions: [] }
  if (machine.state === 'offline')
    return { ...base, ...stale, unavailable: `Open ADEA on ${machine.name}` }
  try {
    const { parsePeerHello } = await import('@adea-ai/types/peer-dev')
    const hello = parsePeerHello(
      await ask(link, machine, { v: 1, operation: 'peer.hello', body: {} })
    )
    const [sessions, terminals, worktrees] = await Promise.all([
      ask<{ items: readonly LocalRuntimeSession[] }>(link, machine, {
        v: 1,
        operation: 'dev.session.list',
        body: { archived: false, limit: LIST_LIMIT },
      }),
      ask<{ items: readonly TerminalRecord[] }>(link, machine, {
        v: 1,
        operation: 'dev.terminal.list',
        body: { limit: LIST_LIMIT },
      }).catch(() => ({ items: [] as readonly TerminalRecord[] })),
      ask<{ items: readonly Worktree[] }>(link, machine, {
        v: 1,
        operation: 'dev.worktree.list',
        body: { limit: LIST_LIMIT },
      }).catch(() => ({ items: [] as readonly Worktree[] })),
    ])
    const rows = remoteDevSessions(sessions.items, terminals.items, worktrees.items)
    const at = now()
    lastRead.set(key, { at, sessions: rows })
    return { ...base, ...(hello ? { access: hello.access } : {}), sessions: rows, readAt: at }
  } catch (error) {
    return {
      ...base,
      ...stale,
      unavailable: error instanceof Error ? error.message : `${machine.name} cannot be reached`,
    }
  }
}

/** The Dev sessions on every machine of every workspace this browser may reach. */
export async function loadRemoteDev(now: () => number = Date.now): Promise<{
  workspaces: readonly RemoteDevWorkspace[]
}> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const read = await Promise.all(
      workspaces.map(async (workspace): Promise<RemoteDevWorkspace> => {
        const access = await connectRemoteWorkspace(workspace).catch(
          (): RemoteWorkspaceAccess => 'no_machine'
        )
        let machines: RemoteDevMachine[] = []
        if (access === 'connected') {
          const link = await peerLink(workspace.id)
          const listed = await link.machines().catch(() => [])
          machines = await Promise.all(
            listed.map((machine) => readMachine(link, workspace.id, machine, now))
          )
        }
        return {
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          isPersonal: workspace.isPersonal === true,
          access,
          machines,
        }
      })
    )
    return {
      workspaces: read.toSorted(
        (left, right) =>
          Number(right.isPersonal) - Number(left.isPersonal) ||
          left.workspaceName.localeCompare(right.workspaceName)
      ),
    }
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/**
 * Terminal output as plain lines: escape sequences, other control characters and carriage-return
 * overwrites are dropped, so nothing in the output can act on this page or hide text.
 */
export function plainTerminalText(text: string): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 0x1b) {
      const next = text[index + 1]
      if (next === '[') {
        // CSI: parameters and intermediates, then one final byte in @..~.
        index += 2
        while (index < text.length && !/[@-~]/.test(text[index]!)) index += 1
        index += 1
      } else if (next === ']' || next === 'P' || next === '_' || next === '^') {
        // OSC, DCS, APC, PM: up to BEL or ST.
        index += 2
        while (index < text.length) {
          if (text.charCodeAt(index) === 0x07) {
            index += 1
            break
          }
          if (text.charCodeAt(index) === 0x1b && text[index + 1] === '\\') {
            index += 2
            break
          }
          index += 1
        }
      } else index += 2
      continue
    }
    if (code === 0x0a || code === 0x09) out += text[index]
    else if (code === 0x0d) {
      // A lone carriage return redraws the line: keep what was written last.
      if (text.charCodeAt(index + 1) !== 0x0a) out = out.slice(0, out.lastIndexOf('\n') + 1)
    } else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) out += text[index]
    index += 1
  }
  return out
}

/** The last lines of a terminal's output, read once from the machine. */
export async function readRemoteExcerpt(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  terminal: NonNullable<RemoteDevSession['terminal']>
): Promise<string> {
  const link = await peerLink(workspaceId)
  const last = BigInt(terminal.lastSeq)
  const from = last > BigInt(EXCERPT_BYTES) ? last - BigInt(EXCERPT_BYTES) : 0n
  const read = async (fromSequence: string) =>
    ask<unknown>(link, machine, {
      v: 1,
      operation: 'peer.terminal.read',
      body: { terminalId: terminal.id, generation: terminal.generation, fromSequence, waitMs: 0 },
    })
  const { parsePeerTerminalChunk } = await import('@adea-ai/types/peer-dev')
  const chunk = parsePeerTerminalChunk(await read(from.toString()))
  if (!chunk) throw new RemoteDevError(`${machine.name} answered badly`)
  const bytes = Uint8Array.from(atob(chunk.data), (char) => char.charCodeAt(0))
  const text = plainTerminalText(new TextDecoder().decode(bytes))
  return text.split('\n').slice(-EXCERPT_LINES).join('\n').trimEnd()
}

/** The uncommitted changes in a session's worktree, read-only; the machine asks for full access. */
export async function readRemoteDiff(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: Pick<RemoteDevSession, 'worktreeId'>
): Promise<readonly DiffHunk[]> {
  const link = await peerLink(workspaceId)
  const worktrees = await ask<{ items: readonly Worktree[] }>(link, machine, {
    v: 1,
    operation: 'dev.worktree.list',
    body: { limit: LIST_LIMIT },
  })
  const tree = worktrees.items.find((item) => item.id === session.worktreeId)
  if (!tree) throw new RemoteDevError('The session’s checkout is gone')
  const page = await ask<{ items: readonly DiffHunk[] }>(link, machine, {
    v: 1,
    operation: 'dev.git.diff',
    body: { worktreeId: tree.id, mode: 'worktree', limit: DIFF_HUNKS },
    resource: { kind: 'worktree', id: tree.id, generation: tree.generation },
  })
  return page.items.slice(0, DIFF_HUNKS)
}

/**
 * Interrupts the program in a session's terminal (Ctrl-C), as its own window's Stop does. The
 * machine checks this browser's grant and the terminal's generation: a replaced terminal or a
 * replayed request is refused there.
 */
export async function interruptRemoteSession(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  terminal: NonNullable<RemoteDevSession['terminal']>
): Promise<void> {
  const link = await peerLink(workspaceId)
  await ask(link, machine, {
    v: 1,
    operation: 'dev.terminal.signal',
    body: { terminalId: terminal.id, expectedGeneration: terminal.generation, signal: 'interrupt' },
    resource: { kind: 'terminal', id: terminal.id, generation: terminal.generation },
  })
}

/** Whether a machine's sessions are older than STALE_AFTER_MS. */
export function isStale(machine: Pick<RemoteDevMachine, 'readAt'>, now = Date.now()): boolean {
  return machine.readAt === undefined || now - machine.readAt > STALE_AFTER_MS
}

/** One permission prompt a session's harness waits on, as its machine's approval authority holds it. */
export type RemoteDevApproval = Readonly<{
  harnessRunId: string
  requestId: string
  /** The session generation the prompt belongs to; an answer names it. */
  generation: number
  /** What the harness asks to do, in plain words ("Run npm test"). */
  prompt: string
  effectDigest: string
  requestedAt: string
}>

/** The prompts a session's harness runs hold open on the machine, oldest first. */
export function remoteDevApprovals(
  runs: readonly Pick<HarnessRun, 'id' | 'runtimeSessionId' | 'pendingApprovals'>[],
  runtimeSessionId: string
): RemoteDevApproval[] {
  return runs
    .filter((run) => run.runtimeSessionId === runtimeSessionId)
    .flatMap((run) =>
      (run.pendingApprovals ?? []).map((pending) => ({
        harnessRunId: run.id,
        requestId: pending.requestId,
        generation: pending.generation,
        prompt: pending.prompt,
        effectDigest: pending.effectDigest,
        requestedAt: pending.requestedAt,
      }))
    )
    .toSorted((left, right) => left.requestedAt.localeCompare(right.requestedAt))
}

/** Reads the permission prompts the session's harness waits on there. */
export async function readRemoteApprovals(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: Pick<RemoteDevSession, 'id'>
): Promise<readonly RemoteDevApproval[]> {
  const link = await peerLink(workspaceId)
  const page = await ask<{ items: readonly HarnessRun[] }>(link, machine, {
    v: 1,
    operation: 'dev.harness.runs',
    body: { runtimeSessionId: session.id, state: 'awaiting_approval', limit: 20 },
  })
  return remoteDevApprovals(page.items, session.id)
}

/**
 * Answers one permission prompt, exactly as the machine's own window does: the machine's approval
 * authority checks the session, its generation, the run, the request and the digest this browser
 * read, and a prompt that moved on, expired or was answered is refused there.
 */
export async function answerRemoteApproval(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: Pick<RemoteDevSession, 'id'>,
  approval: RemoteDevApproval,
  decision: 'approved' | 'denied'
): Promise<void> {
  const link = await peerLink(workspaceId)
  await ask(link, machine, {
    v: 1,
    operation: 'dev.session.answerHarnessApproval',
    body: {
      runtimeSessionId: session.id,
      expectedGeneration: approval.generation,
      harnessRunId: approval.harnessRunId,
      approvalRequestId: approval.requestId,
      effectDigest: approval.effectDigest,
      decision,
    },
    resource: { kind: 'runtime_session', id: session.id, generation: approval.generation },
  })
}

type QueueTarget = Pick<RemoteDevSession, 'id' | 'generation'>

/** The machine's follow-up queue key for one change: never reused, so a resend is not a new one. */
const followUpKey = () => `followup-${crypto.randomUUID()}`

async function followUps(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: QueueTarget,
  body: Readonly<Record<string, unknown>>,
  idempotencyKey?: string
): Promise<FollowUpQueueSnapshot> {
  const link = await peerLink(workspaceId)
  const snapshot = await ask<FollowUpQueueSnapshot>(link, machine, {
    v: 1,
    operation: 'dev.session.followUps',
    body: { runtimeSessionId: session.id, expectedGeneration: session.generation, ...body },
    resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
    ...(idempotencyKey ? { idempotencyKey } : {}),
  })
  // A queue for another session or generation is not this one.
  if (snapshot.runtimeSessionId !== session.id || snapshot.generation !== session.generation)
    throw new RemoteDevError('The session changed. Open it again.', { code: 'stale_generation' })
  return snapshot
}

/** The session's follow-up queue as its machine keeps it. */
export function readRemoteFollowUps(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: QueueTarget
): Promise<FollowUpQueueSnapshot> {
  return followUps(workspaceId, machine, session, { action: 'read' })
}

/**
 * Queues a follow-up in the session's own queue, at the version this browser read. The machine
 * refuses it when the queue moved on (`stale_version`), so a change is never applied to a queue
 * the person did not see.
 */
export function queueRemoteFollowUp(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: QueueTarget,
  expectedVersion: number,
  text: string
): Promise<FollowUpQueueSnapshot> {
  return followUps(
    workspaceId,
    machine,
    session,
    { action: 'enqueue', expectedVersion, messageId: crypto.randomUUID(), text },
    followUpKey()
  )
}

/**
 * Sends the first queued follow-up to the agent, once: the machine delivers one at a time, only
 * while the agent can take it, and an answer it cannot confirm is shown as such, never resent.
 */
export function deliverRemoteFollowUp(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: QueueTarget,
  expectedVersion: number
): Promise<FollowUpQueueSnapshot> {
  return followUps(
    workspaceId,
    machine,
    session,
    { action: 'deliver', expectedVersion },
    followUpKey()
  )
}

/** Takes a queued follow-up out before it is sent. */
export function removeRemoteFollowUp(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: QueueTarget,
  expectedVersion: number,
  messageId: string
): Promise<FollowUpQueueSnapshot> {
  return followUps(
    workspaceId,
    machine,
    session,
    { action: 'remove', expectedVersion, messageId },
    followUpKey()
  )
}

/** A checkout on a machine a new session can start in. */
export type RemoteDevCheckout = Readonly<{
  worktreeId: string
  projectId: string
  repoId: string
  label: string
  branch?: string
}>

const START_LIFECYCLES: ReadonlySet<Worktree['lifecycle']> = new Set(['ready', 'conflicted'])

/** The checkouts a session can start in, by the name the machine shows them with. */
export function remoteDevCheckouts(
  worktrees: readonly Pick<
    Worktree,
    | 'id'
    | 'projectId'
    | 'repoId'
    | 'title'
    | 'canonicalRoot'
    | 'branchRef'
    | 'headRef'
    | 'archived'
    | 'lifecycle'
  >[]
): RemoteDevCheckout[] {
  return worktrees
    .filter((tree) => !tree.archived && START_LIFECYCLES.has(tree.lifecycle))
    .map((tree) => {
      const branch = shortRef(tree.branchRef ?? tree.headRef)
      const folder = tree.canonicalRoot.split(/[\\/]/).filter(Boolean).at(-1)
      return {
        worktreeId: tree.id,
        projectId: tree.projectId,
        repoId: tree.repoId,
        label: tree.title || folder || branch || 'Checkout',
        ...(branch ? { branch } : {}),
      }
    })
    .toSorted((left, right) => left.label.localeCompare(right.label))
}

/** Reads the checkouts a new session can start in on one machine. */
export async function readRemoteCheckouts(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>
): Promise<readonly RemoteDevCheckout[]> {
  const link = await peerLink(workspaceId)
  const page = await ask<{ items: readonly Worktree[] }>(link, machine, {
    v: 1,
    operation: 'dev.worktree.list',
    body: { limit: LIST_LIMIT },
  })
  return remoteDevCheckouts(page.items)
}

const PROFILE_VERSION = /^[1-9]\d*$/

/** The workspace agent a new session runs as, the way the desktop's new session picks it. */
async function launchAgent(
  workspaceId: string
): Promise<Readonly<{ profileId: string; profileVersion: number }>> {
  const workspace = await remoteClient()
    .getWorkspace(workspaceId)
    .catch(() => undefined)
  const agent = workspace?.agents.find(
    (candidate) =>
      candidate.lifecycleState === 'active' &&
      candidate.profile.state === 'available' &&
      PROFILE_VERSION.test(candidate.profile.version) &&
      Number.isSafeInteger(Number(candidate.profile.version))
  )
  if (agent) return { profileId: agent.profile.id, profileVersion: Number(agent.profile.version) }
  return { profileId: DEVICE_LEAD_PROFILE_PIN.profileId, profileVersion: 1 }
}

/**
 * Starts a session in a checkout on the machine and its default harness in a terminal there, with
 * the first prompt when one was written. Both steps are the machine's own `dev.session.create` and
 * `dev.session.launchDefault`, checked there against this browser's grant; the launch names the
 * generation the create answered with.
 */
export async function startRemoteSession(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  checkout: RemoteDevCheckout,
  prompt?: string
): Promise<Readonly<{ runtimeSessionId: string }>> {
  const link = await peerLink(workspaceId)
  const agent = await launchAgent(workspaceId)
  const created = await ask<RuntimeSession>(link, machine, {
    v: 1,
    operation: 'dev.session.create',
    body: {
      projectId: checkout.projectId,
      repoId: checkout.repoId,
      worktreeId: checkout.worktreeId,
    },
  })
  const text = prompt?.trim()
  await ask(link, machine, {
    v: 1,
    operation: 'dev.session.launchDefault',
    body: {
      runtimeSessionId: created.id,
      expectedGeneration: created.generation,
      agentProfileId: agent.profileId,
      agentProfileVersion: agent.profileVersion,
      ...(text ? { initialPrompt: text } : {}),
      attachTerminal: true,
    },
    resource: { kind: 'runtime_session', id: created.id, generation: created.generation },
  })
  return { runtimeSessionId: created.id }
}
