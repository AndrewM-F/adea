/*
 * Clean-up review. It composes existing authorities and adds none: a selected
 * Adea server goes through the owned stop plan/commit, a selected worktree
 * through Complete-and-clean (`dev.worktree.cleanupPlan`/`cleanupCommit`,
 * quarantine first, branch kept), and each step is planned again right before
 * it runs. Worktree plans are fetched when the review opens so every blocker
 * the host reports is shown. Processes Adea did not start are listed
 * unchecked and each one opens its own confirmation; nothing here can stop
 * them in bulk. The rows the banner flagged (leaking or over the memory
 * limit) come first, each marked with why, so Review shows exactly what the
 * banner counted.
 */
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import type { DevError, MutationPlan, Worktree } from '@adea-ai/types/dev-runtime'
import { ChevronLeft, Lock, Square, TriangleAlert } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Text } from '@adea-ai/ui/components/ui/typography'

import { commandError } from './resources-stop-dialog'
import {
  formatSize,
  type CleanupCandidate,
  type ReviewFlag,
  type ServerRow,
} from './resources-view-model'

export type CleanupRunner = <T>(
  operation:
    | 'dev.resources.stopPlan'
    | 'dev.resources.stopCommit'
    | 'dev.worktree.cleanupPlan'
    | 'dev.worktree.cleanupCommit',
  body: Record<string, unknown>,
  resource: { kind: string; id: string; generation: number }
) => Promise<T>

type WorktreeCheck =
  | { state: 'checking' }
  | { state: 'ready' }
  | { state: 'blocked'; reasons: readonly string[] }
  | { state: 'failed'; error: DevError }

const WORKTREE_STEPS = ['quarantine_worktree', 'unregister_worktree'] as const

/** How many worktree plans the review asks for at once. */
const CHECKS_IN_FLIGHT = 20

async function planWorktree(run: CleanupRunner, worktree: Worktree): Promise<MutationPlan> {
  return run<MutationPlan>(
    'dev.worktree.cleanupPlan',
    {
      worktreeId: worktree.id,
      expectedGeneration: worktree.generation,
      selectedOwnedResourceIds: [],
      allowedSteps: [...WORKTREE_STEPS],
    },
    { kind: 'worktree', id: worktree.id, generation: worktree.generation }
  )
}

export function CleanupReview(props: {
  candidates: readonly CleanupCandidate[]
  /** The rows the banner counted; each is marked here with its reason. */
  flagged?: readonly ReviewFlag[]
  run: CleanupRunner
  mode: 'off' | 'ask' | 'automatic'
  onBack(): void
  /** Opens the stop confirmation for one row. */
  onStop(row: ServerRow): void
  onFinished(message: string): void
  onOpenSettings(): void
}) {
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set())
  const [checks, setChecks] = createSignal<ReadonlyMap<string, WorktreeCheck>>(new Map())
  const [running, setRunning] = createSignal(false)

  // Every archived worktree is planned, at most CHECKS_IN_FLIGHT at a time, so
  // none is left "checking" for good. A newer candidate list retires the
  // answers still on their way for the old one.
  let checkRound = 0
  createEffect(
    () => props.candidates,
    (candidates) => {
      const round = ++checkRound
      setSelected(new Set(candidates.filter((c) => c.preselected).map((c) => c.id)))
      const worktrees = candidates.filter(
        (candidate): candidate is Extract<CleanupCandidate, { kind: 'worktree' }> =>
          candidate.kind === 'worktree'
      )
      setChecks(
        new Map(worktrees.map((candidate) => [candidate.id, { state: 'checking' } as const]))
      )
      const unselect = (id: string) =>
        setSelected((current) => {
          const next = new Set(current)
          next.delete(id)
          return next
        })
      let nextIndex = 0
      const checkNext = async (): Promise<void> => {
        for (;;) {
          if (round !== checkRound) return
          const candidate = worktrees[nextIndex++]
          if (!candidate) return
          let check: WorktreeCheck
          try {
            const plan = await planWorktree(props.run, candidate.worktree)
            check =
              plan.blockers.length === 0
                ? { state: 'ready' }
                : { state: 'blocked', reasons: plan.blockers.map((blocker) => blocker.message) }
          } catch (error) {
            check = { state: 'failed', error: commandError(error) }
          }
          if (round !== checkRound) return
          setChecks((current) => new Map(current).set(candidate.id, check))
          if (check.state !== 'ready') unselect(candidate.id)
        }
      }
      // Each check reads the run port as it starts, not as a dependency.
      untrack(() => {
        for (let lane = 0; lane < Math.min(CHECKS_IN_FLIGHT, worktrees.length); lane += 1)
          void checkNext()
      })
    }
  )

  const flagged = () => props.flagged ?? []
  const flaggedIds = createMemo(() => new Set(flagged().map((flag) => flag.row.id)))
  // A flagged row is listed once, in its marked section, not again below.
  const listed = createMemo(() =>
    props.candidates.filter(
      (candidate) => candidate.kind === 'worktree' || !flaggedIds().has(candidate.id)
    )
  )
  const actionable = createMemo(() =>
    listed().filter((candidate) => {
      if (candidate.kind === 'foreign') return false
      if (candidate.kind === 'worktree') return checks().get(candidate.id)?.state === 'ready'
      return true
    })
  )
  const blocked = createMemo(() =>
    props.candidates.filter(
      (candidate): candidate is Extract<CleanupCandidate, { kind: 'worktree' }> => {
        if (candidate.kind !== 'worktree') return false
        const state = checks().get(candidate.id)?.state
        return state === 'blocked' || state === 'failed'
      }
    )
  )
  const foreign = () => listed().filter((candidate) => candidate.kind === 'foreign')
  const chosen = () => actionable().filter((candidate) => selected().has(candidate.id))
  const freedDisk = () =>
    chosen().reduce(
      (sum, candidate) => sum + (candidate.kind === 'worktree' ? (candidate.diskBytes ?? 0) : 0),
      0
    )
  const freedMemory = () =>
    chosen().reduce(
      (sum, candidate) => sum + (candidate.kind === 'server' ? (candidate.memoryBytes ?? 0) : 0),
      0
    )

  function toggle(id: string, value: boolean): void {
    setSelected((current) => {
      const next = new Set(current)
      if (value) next.add(id)
      else next.delete(id)
      return next
    })
  }

  async function runSelected(): Promise<void> {
    setRunning(true)
    const failed: string[] = []
    let done = 0
    for (const candidate of chosen()) {
      try {
        if (candidate.kind === 'server') {
          const record = candidate.row.record
          const resource = { kind: 'process', id: record.id, generation: record.generation }
          const plan = await props.run<MutationPlan>(
            'dev.resources.stopPlan',
            {
              processRecordId: record.id,
              expectedGeneration: record.generation,
              reason: `Clean up: ${candidate.reason}`,
            },
            resource
          )
          await props.run(
            'dev.resources.stopCommit',
            { planId: plan.id, planDigest: plan.digest },
            { ...resource, generation: plan.resource.generation }
          )
        } else if (candidate.kind === 'worktree') {
          // Planned again right before it runs: facts may have changed.
          const plan = await planWorktree(props.run, candidate.worktree)
          if (plan.blockers.length > 0) throw new Error(plan.blockers[0]?.message ?? 'blocked')
          await props.run(
            'dev.worktree.cleanupCommit',
            { planId: plan.id, planDigest: plan.digest },
            { kind: 'worktree', id: candidate.worktree.id, generation: plan.resource.generation }
          )
        }
        done += 1
      } catch (error) {
        const title = candidate.kind === 'worktree' ? candidate.title : candidate.row.title
        failed.push(`${title}: ${commandError(error).message}`)
      }
    }
    setRunning(false)
    if (failed.length === 1) notifyError(failed[0]!, { key: 'resources-cleanup' })
    else if (failed.length > 1)
      notifyError(`${failed.length} items weren’t cleaned up.`, {
        key: 'resources-cleanup',
        description: failed.join('\n'),
      })
    else dismissNotice('resources-cleanup')
    if (failed.length === 0)
      props.onFinished(`Cleaned up ${done} ${done === 1 ? 'item' : 'items'}.`)
  }

  const worktreeState = (id: string) => checks().get(id)

  return (
    <section class="dev-resources__view" aria-label="Clean up">
      <div class="dev-resources__view-header">
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Back"
          aria-label="Back to runtime resources"
          onClick={props.onBack}
        >
          <ChevronLeft aria-hidden="true" />
        </ActionButton>
        <div class="dev-resources__row-main">
          <span class="dev-resources__row-title">Clean up</span>
          <span class="dev-resources__row-detail">Nothing runs until you confirm.</span>
        </div>
      </div>

      <Show
        when={
          flagged().length > 0 ||
          actionable().length > 0 ||
          foreign().length > 0 ||
          blocked().length > 0
        }
        fallback={<p class="dev-resources__note">Nothing needs cleaning up right now.</p>}
      >
        <Show when={flagged().length > 0}>
          <section class="dev-resources__group" aria-label="Needs a look">
            <div class="dev-resources__group-header">
              <Text as="h3" variant="overline">
                Needs a look
              </Text>
            </div>
            <ul class="dev-resources__list">
              <For each={flagged()}>
                {(flag) => (
                  <li class="dev-resources__flagged-row" data-flagged={flag.row.id}>
                    <TriangleAlert
                      class="dev-resources__icon dev-resources__icon--warning"
                      aria-hidden="true"
                    />
                    <span class="dev-resources__flagged-title" title={flag.row.title}>
                      {flag.row.title}
                    </span>
                    <span class="dev-resources__flagged-reason" title={flag.reason}>
                      {flag.detail ? `${flag.reason} · ${flag.detail}` : flag.reason}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={running()}
                      aria-label={`Stop… ${flag.row.title}`}
                      onClick={() => props.onStop(flag.row)}
                    >
                      <Square aria-hidden="true" />
                      Stop…
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>

        <Show when={actionable().length > 0}>
          <ul class="dev-resources__list">
            <For each={actionable()}>
              {(candidate) => (
                <li class="dev-resources__check-row">
                  <Checkbox
                    checked={selected().has(candidate.id)}
                    disabled={running()}
                    onChange={(value: boolean) => toggle(candidate.id, value)}
                    label={
                      <span
                        title={
                          candidate.kind === 'worktree' ? candidate.title : candidate.row.title
                        }
                      >
                        {candidate.kind === 'worktree' ? candidate.title : candidate.row.title}
                      </span>
                    }
                    description={
                      candidate.kind === 'worktree'
                        ? `${candidate.reason} · moved to quarantine, branch kept`
                        : `${candidate.reason} · stopped gracefully`
                    }
                  />
                  <span class="dev-resources__server-memory">
                    {candidate.kind === 'worktree'
                      ? formatSize(candidate.diskBytes)
                      : formatSize(candidate.kind === 'server' ? candidate.memoryBytes : undefined)}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Show
          when={props.candidates.some(
            (c) => c.kind === 'worktree' && worktreeState(c.id)?.state === 'checking'
          )}
        >
          <LoadingIndicator label="Checking archived worktrees" />
        </Show>

        <Show when={foreign().length > 0}>
          <section class="dev-resources__group" aria-label="Not started by ADEA">
            <div class="dev-resources__group-header">
              <Text as="h3" variant="overline">
                Not started by ADEA
              </Text>
              <span class="dev-resources__row-detail">Each one asks first</span>
            </div>
            <ul class="dev-resources__list">
              <For each={foreign()}>
                {(candidate) => (
                  <Show when={candidate.kind === 'foreign' ? candidate : undefined}>
                    {(item) => (
                      <li class="dev-resources__check-row">
                        <span class="dev-resources__row-main">
                          <span class="dev-resources__row-title">
                            <span class="dev-resources__truncate" title={item().row.title}>
                              {item().row.title}
                            </span>
                            <Show when={item().row.attributionLabel}>
                              {(label) => (
                                <Badge variant="info" size="sm">
                                  <span class="min-w-0 truncate" title={label()}>
                                    {label()}
                                  </span>
                                </Badge>
                              )}
                            </Show>
                          </span>
                          <span class="dev-resources__row-detail">{item().reason}</span>
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={running()}
                          aria-label={`Stop… ${item().row.title}`}
                          onClick={() => props.onStop(item().row)}
                        >
                          <Square aria-hidden="true" />
                          Stop…
                        </Button>
                      </li>
                    )}
                  </Show>
                )}
              </For>
            </ul>
          </section>
        </Show>

        <Show when={blocked().length > 0}>
          <section class="dev-resources__group" aria-label="Can't be cleaned up">
            <div class="dev-resources__group-header">
              <Lock class="dev-resources__icon" aria-hidden="true" />
              <Text as="h3" variant="overline">
                Can’t be cleaned up
              </Text>
            </div>
            <ul class="dev-resources__list">
              <For each={blocked()}>
                {(candidate) => (
                  <li class="dev-resources__blocked-row">
                    <span class="dev-resources__row-title">
                      <span
                        class="dev-resources__code dev-resources__truncate"
                        title={candidate.title}
                      >
                        {candidate.title}
                      </span>
                    </span>
                    <span class="dev-resources__row-detail">
                      {(() => {
                        const check = worktreeState(candidate.id)
                        if (check?.state === 'blocked') return check.reasons.join(' · ')
                        if (check?.state === 'failed') return check.error.message
                        return ''
                      })()}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </Show>

      <div class="dev-resources__setting-line">
        <span class="dev-resources__row-main">
          <span class="dev-resources__row-title">When something qualifies</span>
          <span class="dev-resources__row-detail">
            {props.mode === 'off'
              ? 'Clean-up suggestions are off.'
              : 'ADEA asks before stopping anything it didn’t start.'}
          </span>
        </span>
        <Button type="button" variant="outline" size="sm" onClick={props.onOpenSettings}>
          Settings
        </Button>
      </div>

      <div class="dev-resources__footer">
        <span class="dev-resources__row-main">
          <span class="dev-resources__row-title">
            {freedDisk() > 0 && freedMemory() > 0
              ? `Frees about ${formatSize(freedDisk())} of disk and ${formatSize(freedMemory())} of memory`
              : freedDisk() > 0
                ? `Frees about ${formatSize(freedDisk())} of disk`
                : freedMemory() > 0
                  ? `Frees about ${formatSize(freedMemory())} of memory`
                  : 'Select what to clean up'}
          </span>
          <span class="dev-resources__row-detail">{chosen().length} selected</span>
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running()}
          onClick={props.onBack}
        >
          Cancel
        </Button>
        <ActionButton
          type="button"
          variant="destructive"
          size="sm"
          busy={running()}
          busyLabel="Cleaning up"
          tooltip="Runs each selected item after checking it again"
          disabled={chosen().length === 0 || running()}
          onClick={() => void runSelected()}
        >
          Clean up {chosen().length} {chosen().length === 1 ? 'item' : 'items'}
        </ActionButton>
      </div>
    </section>
  )
}
