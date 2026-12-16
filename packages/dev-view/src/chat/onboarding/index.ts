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

export type FirstRunIdentity = 'choice' | 'loading' | 'guest' | 'signed_in' | 'auth_required'
export type FirstRunModelAccess = 'unknown' | 'none' | 'byok' | 'provisioned' | 'free-tier'
/**
 * Whether this device has a harness to run the conversation on. ADEA bundles none: with none
 * installed, first run offers the install picker (Claude Code, Codex, Pi, and more).
 */
export type FirstRunHarness = Readonly<{ state: 'checking' | 'none' | 'ready' }>
export type FirstRunFacts = Readonly<{
  identity: FirstRunIdentity
  harness: FirstRunHarness
  modelAccess: FirstRunModelAccess
  projectReady: boolean
  /** A project has a repository but no ready session worktree yet (e.g. just created). */
  repositoryReady?: boolean
  agentProfileReady: boolean
}>
export type FirstRunActionKind =
  | 'guest'
  | 'sign_in'
  | 'install_harness'
  | 'retry_access'
  | 'add_project'
  | 'new_session'
  | 'set_up_agent'
  | 'start'
export type FirstRunAction = Readonly<{ kind: FirstRunActionKind; label: string }>
export type FirstRunProjection = Readonly<{
  stage: 'identity' | 'harness' | 'model_access' | 'project' | 'agent' | 'compose'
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

  if (facts.identity === 'loading')
    return projection(
      'identity',
      'Opening your workspace',
      'Checking your account or guest access.',
      [],
      true
    )
  if (facts.identity === 'choice')
    return projection(
      'identity',
      'Start with ADEA',
      'Continue as a guest or sign in to save your work.',
      [action('guest', 'Continue as guest'), action('sign_in', 'Sign in')]
    )
  if (facts.identity === 'auth_required')
    return projection(
      'identity',
      'Sign in to continue',
      'Your workspace needs an account session.',
      [action('sign_in', 'Sign in')]
    )

  // Identity never gates the conversation: a guest and a signed-in owner
  // traverse the same stages. Model access on the desktop is the user's own
  // harness (BYOK is the default model-access path), so `byok` proceeds
  // exactly like a provisioned grant would; sign-in exists for features
  // that genuinely need an account, not to start a conversation.
  if (facts.modelAccess === 'none')
    return projection(
      'model_access',
      'Model access is needed',
      'Model access is not available for this workspace yet.',
      [action('retry_access', 'Check model access')]
    )
  if (facts.modelAccess === 'unknown')
    return projection(
      'model_access',
      'Checking model access',
      'Checking what is available for this workspace.',
      [],
      true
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
  if (!facts.agentProfileReady)
    return projection('agent', 'Agent setup needs attention', 'Set up an agent profile to start.', [
      action('set_up_agent', 'Open agent setup'),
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
