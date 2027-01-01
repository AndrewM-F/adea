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
  HarnessRun,
  LocalRuntimeSession,
  RuntimeApprovalRequest,
  RuntimeConnectionInventorySnapshot,
  RuntimeEvent,
  RuntimeQuestionAnswer,
  RuntimeSession,
  TerminalRecord,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import { ApiClientError } from '@adea-ai/api-client'

import { remoteClient } from './remote-client'
import { accountSettled } from './offline/account'
import { connectRemoteWorkspace, type RemoteWorkspaceAccess } from './remote-relay'
import { RemoteSignedOutError } from './remote-machines'

/** How many sessions, terminals and worktrees one read asks a machine for. */
const LIST_LIMIT = 100
/** The most pages of one list a read follows. */
const LIST_PAGES = 20
/** A read older than this is labelled stale. */
export const STALE_AFTER_MS = 60_000

// The retryable module loaders share one import per module across peer requests and reads.
function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined
  return () => {
    if (!loaded) {
      const pending = load()
      loaded = pending
      pending.catch(() => {
        if (loaded === pending) loaded = undefined
      })
    }
    return loaded
  }
}

const peerDevAnswerModule = lazyModule(() => import('@adea-ai/types/peer-dev-answer'))
const peerDevModule = lazyModule(() => import('@adea-ai/types/peer-dev'))

/** What a session needs from the person: its harness asked the machine, or its terminal program said so. */
type RemoteDevNeed = 'permission' | 'question' | 'auth' | 'blocked'

export type RemoteDevSession = Readonly<{
  id: string
  title: string
  projectId: string
  repoId: string
  worktreeId: string
  /** The program in its terminal, as that program names itself (`claude`, `codex`). */
  app?: string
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
  /** The ways a new session can run there, as the machine said. */
  modes?: Readonly<{ worktree: boolean; sandbox: boolean }>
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

// The input fields remoteDevSessions reads, kept so an unchanged refresh reuses its rows.
type SessionProjectionInput = Readonly<{
  id: string
  archived: LocalRuntimeSession['archived']
  terminalId: LocalRuntimeSession['terminalId']
  worktreeId: LocalRuntimeSession['worktreeId']
  branch: LocalRuntimeSession['branch']
  displayName: LocalRuntimeSession['displayName']
  projectId: LocalRuntimeSession['projectId']
  repoId: LocalRuntimeSession['repoId']
  generation: LocalRuntimeSession['generation']
  lifecycle: LocalRuntimeSession['lifecycle']
}>

type WaitingProjectionInput = Readonly<{
  runtimeSessionId: string
  hasApproval: boolean
  approvalPrompt: string | undefined
  hasQuestion: boolean
  questionPrompt: string | undefined
}>

type ProjectionInputs = Readonly<{
  sessions: readonly SessionProjectionInput[]
  waiting: readonly WaitingProjectionInput[]
}>

/** The last sessions each machine answered with, so an offline machine still shows what it had. */
const lastRead = new Map<
  string,
  Readonly<{
    at: number
    sessions: readonly RemoteDevSession[]
    terminals: readonly TerminalRecord[]
    worktrees: readonly Worktree[]
    inputs: ProjectionInputs
  }>
>()

function projectionInputs(
  sessions: readonly LocalRuntimeSession[],
  waiting: readonly WaitingRun[]
): ProjectionInputs {
  const sessionInputs: SessionProjectionInput[] = []
  const sessionCount = sessions.length
  for (let index = 0; index < sessionCount; index += 1) {
    const session = sessions[index]!
    sessionInputs.push({
      id: session.id,
      archived: session.archived,
      terminalId: session.terminalId,
      worktreeId: session.worktreeId,
      branch: session.branch,
      displayName: session.displayName,
      projectId: session.projectId,
      repoId: session.repoId,
      generation: session.generation,
      lifecycle: session.lifecycle,
    })
  }
  const waitingInputs: WaitingProjectionInput[] = []
  const waitingCount = waiting.length
  for (let index = 0; index < waitingCount; index += 1) {
    const { runtimeSessionId, pendingApprovals, pendingQuestion } = waiting[index]!
    const approval = pendingApprovals?.[0]
    const question = pendingQuestion
    waitingInputs.push({
      runtimeSessionId,
      hasApproval: Boolean(approval),
      approvalPrompt: approval?.prompt,
      hasQuestion: Boolean(question),
      questionPrompt: question?.prompt,
    })
  }
  return { sessions: sessionInputs, waiting: waitingInputs }
}

function sameProjectionInputs(
  cached: Readonly<{
    terminals: readonly TerminalRecord[]
    worktrees: readonly Worktree[]
    inputs: ProjectionInputs
  }>,
  sessions: readonly LocalRuntimeSession[],
  terminals: readonly TerminalRecord[],
  worktrees: readonly Worktree[],
  waiting: readonly WaitingRun[]
): boolean {
  const terminalCount = terminals.length
  const worktreeCount = worktrees.length
  const sessionCount = sessions.length
  const waitingCount = waiting.length
  if (
    cached.terminals.length !== terminalCount ||
    cached.worktrees.length !== worktreeCount ||
    cached.inputs.sessions.length !== sessionCount ||
    cached.inputs.waiting.length !== waitingCount
  )
    return false
  for (let index = 0; index < terminalCount; index += 1) {
    const before = cached.terminals[index]!
    const after = terminals[index]!
    if (
      before.id !== after.id ||
      before.runtimeSessionId !== after.runtimeSessionId ||
      before.state !== after.state ||
      before.generation !== after.generation ||
      before.lastSeq !== after.lastSeq ||
      before.agentStatus?.app !== after.agentStatus?.app ||
      before.agentStatus?.state !== after.agentStatus?.state ||
      before.agentStatus?.kind !== after.agentStatus?.kind ||
      before.agentStatus?.message !== after.agentStatus?.message
    )
      return false
  }
  for (let index = 0; index < worktreeCount; index += 1) {
    const before = cached.worktrees[index]!
    const after = worktrees[index]!
    if (
      before.id !== after.id ||
      before.title !== after.title ||
      before.branchRef !== after.branchRef ||
      before.headRef !== after.headRef
    )
      return false
  }
  for (let index = 0; index < sessionCount; index += 1) {
    const before = cached.inputs.sessions[index]!
    const after = sessions[index]!
    if (
      before.id !== after.id ||
      before.archived !== after.archived ||
      before.terminalId !== after.terminalId ||
      before.worktreeId !== after.worktreeId ||
      before.branch !== after.branch ||
      before.displayName !== after.displayName ||
      before.projectId !== after.projectId ||
      before.repoId !== after.repoId ||
      before.generation !== after.generation ||
      before.lifecycle !== after.lifecycle
    )
      return false
  }
  for (let index = 0; index < waitingCount; index += 1) {
    const before = cached.inputs.waiting[index]!
    const { runtimeSessionId, pendingApprovals, pendingQuestion } = waiting[index]!
    const approval = pendingApprovals?.[0]
    if (
      before.runtimeSessionId !== runtimeSessionId ||
      before.hasApproval !== Boolean(approval) ||
      before.approvalPrompt !== approval?.prompt ||
      before.hasQuestion !== Boolean(pendingQuestion) ||
      before.questionPrompt !== pendingQuestion?.prompt
    )
      return false
  }
  return true
}

/** The machines each workspace last listed, so a list that fails once does not empty the page. */
const lastListed = new Map<string, readonly AccountPeerMachine[]>()

const links = new Map<string, Promise<AccountPeerLink>>()

/** The relay route to one workspace's machines, sealed by this browser's approved session. */
export function peerLink(workspaceId: string): Promise<AccountPeerLink> {
  let link = links.get(workspaceId)
  if (!link) {
    link = Promise.all([import('@adea-ai/workspace-ui/machine-relay'), accountSettled()]).then(
      ([{ createAccountPeerLink }]) =>
        createAccountPeerLink({ client: remoteClient(), workspaceId })
    )
    links.set(workspaceId, link)
    link.catch(() => links.delete(workspaceId))
  }
  return link
}

/** A Dev request's value, or a thrown error in words (the machine's own refusal, when it gave one). */
export async function askRemote<T>(
  link: AccountPeerLink,
  machine: Pick<AccountPeerMachine, 'machineId' | 'name'>,
  request: PeerDevRequest
): Promise<T> {
  const answer: PeerDevAnswer = await link.send(machine.machineId, request)
  const { unwrapPeerAnswer } = await peerDevAnswerModule()
  try {
    return unwrapPeerAnswer(answer, request.operation, machine.name) as T
  } catch (error) {
    const message =
      error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : `${machine.name} refused the request`
    const { isPeerSessionReview } = await peerDevModule()
    // An ADEA from before these operations refuses the whole request as malformed.
    if (isPeerSessionReview(request.operation) && message.includes('PEER_DEV_INVALID'))
      throw new RemoteDevError(`Update ADEA on ${machine.name} to do this from here.`, {
        code: 'capability_unavailable',
      })
    throw new RemoteDevError(message.replace('this computer', 'this device'), error)
  }
}

/** Every record of one of a machine's lists that is not archived, page after page. */
export async function askAll<T>(
  link: AccountPeerLink,
  machine: Pick<AccountPeerMachine, 'machineId' | 'name'>,
  operation: 'dev.session.list' | 'dev.worktree.list'
): Promise<readonly T[]> {
  const items: T[] = []
  let cursor: string | undefined
  for (let page = 0; page < LIST_PAGES; page += 1) {
    const read = await askRemote<{ items: readonly T[]; nextCursor?: string }>(link, machine, {
      v: 1,
      operation,
      body: { archived: false, limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) },
    })
    const pageItems = read.items
    const pageCount = pageItems.length
    for (let index = 0; index < pageCount; index += 1) items.push(pageItems[index]!)
    cursor = read.nextCursor
    if (!cursor) break
  }
  return items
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

type WaitingRun = Pick<HarnessRun, 'runtimeSessionId' | 'pendingApprovals' | 'pendingQuestion'>

const SESSION_ORDER: Record<RemoteDevSession['lifecycle'], number> = {
  active: 0,
  preparing: 1,
  ready: 2,
  disconnected: 3,
  failed: 4,
  completed: 5,
  cancelled: 6,
}

const compareSessions = (left: RemoteDevSession, right: RemoteDevSession) =>
  Number(Boolean(right.need)) - Number(Boolean(left.need)) ||
  SESSION_ORDER[left.lifecycle] - SESSION_ORDER[right.lifecycle] ||
  left.title.localeCompare(right.title)

/** One session as the page shows it, from the machine's own records. */
export function remoteDevSessions(
  sessions: readonly LocalRuntimeSession[],
  terminals: readonly TerminalRecord[],
  worktrees: readonly Pick<Worktree, 'id' | 'title' | 'branchRef' | 'headRef'>[] = [],
  waiting: readonly WaitingRun[] = []
): RemoteDevSession[] {
  const byId = new Map<string, TerminalRecord>()
  const bySession = new Map<string, TerminalRecord>()
  const terminalCount = terminals.length
  for (let index = 0; index < terminalCount; index += 1) {
    const terminal = terminals[index]!
    byId.set(terminal.id, terminal)
    const runtimeSessionId = terminal.runtimeSessionId
    if (terminal.state !== 'exited' && !bySession.has(runtimeSessionId))
      bySession.set(runtimeSessionId, terminal)
  }
  const trees = new Map<string, Pick<Worktree, 'id' | 'title' | 'branchRef' | 'headRef'>>()
  const worktreeCount = worktrees.length
  for (let index = 0; index < worktreeCount; index += 1) {
    const tree = worktrees[index]!
    trees.set(tree.id, tree)
  }
  // What a session's harness asked the machine itself; its terminal may say nothing about it.
  const asks = new Map<string, Readonly<{ need: RemoteDevNeed; message: string }>>()
  const waitingCount = waiting.length
  for (let index = 0; index < waitingCount; index += 1) {
    const { runtimeSessionId, pendingApprovals, pendingQuestion } = waiting[index]!
    const approval = pendingApprovals?.[0]
    if (approval) asks.set(runtimeSessionId, { need: 'permission', message: approval.prompt })
    else if (pendingQuestion && !asks.has(runtimeSessionId))
      asks.set(runtimeSessionId, { need: 'question', message: pendingQuestion.prompt })
  }
  const rows: RemoteDevSession[] = []
  const sessionCount = sessions.length
  for (let index = 0; index < sessionCount; index += 1) {
    const session = sessions[index]!
    if (session.archived) continue
    const sessionId = session.id
    const terminalId = session.terminalId
    const terminal = (terminalId ? byId.get(terminalId) : undefined) ?? bySession.get(sessionId)
    const tree = trees.get(session.worktreeId)
    const status = terminal?.agentStatus
    const statusState = status?.state
    const branch = session.branch ?? shortRef(tree?.branchRef ?? tree?.headRef)
    const asked = asks.get(sessionId)
    const need: RemoteDevNeed | undefined =
      asked?.need ?? (statusState === 'blocked' ? (status?.kind ?? 'blocked') : undefined)
    const needMessage = asked?.message ?? status?.message
    rows.push({
      id: sessionId,
      title: session.displayName || tree?.title || branch || 'Session',
      projectId: session.projectId,
      repoId: session.repoId,
      worktreeId: session.worktreeId,
      ...(status?.app ? { app: status.app } : {}),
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
      working: statusState === 'working',
      ...(need ? { need } : {}),
      ...(need && needMessage ? { needMessage } : {}),
    })
  }
  rows.sort(compareSessions)
  return rows
}

const SHORT_REF_PREFIX = 'refs/heads/'
const shortRef = (ref?: string) =>
  ref?.startsWith(SHORT_REF_PREFIX) ? ref.slice(SHORT_REF_PREFIX.length) : ref

/** A machine that could not be asked, with the sessions it last answered with. */
function unread(workspaceId: string, machine: AccountPeerMachine): RemoteDevMachine {
  const cached = lastRead.get(`${workspaceId}:${machine.machineId}`)
  return {
    machineId: machine.machineId,
    name: machine.name,
    state: machine.state,
    sessions: cached?.sessions ?? [],
    ...(cached ? { readAt: cached.at } : {}),
    unavailable: `${machine.name} cannot be reached`,
  }
}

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
    const { parsePeerHello } = await peerDevModule()
    const hello = parsePeerHello(
      await askRemote(link, machine, { v: 1, operation: 'peer.hello', body: {} })
    )
    // One lost list says nothing about what runs there: without it, an open terminal would read as
    // ended and close under the person typing in it.
    const [sessions, terminals, worktrees, waiting] = await Promise.all([
      askAll<LocalRuntimeSession>(link, machine, 'dev.session.list'),
      askRemote<{ items: readonly TerminalRecord[] }>(link, machine, {
        v: 1,
        operation: 'dev.terminal.list',
        body: { limit: LIST_LIMIT },
      }).then(
        (read) => read.items,
        (error: unknown) => {
          if (cached) return cached.terminals
          throw error
        }
      ),
      askAll<Worktree>(link, machine, 'dev.worktree.list').catch(
        (): readonly Worktree[] => cached?.worktrees ?? []
      ),
      askRemote<{ items: readonly HarnessRun[] }>(link, machine, {
        v: 1,
        operation: 'dev.harness.runs',
        body: { state: 'awaiting_approval', limit: LIST_LIMIT },
      }).then(
        (read) => read.items,
        (): readonly HarnessRun[] => []
      ),
    ])
    const reusable =
      cached !== undefined && sameProjectionInputs(cached, sessions, terminals, worktrees, waiting)
    const rows = reusable
      ? cached.sessions
      : remoteDevSessions(sessions, terminals, worktrees, waiting)
    const at = now()
    lastRead.set(key, {
      at,
      sessions: rows,
      terminals,
      worktrees,
      inputs: reusable ? cached.inputs : projectionInputs(sessions, waiting),
    })
    return {
      ...base,
      ...(hello
        ? {
            access: hello.access,
            modes: {
              worktree: hello.worktreeSessions === true,
              sandbox: hello.sandboxSessions === true,
            },
          }
        : {}),
      sessions: rows,
      readAt: at,
    }
  } catch (error) {
    return {
      ...base,
      ...stale,
      unavailable: error instanceof Error ? error.message : `${machine.name} cannot be reached`,
    }
  }
}

/**
 * One machine and its Dev sessions, for its own page. Undefined when the workspace does not list
 * it to this browser: it was revoked, or belongs to another account.
 */
export async function loadRemoteDevMachine(
  workspaceId: string,
  machineId: string,
  now: () => number = Date.now
): Promise<RemoteDevMachineRead> {
  const client = remoteClient()
  try {
    const workspace = (await client.listWorkspaces()).find((entry) => entry.id === workspaceId)
    if (!workspace || workspace.deletionPending) return { access: 'no_machine' }
    const access = await connectRemoteWorkspace(workspace)
    if (access !== 'connected') return { access }
    const link = await peerLink(workspaceId)
    const machine = (await link.machines()).find((entry) => entry.machineId === machineId)
    return {
      access,
      ...(machine ? { machine: await readMachine(link, workspaceId, machine, now) } : {}),
    }
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

export type RemoteDevMachineRead = Readonly<{
  access: RemoteWorkspaceAccess
  machine?: RemoteDevMachine
}>

/** The Dev sessions on every machine of every workspace this browser may reach. */
export async function loadRemoteDev(now: () => number = Date.now): Promise<{
  workspaces: readonly RemoteDevWorkspace[]
}> {
  const client = remoteClient()
  try {
    const failures: unknown[] = []
    const reads: Promise<RemoteDevWorkspace>[] = []
    const listedWorkspaces = await client.listWorkspaces()
    const workspaceCount = listedWorkspaces.length
    for (let index = 0; index < workspaceCount; index += 1) {
      const workspace = listedWorkspaces[index]!
      if (workspace.deletionPending) continue
      reads.push(
        (async (): Promise<RemoteDevWorkspace> => {
          const access = await connectRemoteWorkspace(workspace).catch(
            (error: unknown): RemoteWorkspaceAccess => {
              if (!(error instanceof ApiClientError && [403, 404].includes(error.status)))
                failures.push(error)
              return 'no_machine'
            }
          )
          let machines: RemoteDevMachine[] = []
          if (access === 'connected') {
            const link = await peerLink(workspace.id)
            const listed = await link.machines().catch(() => undefined)
            if (listed) lastListed.set(workspace.id, listed)
            machines = await Promise.all(
              listed
                ? listed.map((machine) => readMachine(link, workspace.id, machine, now))
                : (lastListed.get(workspace.id) ?? []).map((machine) =>
                    unread(workspace.id, machine)
                  )
            )
          }
          return {
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            isPersonal: workspace.isPersonal === true,
            access,
            machines,
          }
        })()
      )
    }
    const read = await Promise.all(reads)
    // No machine was found and not every workspace answered: that is not "none".
    if (
      failures.length > 0 &&
      read.every(({ access, machines }) => access !== 'needs_approval' && machines.length === 0)
    )
      throw failures[0]
    read.sort(
      (left, right) =>
        Number(right.isPersonal) - Number(left.isPersonal) ||
        left.workspaceName.localeCompare(right.workspaceName)
    )
    return { workspaces: read }
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/**
 * Interrupts the program in a session's terminal (its stop key, or the agent's own stop), as its own window's Stop does. The
 * machine checks this browser's grant and the terminal's generation: a replaced terminal or a
 * replayed request is refused there.
 */
export async function interruptRemoteSession(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  terminal: NonNullable<RemoteDevSession['terminal']>
): Promise<void> {
  const link = await peerLink(workspaceId)
  await askRemote(link, machine, {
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
  const approvals: RemoteDevApproval[] = []
  const runCount = runs.length
  for (let index = 0; index < runCount; index += 1) {
    const run = runs[index]!
    if (run.runtimeSessionId !== runtimeSessionId) continue
    const pendingApprovals = run.pendingApprovals ?? []
    const pendingCount = pendingApprovals.length
    for (let pendingIndex = 0; pendingIndex < pendingCount; pendingIndex += 1) {
      const pending = pendingApprovals[pendingIndex]!
      approvals.push({
        harnessRunId: run.id,
        requestId: pending.requestId,
        generation: pending.generation,
        prompt: pending.prompt,
        effectDigest: pending.effectDigest,
        requestedAt: pending.requestedAt,
      })
    }
  }
  approvals.sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))
  return approvals
}

/** Reads the permission prompts the session's harness waits on there. */
export async function readRemoteApprovals(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  session: Pick<RemoteDevSession, 'id'>
): Promise<readonly RemoteDevApproval[]> {
  const link = await peerLink(workspaceId)
  const page = await askRemote<{ items: readonly HarnessRun[] }>(link, machine, {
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
  await askRemote(link, machine, {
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

/** The prompt a conversation's `approval.requested` event holds, or undefined when it takes no answer. */
export function remoteApprovalOf(event: RuntimeEvent): RemoteDevApproval | undefined {
  if (event.kind !== 'approval.requested' || event.harnessRunId === undefined) return undefined
  // The transcript offers an answer only for a payload it decoded and the machine marked answerable.
  const payload = event.payload as RuntimeApprovalRequest
  if (payload.effectDigest === undefined) return undefined
  return {
    harnessRunId: event.harnessRunId,
    requestId: payload.requestId,
    generation: event.generation,
    prompt: payload.prompt,
    effectDigest: payload.effectDigest,
    requestedAt: event.occurredAt,
  }
}

/** Answers the question a conversation's `question.requested` event holds, on the terms of an approval. */
export async function answerRemoteQuestion(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  event: Pick<RuntimeEvent, 'runtimeSessionId' | 'harnessRunId' | 'generation'>,
  questionRequestId: string,
  answers: readonly RuntimeQuestionAnswer[]
): Promise<void> {
  const link = await peerLink(workspaceId)
  await askRemote(link, machine, {
    v: 1,
    operation: 'dev.session.answerHarnessQuestion',
    body: {
      runtimeSessionId: event.runtimeSessionId,
      expectedGeneration: event.generation,
      harnessRunId: event.harnessRunId,
      questionRequestId,
      answers,
    },
    resource: {
      kind: 'runtime_session',
      id: event.runtimeSessionId,
      generation: event.generation,
    },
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
  const snapshot = await askRemote<FollowUpQueueSnapshot>(link, machine, {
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
  /** The project it belongs to, by its folder's name. */
  label: string
  branch?: string
  headSha?: string
  /** The project's own folder, not a worktree made from it. */
  primary: boolean
}>

const START_LIFECYCLES: ReadonlySet<Worktree['lifecycle']> = new Set(['ready', 'conflicted'])

/** The last path component, without splitting and filtering the whole path. */
function lastPathSegment(path: string): string | undefined {
  let end = path.length
  while (end > 0) {
    const code = path.charCodeAt(end - 1)
    if (code !== 47 && code !== 92) break
    end -= 1
  }
  if (end === 0) return undefined
  let start = end - 1
  while (start > 0) {
    const code = path.charCodeAt(start - 1)
    if (code === 47 || code === 92) break
    start -= 1
  }
  return path.slice(start, end)
}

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
    | 'headSha'
    | 'kind'
    | 'archived'
    | 'lifecycle'
  >[]
): RemoteDevCheckout[] {
  const checkouts: RemoteDevCheckout[] = []
  const worktreeCount = worktrees.length
  for (let index = 0; index < worktreeCount; index += 1) {
    const tree = worktrees[index]!
    if (tree.archived || !START_LIFECYCLES.has(tree.lifecycle)) continue
    const branch = shortRef(tree.branchRef ?? tree.headRef)
    const folder = lastPathSegment(tree.canonicalRoot)
    checkouts.push({
      worktreeId: tree.id,
      projectId: tree.projectId,
      repoId: tree.repoId,
      label: tree.title || folder || branch || 'Checkout',
      ...(branch ? { branch } : {}),
      ...(tree.headSha ? { headSha: tree.headSha } : {}),
      primary: tree.kind === 'primary',
    })
  }
  checkouts.sort(
    (left, right) =>
      Number(right.primary) - Number(left.primary) || left.label.localeCompare(right.label)
  )
  return checkouts
}

/** Reads the checkouts a new session can start in on one machine. */
export async function readRemoteCheckouts(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>
): Promise<readonly RemoteDevCheckout[]> {
  const link = await peerLink(workspaceId)
  return remoteDevCheckouts(await askAll<Worktree>(link, machine, 'dev.worktree.list'))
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

/** What runs in a new session: the machine's default agent, one of its harnesses, or its shell. */
export type RemoteStartAgent = 'default' | 'shell' | Readonly<{ installationId: string }>

export type RemoteStart = Readonly<{
  checkout: RemoteDevCheckout
  agent?: RemoteStartAgent
  /** Work in a new worktree of the checkout's repository instead of in the checkout itself. */
  newWorktree?: boolean
  prompt?: string
  /** The same for a start tried again after a lost answer: the machine then makes one session. */
  requestKey: string
  /** The machine refused what runs in it and the session was taken back: `requestKey` is spent. */
  onTakenBack?: () => void
}>

/** The terminal a session opens with until the phone's own size reaches it. */
const START_SIZE = { cols: 80, rows: 24 } as const

/** A new worktree of the checkout's repository, made and proven ready by the machine. */
async function createRemoteWorktree(
  link: AccountPeerLink,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  checkout: RemoteDevCheckout,
  requestKey: string
): Promise<string> {
  const baseRef = checkout.branch ?? checkout.headSha
  if (!baseRef || !checkout.headSha)
    throw new RemoteDevError('A worktree needs a Git checkout with a first commit.')
  const { worktree } = await askRemote<{ worktree: Worktree }>(link, machine, {
    v: 1,
    operation: 'dev.worktree.create',
    body: {
      projectId: checkout.projectId,
      repoId: checkout.repoId,
      baseRef,
      branchName: `adea/session-${requestKey}`,
    },
    idempotencyKey: `${requestKey}:worktree`,
  })
  if (
    worktree.kind !== 'managed' ||
    worktree.lifecycle !== 'ready' ||
    worktree.id === checkout.worktreeId ||
    worktree.repoId !== checkout.repoId ||
    worktree.projectId !== checkout.projectId
  )
    throw new RemoteDevError(`${machine.name} did not make a ready worktree.`)
  return worktree.id
}

/** Refusals that leave open whether the machine did the work: nothing is taken back after one. */
const UNSETTLED = new Set([
  'already_completed',
  'corrupt_state',
  'delivery_ambiguous',
  'remote_unavailable',
  'timeout',
  'unavailable',
])

/**
 * Takes back a session whose agent or shell the machine refused to start, so a try leaves no empty
 * session there. One in a worktree that was there before is removed only while another session uses
 * that worktree: deleting its last session would remove the worktree too.
 */
async function discardRefusedSession(
  link: AccountPeerLink,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  start: RemoteStart,
  session: Pick<RuntimeSession, 'id' | 'generation' | 'worktreeId'>
): Promise<void> {
  if (!start.newWorktree && !start.checkout.primary) {
    const listed = await askAll<LocalRuntimeSession>(link, machine, 'dev.session.list')
    if (!listed.some((one) => one.id !== session.id && one.worktreeId === session.worktreeId))
      return
  }
  for (const operation of ['dev.session.archive', 'dev.session.delete'] as const) {
    await askRemote(link, machine, {
      v: 1,
      operation,
      body: { runtimeSessionId: session.id, expectedGeneration: session.generation },
      resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
    })
    start.onTakenBack?.()
  }
}

/**
 * Starts a session on the machine in a checkout or a new worktree, and what runs in it: an agent
 * in a terminal, with the first prompt when one was written, or a plain shell. Each step is the
 * machine's own operation, checked there against this browser's grant; the launch names the
 * generation the create answered with. A refused launch takes its session back.
 */
export async function startRemoteSession(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>,
  start: RemoteStart
): Promise<Readonly<{ runtimeSessionId: string }>> {
  const link = await peerLink(workspaceId)
  const { checkout } = start
  const wanted = start.agent ?? 'default'
  const agent = wanted === 'shell' ? undefined : await launchAgent(workspaceId)
  const worktreeId = start.newWorktree
    ? await createRemoteWorktree(link, machine, checkout, start.requestKey)
    : checkout.worktreeId
  const created = await askRemote<RuntimeSession>(link, machine, {
    v: 1,
    operation: 'dev.session.create',
    body: {
      projectId: checkout.projectId,
      repoId: checkout.repoId,
      worktreeId,
      ...(start.newWorktree ? { executionMode: 'worktree' } : {}),
    },
    idempotencyKey: `${start.requestKey}:session`,
  })
  // An earlier try made this session and started what runs in it; only its answer was lost.
  if (created.lifecycle !== 'preparing') return { runtimeSessionId: created.id }
  const launch = (request: PeerDevRequest) =>
    askRemote(link, machine, request).catch(async (error: unknown) => {
      if (error instanceof RemoteDevError && error.code && !UNSETTLED.has(error.code))
        await discardRefusedSession(link, machine, start, created).catch(() => undefined)
      throw error
    })
  if (!agent) {
    await launch({
      v: 1,
      operation: 'dev.terminal.create',
      body: { runtimeSessionId: created.id, worktreeId, ...START_SIZE },
    })
    return { runtimeSessionId: created.id }
  }
  const text = start.prompt?.trim()
  await launch({
    v: 1,
    operation:
      typeof wanted === 'object' ? 'dev.session.launchHarness' : 'dev.session.launchDefault',
    body: {
      runtimeSessionId: created.id,
      expectedGeneration: created.generation,
      ...(typeof wanted === 'object' ? { harnessInstallationId: wanted.installationId } : {}),
      agentProfileId: agent.profileId,
      agentProfileVersion: agent.profileVersion,
      ...(text ? { initialPrompt: text } : {}),
      attachTerminal: true,
    },
    resource: { kind: 'runtime_session', id: created.id, generation: created.generation },
  })
  return { runtimeSessionId: created.id }
}

/** One agent a machine can start, as its own inventory lists it. */
export type RemoteDevAgent = Readonly<{
  installationId: string
  family: string
  name: string
  version?: string
  /** Why it cannot start now, in the machine's words. */
  blocked?: string
}>

/** The agents installed on a machine, ready ones first. */
export async function readRemoteAgents(
  workspaceId: string,
  machine: Pick<RemoteDevMachine, 'machineId' | 'name'>
): Promise<readonly RemoteDevAgent[]> {
  const link = await peerLink(workspaceId)
  const { items } = await askRemote<RuntimeConnectionInventorySnapshot>(link, machine, {
    v: 1,
    operation: 'dev.harness.inventory',
    body: {},
  })
  return remoteDevAgents(items)
}

export function remoteDevAgents(
  items: readonly Pick<
    RuntimeConnectionInventorySnapshot['items'][number],
    'id' | 'family' | 'displayName' | 'version' | 'health' | 'eligibility'
  >[]
): RemoteDevAgent[] {
  const agents: RemoteDevAgent[] = []
  const itemCount = items.length
  for (let index = 0; index < itemCount; index += 1) {
    const item = items[index]!
    // A machine checks an agent it has only found on disk when it starts it, so that one is offered.
    const startable =
      item.eligibility.eligible ||
      (item.health !== 'unhealthy' &&
        item.eligibility.blockers.length > 0 &&
        item.eligibility.blockers.every((blocker) => blocker.code === 'unavailable'))
    const blocked = startable
      ? undefined
      : (item.eligibility.blockers[0]?.message ?? 'Not ready on this machine')
    agents.push({
      installationId: item.id,
      family: item.family,
      name: item.displayName,
      ...(item.version ? { version: item.version } : {}),
      ...(blocked ? { blocked } : {}),
    })
  }
  agents.sort(
    (left, right) =>
      Number(Boolean(left.blocked)) - Number(Boolean(right.blocked)) ||
      left.name.localeCompare(right.name)
  )
  return agents
}
