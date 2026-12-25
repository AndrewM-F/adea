// The machine at the other end of Octy's Machines and Dev session pages, simulated in the page.
// machines-and-sessions.spec.ts serves it in place of workspace-ui's machine-relay.ts, so what
// runs is the app's own pages and session libraries, and what is not proven here is the sealed relay.
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

export type SimulatedPeer = {
  /** Every request the pages sent, in order. */
  asked: PeerDevRequest[]
  /** Text typed into the terminal, as the program received it. */
  typed: string
  access: 'full' | 'view'
  /** The next this many terminal reads fail, as a dropped connection does. */
  dropReads: number
  /** The machine answers nothing. */
  offline: boolean
  /** The terminal's generation there; a program started again has a new one. */
  generation: number
  /** The code the workspace's keyring answers with. */
  keyringCode: string
  /** Prompts still waiting, by request id. */
  waiting: string[]
}

declare global {
  interface Window {
    simulatedPeer: SimulatedPeer
  }
}

const WORKSPACE = '6f1c2b8e-1d2a-4c3b-9a8d-7e6f5a4b3c2d'
const STUDIO = '11111111-1111-4111-8111-111111111111'
const OMARCHY = '22222222-2222-4222-8222-222222222222'

window.simulatedPeer = {
  asked: [],
  typed: '',
  access: 'full',
  dropReads: 0,
  offline: false,
  generation: 3,
  keyringCode: 'AAAA-BBBB-CCCC-DDDD',
  waiting: ['ask-1'],
  ...(JSON.parse(sessionStorage.getItem('simulatedPeer') ?? '{}') as Partial<SimulatedPeer>),
}
const peer = window.simulatedPeer

const scope = { accountId: WORKSPACE, workspaceId: WORKSPACE, runtimeNodeId: STUDIO }
const encoder = new TextEncoder()
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const output = encoder.encode('> Fix the login redirect\r\nRunning the tests\r\n')
const digest = `sha256:${'a'.repeat(64)}`

const session = (id: string, worktreeId: string, displayName: string) => ({
  id,
  scope,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId,
  displayName,
  lifecycle: 'active',
  archived: false,
  projection: 'terminal_fallback',
  generation: 1,
  version: 1,
  terminalId: `terminal-${id}`,
})
const terminal = (id: string, agentStatus: unknown) => ({
  id: `terminal-${id}`,
  scope,
  runtimeSessionId: id,
  worktreeId: 'worktree-1',
  state: 'running',
  health: 'healthy',
  lastSeq: '1',
  generation: peer.generation,
  agentStatus,
})
const path = (relativePath: string) => ({
  worktreeId: 'worktree-1',
  rootIdentity: { mtimeNs: '1', size: '1' },
  relativePath,
})

class Refused {
  constructor(readonly code: string) {}
}

/** One event of a session's stored conversation. */
const said = (seq: number, kind: string, payload: object) => ({
  schemaVersion: 1,
  eventId: `event-${seq}`,
  runtimeSessionId: 'session-1',
  harnessRunId: 'run-1',
  generation: 1,
  seq: String(seq),
  occurredAt: '2026-12-25T00:00:00.000Z',
  receivedAt: '2026-12-25T00:00:00.000Z',
  source: 'native',
  sourceEventId: `source-${seq}`,
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind,
  payload,
})

function answer({ operation, body }: PeerDevRequest): unknown {
  switch (operation) {
    case 'peer.hello':
      return {
        scope,
        label: 'Studio',
        access: peer.access,
        worktreeSessions: true,
        sandboxSessions: false,
      }
    case 'dev.session.list':
      return {
        items: [
          session('session-1', 'worktree-1', 'Fix the login redirect'),
          session('session-2', 'worktree-1', 'Add offline drafts'),
        ],
      }
    case 'dev.terminal.list':
      return {
        items: [
          terminal('session-1', { state: 'working', app: 'claude' }),
          terminal(
            'session-2',
            peer.waiting.length > 0
              ? { state: 'blocked', kind: 'permission', app: 'codex' }
              : { state: 'working', app: 'codex' }
          ),
        ],
      }
    case 'dev.worktree.list':
      return {
        items: [
          {
            id: 'worktree-1',
            projectId: 'project-1',
            repoId: 'repo-1',
            generation: 1,
            title: 'octy-app',
            canonicalRoot: '/work/octy-app',
            branchRef: 'refs/heads/feat/login-redirect',
            headSha: 'a'.repeat(40),
            kind: 'primary',
            lifecycle: 'ready',
            archived: false,
          },
        ],
      }
    case 'dev.harness.inventory':
      return { items: [] }
    case 'peer.terminal.read': {
      if (peer.dropReads > 0) {
        peer.dropReads -= 1
        throw new Error('The connection dropped.')
      }
      if (body.generation !== peer.generation) throw new Refused('stale_generation')
      const from = Number(body.fromSequence)
      const chunk = {
        sequence: String(from),
        nextSequence: String(output.length),
        data: base64(output.subarray(from)),
      }
      return from < output.length
        ? chunk
        : new Promise((resolve) => setTimeout(() => resolve(chunk), 400))
    }
    case 'peer.terminal.write': {
      const text = atob(String(body.data))
      peer.typed += text
      return { written: text.length }
    }
    case 'dev.terminal.resize':
      return {}
    case 'dev.harness.runs':
      return {
        items:
          body.runtimeSessionId === 'session-2' && peer.waiting.length > 0
            ? [
                {
                  id: 'run-2',
                  runtimeSessionId: 'session-2',
                  pendingApprovals: peer.waiting.map((requestId) => ({
                    requestId,
                    generation: 1,
                    prompt: 'Run the unit tests',
                    effectDigest: digest,
                    requestedAt: '2026-12-25T00:00:00.000Z',
                  })),
                },
              ]
            : [],
      }
    case 'dev.session.followUps':
      return {
        runtimeSessionId: body.runtimeSessionId,
        generation: body.expectedGeneration,
        version: 1,
        items: [],
      }
    case 'dev.session.history':
      return {
        runtimeSessionId: body.runtimeSessionId,
        generation: 1,
        beforeSequence: '3',
        retainedFromSequence: '1',
        retainedThroughSequence: '2',
        historyStart: 'generation_start',
        items: [
          said(1, 'turn.user_input', { messageId: 'm1', text: 'Fix the login redirect' }),
          said(2, 'turn.assistant_message', {
            messageId: 'm2',
            supersedes: 'deltas',
            text: 'It now keeps only paths on this site.',
          }),
        ],
      }
    case 'dev.session.answerHarnessApproval': {
      const asked = String(body.approvalRequestId)
      if (!peer.waiting.includes(asked)) throw new Refused('already_completed')
      peer.waiting = peer.waiting.filter((id) => id !== asked)
      return {}
    }
    case 'dev.git.status':
      return {
        headSha: 'a'.repeat(40),
        headRef: 'refs/heads/feat/login-redirect',
        indexSha: 'index',
        entries: [{ path: path('src/redirect.ts'), staged: '.', unstaged: 'M', untracked: false }],
      }
    case 'dev.git.diff':
      return {
        items:
          body.mode === 'worktree'
            ? [
                {
                  path: path('src/redirect.ts'),
                  oldStart: 1,
                  oldLines: 1,
                  newStart: 1,
                  newLines: 1,
                  lines: [
                    { kind: 'delete', text: 'return next' },
                    { kind: 'add', text: 'return onlyThisSite(next)' },
                  ],
                },
              ]
            : [],
      }
    default:
      throw new Refused('unsupported_capability')
  }
}

export async function createAccountPeerLink() {
  return {
    machines: async () => [
      {
        machineId: `account:${STUDIO}`,
        name: 'Studio',
        state: peer.offline ? 'offline' : 'online',
      },
      { machineId: `account:${OMARCHY}`, name: 'omarchy', state: 'offline' },
    ],
    send: async (_machineId: string, request: PeerDevRequest) => {
      peer.asked.push(request)
      try {
        const value = await answer(request)
        const own = request.operation.startsWith('peer.')
        return { kind: 'answered', status: 200, body: own ? value : { ok: true, value } }
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        return {
          kind: 'answered',
          status: 409,
          body: { code: error.code, retryable: false, message: `Refused: ${error.code}` },
        }
      }
    },
  }
}

export async function connectMachine() {
  return { machines: [], historyOpens: true, choice: { machine: {} } }
}

/** A keyring this browser has not trusted yet, which answers with the code the test sets. */
export async function machineRelaySession() {
  return {
    identity: async () => ({ fingerprint: '7QXK-2M4N-8RTW-C0DE' }),
    workspaceCode: async () => null,
    requestApproval: async () => undefined,
    approval: async () => ({
      state: 'confirm_primary',
      primaryFingerprint: peer.keyringCode,
      keyring: {},
    }),
    trustPrimary: async () => {
      sessionStorage.setItem('trusted', peer.keyringCode)
    },
  }
}
