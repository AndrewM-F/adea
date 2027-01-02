// Local execution provider (adea#327): a Local session works in the project's own checkout on the
// project's host. Every Local session of a project, and every pane of each (agents, shells, dev
// servers, editors), shares that one folder, so they see each other's changes as they happen.
//
// - The checkout is the worktree service's primary record (#165): the same record Files, Git and
//   terminals already resolve, never a second registry. Preparing a session never creates,
//   resets or moves anything in it, and closing, archiving or removing a Local session never
//   deletes it.
// - GitButler is optional. With it managing the checkout, the existing per-session branches and
//   turn-end commits (../../gitbutler/session-branches.ts) keep each session's work on its own
//   branch; Adea never infers whose a change is when that is ambiguous. GitButler's branches do
//   not isolate the files: concurrent edits still meet in one folder, which the capability note
//   says. Without GitButler, Local still works; its setup is recommended, and installing it is
//   always an explicit, approved step.
import { realpathSync } from 'node:fs'

import type { GitButlerState } from '../../../../../../packages/types/src/dev-runtime-gitbutler'
import {
  assertExecutionUnchanged,
  ExecutionError,
  executionCapabilities,
  type ExecutionHostFacts,
  type ExecutionModeCapability,
  type ExecutionPrepareRequest,
  type ExecutionProvider,
  LOCAL_SHARED_FOLDER_NOTE,
  type SessionExecutionContext,
} from '../../../../../../packages/types/src/execution-mode'
import { LOCAL_FOLDER_HOST_ID } from '../../../../../../packages/types/src/machine-host'
import type {
  MachinePrerequisite,
  MachinePrerequisiteSnapshot,
  MachinePrerequisites,
} from '../../../../../../packages/types/src/machine-prerequisites'
import type { DevScope } from '../authority'
import type { GitButlerHost } from '../../gitbutler/host'
import { WorktreeError } from '../worktrees/errors'
import type { WorktreeRecord, WorktreeService } from '../worktrees/service'
import {
  assertOwnHost,
  GITBUTLER_PREREQUISITE,
  ownHostId,
  readPrerequisite,
  repoForBase,
  withPrerequisiteItems,
} from './common'

export { LOCAL_SHARED_FOLDER_NOTE }
const GITBUTLER_RECOMMENDED_NOTE = 'GitButler is recommended to keep their commits apart.'

/**
 * GitButler on this machine as Local uses it:
 * - `active`: it manages the checkout; each Local session gets its own GitButler branch.
 * - `available`: installed and supported, but the machine's default keeps worktrees.
 * - `recommended`: not installed (or too old); Local works without it.
 * - `installing` / `failed`: an approved install is running or did not finish.
 * - `unsupported`: GitButler cannot run here (Windows).
 */
type LocalGitButlerSetup = Readonly<{
  state: 'active' | 'available' | 'recommended' | 'installing' | 'failed' | 'unsupported'
  version?: string
  detail?: string
}>

/** The person's explicit yes to installing GitButler; nothing installs without it. */
type GitButlerSetupApproval = Readonly<{ approved: true }>

export type LocalExecutionProviderInput = Readonly<{
  scope: DevScope
  platform?: NodeJS.Platform
  worktrees: Pick<WorktreeService, 'listRepos' | 'ensurePrimaryWorktree' | 'getWorktree'>
  gitButler?: Pick<GitButlerHost, 'status' | 'gitButlerMode' | 'install' | 'sessions'>
  /** The machine's prerequisite service (adea#330), read for Git and GitButler. */
  prerequisites?: MachinePrerequisites
  /** The id the prerequisite service knows this machine by; defaults to this host's id. */
  machineId?: string
}>

export type LocalExecutionProvider = ExecutionProvider &
  Readonly<{
    gitButlerSetup(): Promise<LocalGitButlerSetup>
    setUpGitButler(approval: GitButlerSetupApproval): Promise<LocalGitButlerSetup>
  }>

export function createLocalExecutionProvider(
  input: LocalExecutionProviderInput
): LocalExecutionProvider {
  const platform = input.platform ?? process.platform
  const hostId = ownHostId(input.scope)
  const machineId = input.machineId ?? hostId

  async function gitButlerState(): Promise<GitButlerState | undefined> {
    try {
      return await input.gitButler?.status()
    } catch {
      return undefined
    }
  }

  function setupOf(state: GitButlerState | undefined): LocalGitButlerSetup {
    if (platform === 'win32') return { state: 'unsupported', detail: 'Not available on Windows.' }
    if (!state) return { state: 'recommended' }
    if (state.install.state === 'installing') return { state: 'installing' }
    const found = state.gitbutler
    if (found.state === 'unavailable')
      return { state: 'unsupported', detail: 'Not available on this machine.' }
    if (state.install.state === 'failed' && !(found.state === 'installed' && found.supported))
      return { state: 'failed', detail: state.install.message }
    if (found.state === 'missing') return { state: 'recommended' }
    if (!found.supported)
      return { state: 'recommended', version: found.version, detail: 'Update GitButler.' }
    return {
      state: input.gitButler?.gitButlerMode() ? 'active' : 'available',
      version: found.version,
    }
  }

  const REPORT_NOT_READ = Symbol('gitbutler prerequisite not read')
  async function gitButlerSetupFrom(
    reported: MachinePrerequisite | undefined | typeof REPORT_NOT_READ
  ): Promise<LocalGitButlerSetup> {
    const setup = setupOf(await gitButlerState())
    // The prerequisite service's answer wins for install progress and failures it ran.
    const prerequisite =
      // An install observed before the host probe may have finished while it was pending.
      reported === REPORT_NOT_READ || (reported?.state === 'installing' && setup.state === 'active')
        ? await readPrerequisite(input.prerequisites, machineId, GITBUTLER_PREREQUISITE)
        : reported
    if (prerequisite?.state === 'installing') return { state: 'installing' }
    if (prerequisite?.state === 'failed' && setup.state === 'recommended')
      return { state: 'failed', ...(prerequisite.detail ? { detail: prerequisite.detail } : {}) }
    return setup
  }

  async function gitButlerSetup(): Promise<LocalGitButlerSetup> {
    return gitButlerSetupFrom(REPORT_NOT_READ)
  }

  function readyCapability(setup: LocalGitButlerSetup): ExecutionModeCapability {
    const note =
      setup.state === 'active' || setup.state === 'unsupported'
        ? LOCAL_SHARED_FOLDER_NOTE
        : `${LOCAL_SHARED_FOLDER_NOTE} ${GITBUTLER_RECOMMENDED_NOTE}`
    return { mode: 'local', state: 'ready', note }
  }

  /** The checkout's record, proven still to be this project's own folder. */
  function primaryRecord(worktreeId: string): WorktreeRecord | undefined {
    try {
      const record = input.worktrees.getWorktree(input.scope, worktreeId)
      return record.kind === 'primary' ? record : undefined
    } catch (error) {
      if (error instanceof WorktreeError && error.code === 'not_found') return undefined
      throw error
    }
  }

  function requireLocal(context: SessionExecutionContext): void {
    assertExecutionUnchanged(
      { hostId: assertOwnHost(context.hostId, input.scope), mode: context.mode },
      { hostId, mode: 'local' }
    )
    if (context.resource.kind !== 'checkout')
      throw new ExecutionError('context_unavailable', 'a Local session works in a checkout')
  }

  function at(
    context: SessionExecutionContext,
    state: SessionExecutionContext['state']
  ): SessionExecutionContext {
    return context.state === state
      ? context
      : { ...context, state, generation: context.generation + 1 }
  }

  /** The session's GitButler claims end; its branch and commits stay. */
  function endGitButlerSession(sessionId: string): void {
    input.gitButler?.sessions.end(sessionId)
  }

  return {
    mode: 'local',

    async capability(facts: ExecutionHostFacts): Promise<ExecutionModeCapability> {
      const base = executionCapabilities({ ...facts, hostId: LOCAL_FOLDER_HOST_ID, platform }).local
      if (base.state !== 'ready') return base
      if (!input.prerequisites) return readyCapability(await gitButlerSetup())
      let snapshot: MachinePrerequisiteSnapshot | undefined
      try {
        snapshot = await input.prerequisites.read(machineId)
      } catch {
        // Preserve the old retry: gating leaves the ready capability, and
        // gitButlerSetup reads the prerequisite service once more.
        return readyCapability(await gitButlerSetup())
      }
      const gated = withPrerequisiteItems(base, snapshot.items)
      if (gated.state !== 'ready') return gated
      const reported = snapshot.items.find((item) => item.id === GITBUTLER_PREREQUISITE)
      return readyCapability(await gitButlerSetupFrom(reported))
    },

    async prepare(request: ExecutionPrepareRequest): Promise<SessionExecutionContext> {
      request.signal?.throwIfAborted()
      const host = assertOwnHost(request.hostId, input.scope)
      const repo = repoForBase(
        input.worktrees.listRepos(input.scope),
        request.projectId,
        request.basePath
      )
      if (repo.layout === 'bare_managed')
        throw new ExecutionError(
          'unsupported_mode',
          'this project has no folder of its own on this machine; start a Worktree session'
        )
      let primary: WorktreeRecord | undefined
      try {
        primary = await input.worktrees.ensurePrimaryWorktree({
          scope: input.scope,
          repoId: repo.id,
        })
      } catch (error) {
        throw new ExecutionError(
          'provider_failed',
          error instanceof Error ? error.message : 'the project checkout could not be read'
        )
      }
      if (!primary)
        throw new ExecutionError('context_unavailable', 'the project folder is not a git checkout')
      return {
        sessionId: request.sessionId,
        projectId: request.projectId,
        hostId: host,
        mode: 'local',
        resource: {
          kind: 'checkout',
          worktreeId: primary.id,
          path: primary.canonicalRoot,
          ...(primary.branchRef ? { branch: primary.branchRef } : {}),
        },
        state: 'ready',
        generation: 1,
      }
    },

    async resume(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      requireLocal(context)
      if (context.state === 'archived') return context
      if (context.resource.kind !== 'checkout') return at(context, 'failed')
      const record = primaryRecord(context.resource.worktreeId)
      // The exact folder or nothing: a moved or replaced checkout is never swapped in.
      if (!record || record.canonicalRoot !== context.resource.path) return at(context, 'failed')
      let real: string
      try {
        real = realpathSync(record.canonicalRoot)
      } catch {
        return at(context, 'failed')
      }
      if (real !== record.canonicalRoot) return at(context, 'failed')
      const branch = input.gitButler?.sessions.branchOf(context.sessionId)?.branch
      const resumed = at(context, 'ready')
      return branch && resumed.resource.kind === 'checkout'
        ? { ...resumed, resource: { ...resumed.resource, branch } }
        : resumed
    },

    async stop(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      requireLocal(context)
      endGitButlerSession(context.sessionId)
      // The checkout stays as it is: stopping a session ends its processes, not its folder.
      return context
    },

    async archive(context: SessionExecutionContext): Promise<SessionExecutionContext> {
      requireLocal(context)
      endGitButlerSession(context.sessionId)
      return at(context, 'archived')
    },

    async remove(context: SessionExecutionContext): Promise<void> {
      requireLocal(context)
      // The base checkout is the project's, not the session's: removing a Local session removes
      // nothing on disk, and its GitButler branch with its commits stays.
      endGitButlerSession(context.sessionId)
    },

    gitButlerSetup,

    async setUpGitButler(approval: GitButlerSetupApproval): Promise<LocalGitButlerSetup> {
      if (approval?.approved !== true)
        throw new ExecutionError('prerequisite_missing', 'GitButler setup needs your approval')
      const current = await gitButlerSetup()
      if (current.state === 'unsupported')
        throw new ExecutionError('unsupported_mode', 'GitButler cannot run on this machine')
      if (current.state === 'active' || current.state === 'available') return current
      if (current.state === 'installing') return current
      try {
        if (input.prerequisites?.install)
          await input.prerequisites.install(machineId, GITBUTLER_PREREQUISITE)
        else if (input.gitButler) await input.gitButler.install()
        else throw new Error('GitButler cannot be installed here')
      } catch (error) {
        throw new ExecutionError(
          'provider_failed',
          error instanceof Error ? error.message : 'GitButler setup failed',
          true
        )
      }
      return gitButlerSetup()
    },
  }
}
