import type { Project, RuntimeEvent, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import type { PasteBlock } from '@adea-ai/ui/components/conversation/paste-tokens'

export type ChatDraftValue = Readonly<{
  text: string
  blocks: readonly PasteBlock[]
}>

export type ChatConversationStatus = RuntimeSession['lifecycle'] | 'stale_generation'

export type ChatRetentionTruth = Readonly<{
  maxEvents: number
  oldestSequence?: string
  newestSequence?: string
  complete: boolean
  reason?: 'retention' | 'sequence_gap' | 'checkpoint_required'
}>

export type ChatConversation = Readonly<{
  /** The canonical identity. Chat never creates a second conversation ID. */
  runtimeSessionId: string
  scope: Scope
  projectId: string
  repoId: string
  worktreeId: string
  title: string
  status: ChatConversationStatus
  archived: boolean
  projection: RuntimeSession['projection']
  generation: number
  version: number
  activeHarnessRunId?: string
  /** Cloud task id when the session was created for task-scoped work; the
   *  canonical link a lead-aware surface uses to resolve the task's lead
   *  channel. Absent for ordinary direct sessions. */
  taskId?: string
  /** How the session runs, when the host recorded it. */
  executionMode?: RuntimeSession['executionMode']
  draft: string
  draftBlocks: readonly PasteBlock[]
  events: readonly RuntimeEvent[]
  retention: ChatRetentionTruth
}>

export type ChatProjectProjection = Readonly<{
  /** The cloud project id the local binding is keyed by. */
  id: string
  /** Display label: the host-supplied cloud name, or the short project id. */
  name: string
  conversationIds: readonly string[]
}>

export type ChatConversationProjection = Readonly<{
  scope: Scope
  projects: readonly ChatProjectProjection[]
  conversations: readonly ChatConversation[]
}>

export type ConversationRegistryInput = Readonly<{
  scope: Scope
  projects: readonly Project[]
  /** Cloud project names keyed by project id; the register stores none. */
  projectNames?: ReadonlyMap<string, string>
  sessions: readonly RuntimeSession[]
  events?: ReadonlyMap<string, readonly RuntimeEvent[]>
  drafts?: ReadonlyMap<string, string | ChatDraftValue>
}>

export type ChatUserInput = Readonly<{
  runtimeSessionId: string
  generation: number
  source: 'chat_user'
  text: string
  sentAt: string
}>

export type ChatInputTransport = (input: ChatUserInput) => void | Promise<void>

export type ConversationCreateInput = Readonly<{
  projectId: string
  repoId: string
  worktreeId: string
  taskId?: string
  agentProfileId?: string
  agentProfileVersion?: number
  harnessInstallationId?: string
  modelId?: string
  /**
   * No model is named, and none should be: the harness starts on its own default. Without it, a
   * launch that names no model takes `initialModel` (the workspace's stored default).
   */
  harnessDefaultModel?: boolean
  /** The reasoning level, for a harness that takes one. The host refuses one it does not. */
  effort?: string
  initialPrompt?: string
  attachTerminal?: boolean
  idempotencyKey?: string
}>

/** Starting an agent in an existing session: the profile it runs as and what it launches with. */
export type ConversationLaunchInput = Readonly<{
  agentProfileId: string
  agentProfileVersion: number
  harnessInstallationId?: string
  modelId?: string
  /**
   * No model is named, and none should be: the harness starts on its own default. Without it, a
   * launch that names no model takes `initialModel` (the workspace's stored default).
   */
  harnessDefaultModel?: boolean
  effort?: string
  initialPrompt?: string
  attachTerminal?: boolean
  /**
   * An ended run of this session whose conversation the new run reopens, in a terminal or in chat
   * (`attachTerminal`). Needs `harnessInstallationId`: the conversation reopens in the same harness.
   */
  resumeFromHarnessRunId?: string
  /**
   * The isolated provider account (Settings › Machines › Providers › Accounts) the harness runs
   * under, in a terminal only. Absent: the machine's own sign-in.
   */
  providerProfileId?: string
  idempotencyKey?: string
}>

/**
 * Where a NEW launched conversation gets its model when the caller names none. `blocked` stops the
 * create before any session exists; nothing substitutes another model for it.
 */
export type InitialConversationModel =
  | Readonly<{ kind: 'model'; modelId: string }>
  | Readonly<{ kind: 'harness_default' }>
  | Readonly<{ kind: 'blocked'; message: string }>

export type ConversationModelOptions = Readonly<{
  /** Consulted once per create request that launches a harness with no explicit `modelId`. */
  initialModel?: () => InitialConversationModel | Promise<InitialConversationModel>
  sendInput?: ChatInputTransport
  now?: () => Date
  randomId?: () => string
  /** Cloud project names keyed by project id, read at each projection. */
  projectNames?: () => ReadonlyMap<string, string> | undefined
  /** How long `handoffToTerminal` waits for the run to end, and how often it asks. */
  handoffWait?: Readonly<{ timeoutMs?: number; intervalMs?: number }>
}>
