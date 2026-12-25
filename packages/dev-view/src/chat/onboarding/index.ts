import type {
  HarnessInstallStatus,
  HarnessPreference,
  RuntimeConnectionInventorySnapshot,
  Scope,
} from '@adea-ai/types/dev-runtime'

import { buildDevCommand } from '../../browser/command'
import type { DevRuntimeService } from '../../platform'
import { ChatRuntimeError, executeChatCommand } from '../model/commands'
import type { ChatConversationModel } from '../model'

/**
 * Whether this device has a harness to run the conversation on. ADEA bundles none: with none
 * installed, first run offers the install picker (Claude Code, Codex, Pi, and more).
 */
export type FirstRunHarness = Readonly<{ state: 'checking' | 'none' | 'ready' }>
/**
 * What first run needs before the first message. Identity and model access never gate it: a guest
 * and a signed-in owner start the same way, on their own harness, and an agent profile always
 * resolves (this machine's own lead profile stands in when the workspace offers none).
 */
export type FirstRunFacts = Readonly<{
  harness: FirstRunHarness
  projectReady: boolean
  /** A project has a repository but no ready session worktree yet (e.g. just created). */
  repositoryReady?: boolean
  /** The launch was refused for want of an account session. */
  authRequired?: boolean
}>
export type FirstRunActionKind =
  | 'sign_in'
  | 'install_harness'
  | 'add_project'
  | 'new_session'
  | 'start'
export type FirstRunAction = Readonly<{ kind: FirstRunActionKind; label: string }>
export type FirstRunProjection = Readonly<{
  stage: 'sign_in' | 'harness' | 'project' | 'compose'
  heading: string
  message: string
  actions: readonly FirstRunAction[]
  busy: boolean
}>

const action = (kind: FirstRunActionKind, label: string): FirstRunAction => ({ kind, label })

/** One primary recovery action per blocking state. The typed host diagnostic is
 * deliberately reduced to safe, human-readable copy. */
export function projectFirstRun(facts: FirstRunFacts): FirstRunProjection {
  const projection = (
    stage: FirstRunProjection['stage'],
    heading: string,
    message: string,
    actions: readonly FirstRunAction[],
    busy = false
  ): FirstRunProjection => ({ stage, heading, message, actions, busy })

  if (facts.authRequired)
    return projection(
      'sign_in',
      'Sign in to continue',
      'Your workspace needs an account session.',
      [action('sign_in', 'Sign in')]
    )
  if (facts.harness.state === 'checking')
    return projection(
      'harness',
      'Checking for a harness',
      'Looking for coding agents on this device.',
      [],
      true
    )
  if (facts.harness.state === 'none')
    return projection(
      'harness',
      'Install a harness to start',
      'Sessions run on a coding agent on this device.',
      [action('install_harness', 'Choose a harness')]
    )

  if (!facts.projectReady && facts.repositoryReady)
    return projection('project', 'Start a session', 'Conversations run in a session worktree.', [
      action('new_session', 'New session'),
    ])
  if (!facts.projectReady)
    return projection('project', 'Add a repository to start', 'Add a project to get started.', [
      action('add_project', 'Add a project'),
    ])
  return projection(
    'compose',
    // Agent view's new conversation: one question over the composer, no explainer under it.
    'What should we work on?',
    '',
    [action('start', 'Start conversation')]
  )
}

export type FirstRunConversation = Readonly<{ runtimeSessionId: string }>
export type FirstRunCreateRequest = Readonly<{ prompt: string; idempotencyKey: string }>
export type FirstRunControllerPort = Readonly<{
  createConversation(request: FirstRunCreateRequest): Promise<FirstRunConversation>
  randomId?: () => string
}>

/** A transport error must not produce a second session. Reuse the same key for
 * the same prompt until the owner explicitly begins a different attempt. */
export function createFirstRunController(port: FirstRunControllerPort) {
  let attempt: FirstRunCreateRequest | undefined
  let result: FirstRunConversation | undefined
  return {
    async start(prompt: string, facts: FirstRunFacts): Promise<FirstRunConversation> {
      if (projectFirstRun(facts).stage !== 'compose')
        throw new Error('First-run setup is not ready to start a conversation.')
      const trimmed = prompt.trim()
      if (!trimmed) throw new Error('Enter a message to start your conversation.')
      if (attempt && attempt.prompt !== trimmed)
        throw new Error(
          'Finish or reset the current retry before starting a different conversation.'
        )
      attempt ??= {
        prompt: trimmed,
        idempotencyKey: (port.randomId ?? (() => crypto.randomUUID()))(),
      }
      result ??= await port.createConversation(attempt)
      return result
    },
    resetAttempt(): void {
      attempt = undefined
      result = undefined
    },
  }
}

export type FirstRunLaunchContext = Readonly<{
  projectId: string
  repoId: string
  worktreeId: string
  agentProfileId: string
  agentProfileVersion: number
  /** Present when the conversation runs on a named installed harness instead of the default. */
  harnessInstallationId?: string
  /** False for a harness that runs as its own process (ACP); the default runs in a terminal. */
  attachTerminal?: boolean
  /**
   * The model the person picked last for that harness on this device, spelled as the harness lists
   * it (`<provider>/<model>` for Pi). Absent, the harness's own default model runs.
   */
  modelId?: string
  /** The harness runs on its own model: the workspace's default is not named for it. */
  harnessDefaultModel?: boolean
}>

/** Ready when discovery lists any harness on this device (one needing sign-in says so at launch). */
export function harnessForOnboarding(
  inventory: Pick<RuntimeConnectionInventorySnapshot, 'items'>
): FirstRunHarness {
  return { state: inventory.items.length > 0 ? 'ready' : 'none' }
}

/** Host command adapter. Onboarding never selects a harness or model: the
 * existing root-default policy and staged launch transaction own that choice. */
export function createFirstRunRuntimePort(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  model: Pick<ChatConversationModel, 'create'>,
  context?: FirstRunLaunchContext
) {
  const execute = async <T>(
    operation:
      | 'dev.harness.inventory'
      | 'dev.harness.inventoryRefresh'
      | 'dev.harness.install'
      | 'dev.harness.installStatus'
      | 'dev.harness.preferenceReset',
    body: Record<string, unknown> = {}
  ): Promise<T> =>
    executeChatCommand<T>(runtime as DevRuntimeService, buildDevCommand({ operation, scope, body }))
  return {
    /** Reads the inventory, scanning once when it is empty (a device that never scanned). */
    async readHarness(): Promise<FirstRunHarness> {
      const first = harnessForOnboarding(
        await execute<RuntimeConnectionInventorySnapshot>('dev.harness.inventory')
      )
      if (first.state === 'ready') return first
      return harnessForOnboarding(
        await execute<RuntimeConnectionInventorySnapshot>('dev.harness.inventoryRefresh')
      )
    },
    installHarness(harnessId: string): Promise<HarnessInstallStatus> {
      return execute<HarnessInstallStatus>('dev.harness.install', { harnessId })
    },
    harnessInstallStatus(harnessId: string): Promise<HarnessInstallStatus> {
      return execute<HarnessInstallStatus>('dev.harness.installStatus', { harnessId })
    },
    async resetToDefault(): Promise<readonly HarnessPreference[]> {
      const page = await execute<{ items: readonly HarnessPreference[] }>(
        'dev.harness.preferenceReset'
      )
      return page.items
    },
    async createConversation(request: FirstRunCreateRequest): Promise<FirstRunConversation> {
      if (!context)
        throw new ChatRuntimeError({
          code: 'invalid_state',
          retryable: true,
          message: 'Canonical project, worktree, and AgentProfile records are required.',
        })
      return model.create({
        ...context,
        initialPrompt: request.prompt,
        // The agent runs in the session's terminal: without one the launch records a run that
        // has no process, and the first message has nowhere to go.
        attachTerminal: context.attachTerminal ?? true,
        idempotencyKey: request.idempotencyKey,
      })
    },
  }
}
