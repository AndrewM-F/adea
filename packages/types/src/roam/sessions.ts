// The sessions of a workspace in Roam: what the app reads and does. The bridge's
// `ops/sessions.ts` answers it. Nothing here is kept in Adea.
import type { RoamCallOp, RoamWatchOp } from './core'

export type RoamThinking = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type RoamModelChoice = { provider: string; model: string; thinking: RoamThinking }
export type RoamLocation = { machine: string; folder: string }
export type RoamStartAt =
  | { kind: 'folder'; machine: string; folder: string }
  /** A new empty folder that Roam makes for the session. */
  | { kind: 'scratch'; machine: string }
export type RoamCreateSession = {
  /** Without a name the first message names the session. */
  name?: string
  parent?: string
  model?: RoamModelChoice
  location?: RoamStartAt
  shared?: boolean
}
export type RoamAsk = {
  /** The session to ask, by id or by its exact name in this workspace. */
  session: { id: string } | { name: string }
  conversation?: string
  text: string
  /** Chosen once per message and repeated on a retry: Roam takes each id once. */
  requestId: string
  /** What cancelling does to the work itself; `stop` when left out. */
  onCancel?: 'stop' | 'leave'
}

/** Where an asked message stands. The last three end the watch. */
export type RoamAskState =
  /** Taken, and waiting for the run under way to end. */
  | { state: 'queued' }
  | { state: 'working' }
  /** `entry` is the answer's place in the transcript. */
  | { state: 'answered'; text: string; entry: number }
  /** Stopped or taken back before an answer. */
  | { state: 'stopped' }
  /** `reason` is a short code, such as `no_model`. */
  | { state: 'failed'; reason: string }

export type RoamSessionStatus = 'failed' | 'working' | 'unread' | 'idle'
export type RoamSessionRow = {
  id: string
  name: string
  parent: string
  /** The places above it, outermost first, that the person can see. */
  path: { id: string; name: string }[]
  role: 'admin' | 'editor' | 'participant' | 'viewer'
  status: RoamSessionStatus
  /** Why the newest run failed: a short code, never its text. */
  reason?: string
  /** The conversation the session opens on. */
  main: string
  /** How many of its conversations work now. */
  busy: number
  /** When its newest final answer came; pass it to `sessions.markRead`. */
  answeredAt: number
  touchedAt: number
  madeAt: number
}
export type RoamSessionList = { sessions: RoamSessionRow[] }
export type RoamArchivedSessions = {
  sessions: { id: string; name: string; parent: string; archivedAt: number }[]
}
export type RoamCreatedSession = { session: string; conversation: string }
export type RoamAgentRow = {
  conversation: string
  name: string
  model: RoamModelChoice | null
  location: RoamLocation | null
  run: 'busy' | 'failed' | 'stopped' | 'idle'
  reason?: string
  lastActivityAt: number
  /** Started from a copy of the main conversation. */
  forked: boolean
}
export type RoamSessionAgent = {
  main: string
  model: RoamModelChoice | null
  location: RoamLocation | null
  subagents: RoamAgentRow[]
  archivedSubagents: RoamAgentRow[]
  may: { send: boolean; stop: boolean; configure: boolean; archive: boolean }
}
export type RoamPresence = { count: number; first: { id: string; name: string }[] }
export type RoamConversationChoice = {
  model: RoamModelChoice | null
  name: string | null
  archived: boolean
}
export type RoamModelRow = { id: string; name: string; reasoning: boolean; contextWindow: number }
export type RoamModels = {
  /** False while Roam still reads its providers. */
  complete: boolean
  providers: {
    id: string
    name: string
    /** Set when the workspace pays for this one. Every other one is on the person's own account. */
    paidBy?: 'workspace'
    available: boolean
    models: RoamModelRow[]
  }[]
}
export type RoamMachines = {
  machines: {
    id: string
    name: string
    access: 'use' | 'read' | 'none'
    agentsWork: boolean
    ready: boolean
  }[]
}
export type RoamFolders = { folder: string; folders: string[]; partial: boolean }

type Session = { session: string }
type Conversation = { session: string; conversation: string }
type Nothing = Readonly<Record<string, never>>
type Done = { output: void }

export interface RoamSessionOps {
  'sessions.list': RoamWatchOp & { input: Nothing; event: RoamSessionList }
  'sessions.create': RoamCallOp & { input: RoamCreateSession; output: RoamCreatedSession }
  'sessions.rename': RoamCallOp & { input: Session & { name: string } } & Done
  'sessions.archive': RoamCallOp & { input: Session } & Done
  /** For good, with the files its agents made on this device. */
  'sessions.remove': RoamCallOp & { input: Session; output: { filesRemoved: boolean } }
  /** What was left running in it is stopped. Needs the right to start a paid run. */
  'sessions.restore': RoamCallOp & { input: Session } & Done
  'sessions.archived': RoamCallOp & { input: Nothing; output: RoamArchivedSessions }
  'sessions.markRead': RoamCallOp & { input: Session & { answeredAt: number } } & Done
  'sessions.agent': RoamWatchOp & { input: Session; event: RoamSessionAgent }
  'sessions.choice': RoamWatchOp & { input: Conversation; event: RoamConversationChoice }
  'sessions.presence': RoamWatchOp & { input: Session; event: RoamPresence }
  /** Without a conversation this sets what new conversations of the session start with. */
  'sessions.setModel': RoamCallOp & {
    input: Session & { conversation?: string; model: RoamModelChoice | null }
  } & Done
  'sessions.moveLocation': RoamCallOp & {
    input: Session & { conversation?: string; location: RoamLocation }
    output: { location: RoamLocation | null }
  }
  'sessions.archiveSubagent': RoamCallOp & { input: Conversation & { archived: boolean } } & Done
  /** The models a session may use, or those a new one may. */
  'sessions.models': RoamCallOp & { input: { session?: string }; output: RoamModels }
  'sessions.machines': RoamCallOp & { input: Nothing; output: RoamMachines }
  /** The folders in `folder` (the machine's home when left out) whose names start with `prefix`. */
  'sessions.folders': RoamCallOp & {
    input: { machine: string; folder?: string; prefix?: string }
    output: RoamFolders
  }
  /** Sends one message and follows it to its answer. Can start a paid run. */
  'sessions.ask': RoamWatchOp & { input: RoamAsk; event: RoamAskState }
}
