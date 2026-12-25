// Run one task against several agents or models and compare the candidates (adea#402).
//
// Every candidate is an ordinary Dev session: its own new worktree, started at the same exact
// commit, launched with the same brief, on this machine. Nothing shares a writable checkout and
// nothing reruns on its own. One failed or refused launch does not stop the others. The comparison
// is journaled on this device (ids only), so it reopens after a restart, and its evidence is read
// from the host each time: run state and times, the usage the provider reported, the worktree's
// diff, the test runs the agent reported. A figure the provider did not report is shown as not
// reported; an estimate is never shown as a measured cost. Choosing a candidate only marks it: it
// is reviewed, merged or cleaned up through the normal session and worktree flows.
import type { GitStatus, HarnessRun, Scope, WorktreeDiffSummary } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_git_status,
  devOperationMetadataFor_dev_worktree_diffSummary,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { modelDisplayName } from '@adea-ai/types/model-providers'
import type { DevRuntimeService } from '../../platform'
import { archivedSessionsOn, deleteWorktreeSessions } from '../../sidebar/dev-nav-actions'
import { run } from '../../sidebar/runtime-actions'
import { projectTranscriptEvents } from '../presentation'

import { branchSuffix, createWorktreeAt, readWorktreeBase } from './agent-worktrees'
import { endAgentRun, sessionRun, type AgentChoices, type AgentTarget } from './agent-switch'
import { ChatRuntimeError } from './commands'
import { readRuntimeEventHistory } from './history'
import type { ChatConversationModel } from './index'
import type { ChatResult } from './results'
import type {
  ComparisonCandidateRecord,
  ComparisonRecord,
  LineageAgent,
  SessionLineageStore,
} from './session-lineage'
import { buildChatTurns } from './turns'
import { latestUsageFigures, type ChatUsageFigures } from './usage'
import type { ChatConversation } from './types'

export const MIN_COMPARISON_CANDIDATES = 2
/** How many candidates one comparison may run at once on this machine. */
export const MAX_COMPARISON_CANDIDATES = 3
const BRIEF_MAX_CHARS = 65_536

export type ComparisonPlanInput = Readonly<{
  source: ChatConversation
  brief: string
  candidates: readonly AgentTarget[]
  /** The source checkout's exact commit; every candidate starts here. */
  baseSha?: string
  /** Uncommitted entries in the source checkout, which the candidates do not get. */
  dirtyEntries?: number
}>

export type ComparisonPlan =
  | Readonly<{
      ok: true
      brief: string
      baseSha: string
      candidates: readonly (LineageAgent & Readonly<{ acp: boolean }>)[]
      /** Words for the preview, in order. */
      notes: readonly string[]
    }>
  | Readonly<{ ok: false; problems: readonly string[] }>

const sameTarget = (left: AgentTarget, right: AgentTarget) =>
  left.installationId === right.installationId &&
  (left.modelId ?? '') === (right.modelId ?? '') &&
  (left.effort ?? '') === (right.effort ?? '')

export function planComparison(input: ComparisonPlanInput, choices: AgentChoices): ComparisonPlan {
  const problems: string[] = []
  const brief = input.brief.trim()
  if (input.source.archived) problems.push('This conversation is archived. Restore it first.')
  if (brief === '') problems.push('Write the task every candidate gets.')
  if (brief.length > BRIEF_MAX_CHARS) problems.push('The task is too long to send to an agent.')
  if (input.candidates.length < MIN_COMPARISON_CANDIDATES)
    problems.push(`Choose at least ${MIN_COMPARISON_CANDIDATES} candidates.`)
  if (input.candidates.length > MAX_COMPARISON_CANDIDATES)
    problems.push(`At most ${MAX_COMPARISON_CANDIDATES} candidates run at once on this machine.`)
  if (!input.baseSha) problems.push('The commit this worktree is on could not be read.')
  const candidates: (LineageAgent & { acp: boolean })[] = []
  input.candidates.forEach((target, index) => {
    const harness = choices.harnesses.find(
      (entry) => entry.installationId === target.installationId
    )
    if (!harness) {
      problems.push(`Candidate ${index + 1}: that agent is not installed on this machine.`)
      return
    }
    if (
      target.modelId !== undefined &&
      harness.models.length > 0 &&
      !harness.models.some((model) => model.id === target.modelId)
    ) {
      problems.push(`Candidate ${index + 1}: ${harness.name} does not offer that model here.`)
      return
    }
    if (input.candidates.slice(0, index).some((other) => sameTarget(other, target))) {
      problems.push(`Candidate ${index + 1} repeats an earlier candidate.`)
      return
    }
    const modelName = harness.models.find((model) => model.id === target.modelId)?.displayName
    candidates.push({
      installationId: target.installationId,
      harness: harness.name,
      acp: harness.acp,
      ...(target.modelId ? { modelId: target.modelId } : {}),
      ...(target.modelId && modelName ? { modelName } : {}),
      ...(target.effort ? { effort: target.effort } : {}),
    })
  })
  if (problems.length > 0) return { ok: false, problems }
  const notes = [
    `${candidates.length} candidates, each in a new worktree at ${input.baseSha!.slice(0, 12)}.`,
    'Each runs as this workspace’s agent with its harness’s own permission settings.',
    'Cost is unknown until each provider reports usage. Subscription estimates are not measured cost.',
    ...(input.dirtyEntries
      ? [
          `This worktree has ${input.dirtyEntries} uncommitted ${input.dirtyEntries === 1 ? 'change' : 'changes'}. Candidates start from the last commit without them.`,
        ]
      : []),
  ]
  return { ok: true, brief, baseSha: input.baseSha!, candidates, notes }
}

export type ComparisonDeps = Readonly<{
  model: Pick<ChatConversationModel, 'create' | 'runs' | 'cancel' | 'attach' | 'archive'>
  runtime: DevRuntimeService
  journal: SessionLineageStore
  choices: AgentChoices
  now?: () => Date
}>

/** Refusals that mean a provider, budget or quota said no, as opposed to a fault. */
const DENIAL_CODES: ReadonlySet<string> = new Set([
  'limit_exceeded',
  'rate_limited',
  'capability_denied',
  'permission_denied',
  'auth_required',
])

export function candidateFailureLabel(candidate: ComparisonCandidateRecord): string | undefined {
  if (candidate.state !== 'failed') return undefined
  if (candidate.failureCode && DENIAL_CODES.has(candidate.failureCode))
    return `Refused: ${candidate.failure ?? 'the provider or budget said no.'}`
  if (
    candidate.failureCode === 'capability_unavailable' ||
    candidate.failureCode === 'unsupported_capability'
  )
    return `Not supported: ${candidate.failure ?? 'this agent cannot run here.'}`
  return `Did not start: ${candidate.failure ?? 'the launch failed.'}`
}

const failureOf = (error: unknown): { failure: string; failureCode?: string } => ({
  failure: error instanceof Error ? error.message : 'The launch failed.',
  ...(error instanceof ChatRuntimeError || (error as { code?: unknown })?.code !== undefined
    ? { failureCode: String((error as { code?: unknown }).code) }
    : {}),
})

/**
 * Starts every candidate of a reviewed plan, one after another so their worktrees do not contend
 * for the repository's lock. Re-running it with the same id resumes: a candidate already launched is
 * kept, one that failed or was never reached is tried again under the same idempotency keys.
 */
export async function launchComparison(
  deps: ComparisonDeps,
  source: ChatConversation,
  plan: Extract<ComparisonPlan, { ok: true }>,
  comparisonId: string
): Promise<ComparisonRecord> {
  const now = () => (deps.now ?? (() => new Date()))().toISOString()
  const existing = deps.journal.comparison(comparisonId)
  let record: ComparisonRecord = existing ?? {
    id: comparisonId,
    scope: source.scope,
    projectId: source.projectId,
    repoId: source.repoId,
    sourceSessionId: source.runtimeSessionId,
    title: plan.brief.split('\n')[0]!.slice(0, 80),
    briefChars: plan.brief.length,
    baseSha: plan.baseSha,
    candidates: plan.candidates.map((agent, index) => ({
      index,
      agent: {
        installationId: agent.installationId,
        harness: agent.harness,
        ...(agent.modelId ? { modelId: agent.modelId } : {}),
        ...(agent.modelName ? { modelName: agent.modelName } : {}),
        ...(agent.effort ? { effort: agent.effort } : {}),
      },
      state: 'pending' as const,
    })),
    createdAt: now(),
    updatedAt: now(),
  }
  const save = (candidate: ComparisonCandidateRecord) => {
    record = {
      ...record,
      candidates: record.candidates.map((entry) =>
        entry.index === candidate.index ? candidate : entry
      ),
      updatedAt: now(),
    }
    deps.journal.putComparison(record)
  }
  deps.journal.putComparison(record)
  const suffix = branchSuffix(comparisonId)
  for (const candidate of record.candidates) {
    if (candidate.state === 'launched') continue
    const agent = plan.candidates[candidate.index]
    if (!agent) continue
    const { failure: _failure, failureCode: _code, ...pending } = candidate
    let current: ComparisonCandidateRecord = { ...pending, state: 'pending' }
    try {
      const branchName = `adea/compare-${suffix}-${candidate.index + 1}`
      const worktreeId =
        current.worktreeId ??
        (await createWorktreeAt(deps.runtime, source.scope, {
          projectId: source.projectId,
          repoId: source.repoId,
          baseSha: plan.baseSha,
          branchName,
          idempotencyKey: `${comparisonId}:${candidate.index}:worktree`,
        }))
      current = { ...current, worktreeId, branchName }
      save(current)
      const conversation = await deps.model.create({
        projectId: source.projectId,
        repoId: source.repoId,
        worktreeId,
        agentProfileId: deps.choices.agentProfile.id,
        agentProfileVersion: deps.choices.agentProfile.version,
        harnessInstallationId: agent.installationId,
        ...(agent.modelId ? { modelId: agent.modelId } : { harnessDefaultModel: true }),
        ...(agent.effort ? { effort: agent.effort } : {}),
        initialPrompt: plan.brief,
        attachTerminal: !agent.acp,
        idempotencyKey: `${comparisonId}:${candidate.index}:session`,
      })
      current = { ...current, state: 'launched', runtimeSessionId: conversation.runtimeSessionId }
      save(current)
    } catch (error) {
      save({ ...current, state: 'failed', ...failureOf(error) })
    }
  }
  return record
}

export type CandidateStatus =
  | 'pending'
  | 'failed'
  | 'starting'
  | 'working'
  | 'needs_input'
  | 'idle'
  | 'completed'
  | 'stopped'
  | 'agent_failed'
  | 'unavailable'
  | 'cleaned'

export type CandidateEvidence = Readonly<{
  candidate: ComparisonCandidateRecord
  status: CandidateStatus
  statusLabel: string
  run?: HarnessRun
  elapsedMs?: number
  usage?: ChatUsageFigures
  diff?: WorktreeDiffSummary
  /** Files `git status` lists as untracked: new files the diff of tracked files does not count. */
  untrackedFiles?: number
  /** The model the candidate runs, as chosen, else as its run reports it. */
  model?: string
  /** Paths the worktree changed, as `git status` lists them. */
  changedPaths?: readonly string[]
  /** More changed paths than listed. */
  morePaths?: boolean
  dirty?: boolean
  tests?: Readonly<{ status: string; passed?: number; failed?: number; skipped?: number }>
  /** Why some evidence could not be read (offline, archived, a refused read). */
  readError?: string
}>

const STATUS_LABELS: Readonly<Record<CandidateStatus, string>> = {
  pending: 'Not started',
  failed: 'Did not start',
  starting: 'Starting',
  working: 'Working',
  needs_input: 'Waiting for approval',
  idle: 'Finished',
  completed: 'Finished',
  stopped: 'Stopped',
  agent_failed: 'Agent failed',
  unavailable: 'Unavailable',
  cleaned: 'Cleaned up',
}

function statusOf(harnessRun: HarnessRun | undefined): CandidateStatus {
  switch (harnessRun?.state) {
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'stopped'
    case 'failed':
    case 'disconnected':
      return 'agent_failed'
    // A terminal or structured agent that finished its turn waits at its prompt: the task is done.
    case 'awaiting_input':
      return 'idle'
    case 'awaiting_approval':
      return 'needs_input'
    case 'working':
      return 'working'
    default:
      return 'starting'
  }
}

function latestTests(results: readonly ChatResult[]): CandidateEvidence['tests'] {
  const tests = results.filter(
    (result): result is Extract<ChatResult, { type: 'test_run' }> => result.type === 'test_run'
  )
  const last = tests.at(-1)
  if (!last) return undefined
  return {
    status: last.status,
    ...(last.summary?.passed !== undefined ? { passed: last.summary.passed } : {}),
    ...(last.summary?.failed !== undefined ? { failed: last.summary.failed } : {}),
    ...(last.summary?.skipped !== undefined ? { skipped: last.summary.skipped } : {}),
  }
}

const PATH_LIMIT = 20

/** The model a candidate was started with, by name, also once its run can no longer be read. */
function chosenModel({ agent }: ComparisonCandidateRecord): Pick<CandidateEvidence, 'model'> {
  const model = agent.modelName ?? (agent.modelId ? modelDisplayName(agent.modelId) : undefined)
  return model ? { model } : {}
}

/** Reads each candidate's evidence from the host. A read that fails marks only that candidate. */
export async function readComparisonEvidence(
  deps: Pick<ComparisonDeps, 'model' | 'runtime' | 'now'>,
  record: ComparisonRecord
): Promise<readonly CandidateEvidence[]> {
  const scope: Scope = record.scope
  const nowMs = (deps.now ?? (() => new Date()))().getTime()
  const worktreeIds = record.candidates.flatMap((candidate) =>
    candidate.worktreeId ? [candidate.worktreeId] : []
  )
  const diffs = new Map<string, WorktreeDiffSummary>()
  if (worktreeIds.length > 0) {
    const read = await run<readonly WorktreeDiffSummary[]>(
      deps.runtime,
      devOperationMetadataFor_dev_worktree_diffSummary,
      { scope, body: { worktreeIds } }
    )
    if (read.ok && Array.isArray(read.value))
      for (const item of read.value) diffs.set(item.worktreeId, item)
  }
  return Promise.all(
    record.candidates.map(async (candidate): Promise<CandidateEvidence> => {
      if (candidate.cleanedAt !== undefined)
        return {
          candidate,
          status: 'cleaned',
          statusLabel: STATUS_LABELS.cleaned,
          ...chosenModel(candidate),
        }
      if (candidate.state !== 'launched' || !candidate.runtimeSessionId) {
        const status: CandidateStatus = candidate.state === 'failed' ? 'failed' : 'pending'
        return { candidate, status, statusLabel: STATUS_LABELS[status], ...chosenModel(candidate) }
      }
      const sessionId = candidate.runtimeSessionId
      try {
        const conversation = await deps.model.attach(sessionId)
        const runRecord = sessionRun(await deps.model.runs(sessionId))
        const status = statusOf(runRecord)
        const started = runRecord?.startedAt ? Date.parse(runRecord.startedAt) : undefined
        const finished = runRecord?.finishedAt ? Date.parse(runRecord.finishedAt) : undefined
        const elapsedMs =
          started !== undefined && Number.isFinite(started)
            ? Math.max(0, (finished ?? nowMs) - started)
            : undefined
        const history = await readRuntimeEventHistory({
          service: deps.runtime,
          scope,
          runtimeSessionId: sessionId,
          generation: conversation.generation,
          limit: 500,
        }).catch(() => undefined)
        const events = history?.items ?? []
        const usage = latestUsageFigures(
          events,
          conversation.generation,
          runRecord?.modelId ? { modelId: runRecord.modelId } : undefined
        )
        const results = buildChatTurns(projectTranscriptEvents(events)).turns.flatMap((turn) =>
          turn.entries.flatMap((entry) => (entry.type === 'result' ? [entry.result] : []))
        )
        const statusRead = candidate.worktreeId
          ? await readStatus(deps.runtime, scope, record.projectId, candidate.worktreeId)
          : undefined
        const tests = latestTests(results)
        return {
          candidate,
          status,
          statusLabel: conversation.archived ? 'Archived' : STATUS_LABELS[status],
          ...(runRecord?.modelId ? { model: modelDisplayName(runRecord.modelId) } : {}),
          ...chosenModel(candidate),
          ...(runRecord ? { run: runRecord } : {}),
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
          ...(usage ? { usage } : {}),
          ...(candidate.worktreeId && diffs.has(candidate.worktreeId)
            ? { diff: diffs.get(candidate.worktreeId)! }
            : {}),
          ...(statusRead
            ? {
                changedPaths: statusRead.paths,
                morePaths: statusRead.more,
                dirty: statusRead.paths.length > 0,
                untrackedFiles: statusRead.untracked,
              }
            : {}),
          ...(tests ? { tests } : {}),
        }
      } catch (error) {
        return {
          candidate,
          status: 'unavailable',
          statusLabel: STATUS_LABELS.unavailable,
          ...chosenModel(candidate),
          readError: error instanceof Error ? error.message : 'This candidate could not be read.',
        }
      }
    })
  )
}

async function readStatus(
  runtime: DevRuntimeService,
  scope: Scope,
  projectId: string,
  worktreeId: string
): Promise<{ paths: string[]; more: boolean; untracked: number } | undefined> {
  const base = await readWorktreeBase(runtime, scope, { projectId, worktreeId }).catch(
    () => undefined
  )
  if (!base) return undefined
  const status = await run<GitStatus>(runtime, devOperationMetadataFor_dev_git_status, {
    scope,
    body: { worktreeId, limit: PATH_LIMIT + 1 },
    resource: { kind: 'worktree', id: worktreeId, generation: base.worktree.generation },
  })
  if (!status.ok || !Array.isArray(status.value?.entries)) return undefined
  const entries = status.value.entries.slice(0, PATH_LIMIT)
  const paths = status.value.entries.map((entry) => entry.path.relativePath)
  return {
    paths: paths.slice(0, PATH_LIMIT),
    more: paths.length > PATH_LIMIT,
    untracked: entries.filter((entry) => entry.untracked === true).length,
  }
}

/** Marks one candidate as preferred. Nothing is merged or cleaned up by it. */
export function preferCandidate(
  journal: SessionLineageStore,
  record: ComparisonRecord,
  index: number | undefined,
  now: () => Date = () => new Date()
): ComparisonRecord {
  const { preferredIndex: _previous, ...rest } = record
  const next: ComparisonRecord = {
    ...rest,
    ...(index !== undefined ? { preferredIndex: index } : {}),
    updatedAt: now().toISOString(),
  }
  journal.putComparison(next)
  return next
}

/**
 * Stops one candidate's agent; the others keep running. One in a terminal ends with its terminal,
 * so the CLI does not keep running after Stop.
 */
export async function stopCandidate(
  deps: Pick<ComparisonDeps, 'model' | 'runtime'>,
  record: Pick<ComparisonRecord, 'scope'>,
  candidate: ComparisonCandidateRecord
): Promise<void> {
  if (!candidate.runtimeSessionId) return
  const latest = sessionRun(await deps.model.runs(candidate.runtimeSessionId))
  if (!latest) return
  await endAgentRun(deps, record.scope, latest)
}

export type CandidateCleanup = Readonly<{
  /** The uncommitted paths the person was shown and agreed to remove, or `undefined` if none. */
  confirmedChanges: readonly string[] | undefined
  /** The person agreed to remove whatever is uncommitted when it could not be read. */
  confirmedUnread?: boolean
}>

/**
 * Cleans up one candidate: its changes are read first, while its worktree is still there, and
 * must match what the person confirmed; then its session is archived (its terminals and agent end)
 * and deleted, which saves the worktree's uncommitted and untracked files to the host's handoff
 * folder and removes the worktree. The candidate's branch stays, with any commits on it. The
 * candidate is marked cleaned in the journal so the comparison stops reading it.
 */
export async function cleanUpCandidate(
  deps: Pick<ComparisonDeps, 'model' | 'runtime' | 'journal' | 'now'>,
  record: ComparisonRecord,
  candidate: ComparisonCandidateRecord,
  confirmed: CandidateCleanup
): Promise<ComparisonRecord> {
  const now = () => (deps.now ?? (() => new Date()))().toISOString()
  const worktreeId = candidate.worktreeId
  if (!worktreeId || candidate.cleanedAt !== undefined) return record
  const changes = await readStatus(deps.runtime, record.scope, record.projectId, worktreeId).catch(
    () => undefined
  )
  if (!changes) {
    if (!confirmed.confirmedUnread)
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: true,
        message: 'Its changes could not be read. Confirm removing whatever is uncommitted.',
      })
  } else if (
    changes.paths.length > 0 &&
    (confirmed.confirmedChanges === undefined ||
      changes.paths.some((path) => !confirmed.confirmedChanges!.includes(path)))
  ) {
    throw new ChatRuntimeError({
      code: 'invalid_state',
      retryable: true,
      message: 'It has uncommitted changes you have not reviewed. Review them and confirm again.',
    })
  }
  const sessionId = candidate.runtimeSessionId
  if (sessionId) {
    const current = await deps.model.attach(sessionId).catch(() => undefined)
    if (current && !current.archived) await deps.model.archive(sessionId, 'comparison cleanup')
    const archived = await archivedSessionsOn(deps.runtime, record.scope, worktreeId)
    if (!archived.ok) throw new Error(archived.message)
    const own = archived.value.filter((session) => session.id === sessionId)
    // Deleting the archived session saves the worktree's files, then removes the worktree.
    const deleted = await deleteWorktreeSessions(deps.runtime, record.scope, own)
    if (!deleted.ok) throw new Error(deleted.message)
  }
  const next: ComparisonRecord = {
    ...record,
    candidates: record.candidates.map((entry) =>
      entry.index === candidate.index ? { ...entry, cleanedAt: now() } : entry
    ),
    updatedAt: now(),
  }
  deps.journal.putComparison(next)
  return next
}
