/*
 * How do you want to work? (adea#334). One mode for every machine that can run it, or a machine's
 * own: Local (best with GitButler), Worktree (git) or Sandbox (Docker Sandboxes). Each machine
 * shows what the mode needs there through the shared prerequisite manager (#330), the same list
 * Settings › Machines › Execution shows; approved installs run on every machine at once and a
 * failure on one machine stays on that machine, with its own retry. Continue stores each
 * machine's default through the machine settings (#337) once at least one machine is ready.
 */
import { ExecutionModeIcon } from '@adea-ai/dev-view/execution-mode'
import {
  executionAccess,
  hasPrerequisites,
  localPlatform,
  machineAccess,
  readMachineExecution,
  withPrerequisites,
  writeMachineDefault,
  type LocalExecutionPreferences,
  type MachineExecutionSnapshot,
  type MachineTarget,
} from '@adea-ai/dev-view/machine-execution'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  machinePrerequisiteSnapshot,
  MachinePrerequisiteList,
  PREREQUISITE_LABELS,
  type ApplyOutcome,
  type PrerequisiteFleet,
} from '@adea-ai/dev-view/prerequisites'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import {
  EXECUTION_MODE_LABELS,
  EXECUTION_MODES,
  type ExecutionMode,
  type ExecutionModeCapability,
} from '@adea-ai/types/execution-mode'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createEffect, createMemo, createSignal, flush, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { canContinueWith, type HostReadiness } from './model'
import { StageActions } from './stage-actions'

/** Each mode in a few words, with what it pairs with and what it costs. */
export const MODE_CHOICES: readonly Readonly<{
  mode: ExecutionMode
  pairs: string
  tradeoff: string
  recommended?: true
}>[] = [
  {
    mode: 'local',
    pairs: 'With GitButler',
    tradeoff: 'Works in your folder. Fast, nothing copied.',
    recommended: true,
  },
  {
    mode: 'worktree',
    pairs: 'With Git',
    tradeoff: 'Each session gets its own checkout. Uses more disk.',
  },
  {
    mode: 'sandbox',
    pairs: 'With Docker Sandboxes',
    tradeoff: 'Each session runs isolated. Slower to start.',
  },
]

/**
 * The choices as This computer offers them: GitButler does not run on Windows, so there Local is
 * plain git in your folder and Worktree is recommended, as the default `auto` resolves (adea#327).
 * Local pairs with GitButler only where GitButler is installed; without it Local is plain git in
 * your folder, and says so (#348 Q01).
 */
export function modeChoices(
  platform: string | undefined,
  gitbutlerInstalled = true
): typeof MODE_CHOICES {
  if (platform !== 'win32')
    return gitbutlerInstalled
      ? MODE_CHOICES
      : MODE_CHOICES.map((choice) =>
          choice.mode === 'local' ? { ...choice, pairs: 'With Git' } : choice
        )
  return MODE_CHOICES.map((choice) =>
    choice.mode === 'local'
      ? { mode: 'local', pairs: 'With Git', tradeoff: choice.tradeoff }
      : choice.mode === 'worktree'
        ? { ...choice, recommended: true as const }
        : choice
  )
}

/** The mode the choices recommend. */
function recommendedMode(choices: typeof MODE_CHOICES): ExecutionMode {
  return choices.find((choice) => choice.recommended)?.mode ?? 'local'
}

const READINESS: Readonly<Record<HostReadiness, { label: string; tone: StatusTone }>> = {
  ready: { label: 'Ready', tone: 'success' },
  needs_setup: { label: 'Needs setup', tone: 'warning' },
  unsupported: { label: 'Not available', tone: 'neutral' },
  offline: { label: 'Offline', tone: 'danger' },
  checking: { label: 'Checking', tone: 'pending' },
}

/** A machine's readiness for a mode, from its capabilities with its prerequisites. */
export function executionReadiness(
  target: Pick<MachineTarget, 'off'>,
  capability: ExecutionModeCapability | undefined
): HostReadiness {
  if (target.off) return 'offline'
  if (!capability) return 'checking'
  if (capability.state === 'ready') return 'ready'
  if (capability.state === 'needs_setup') return 'needs_setup'
  return capability.reason === 'host_offline' ? 'offline' : 'unsupported'
}

const runtimeReady = (runtime: DevRuntimeService | undefined) =>
  runtime?.state().status === 'ready' && runtime.preferenceScope?.() !== undefined

export function ExecutionStage(props: {
  targets: readonly MachineTarget[]
  runtime?: DevRuntimeService
  local: LocalExecutionPreferences
  fleet: PrerequisiteFleet
  /** This computer's GitButler state, for its Local and Worktree rules. */
  gitbutlerStatus?: () => Promise<GitButlerState>
  mode: ExecutionMode | null
  overrides: Readonly<Record<string, ExecutionMode>>
  onChange: (mode: ExecutionMode, overrides: Readonly<Record<string, ExecutionMode>>) => void
  onDone: () => void
  onSkip: () => void
  onBack: () => void
}): JSX.Element {
  const [snapshots, setSnapshots] = createSignal<
    Readonly<Record<string, MachineExecutionSnapshot>>
  >({})
  const [readFailed, setReadFailed] = createSignal<ReadonlySet<string>>(new Set())
  const [installing, setInstalling] = createSignal(false)
  const [outcomes, setOutcomes] = createSignal<readonly ApplyOutcome[]>([])
  const [saving, setSaving] = createSignal(false)
  const [errors, setErrors] = createSignal<Readonly<Record<string, string>>>({})
  const ids = () => props.targets.map((target) => target.id)
  /** This computer's OS: Windows when its runtime says GitButler cannot run there. */
  const platform = () =>
    localPlatform(
      snapshots().local?.gitbutler,
      typeof navigator !== 'undefined' ? navigator.platform : undefined
    )
  /** Whether This computer has GitButler; until its state is read, Local reads as plain git. */
  const gitbutlerInstalled = () => snapshots().local?.gitbutler?.gitbutler.state === 'installed'
  const choices = createMemo(() => modeChoices(platform(), gitbutlerInstalled()))
  const mode = (): ExecutionMode => props.mode ?? recommendedMode(choices())
  const modeOf = (id: string): ExecutionMode => props.overrides[id] ?? mode()

  const read = async (target: MachineTarget) => {
    try {
      const snapshot = await readMachineExecution(target, {
        local: props.local,
        ...(props.gitbutlerStatus ? { gitbutlerStatus: props.gitbutlerStatus } : {}),
        ...(typeof navigator !== 'undefined' ? { browserPlatform: navigator.platform } : {}),
      })
      setSnapshots((current) => ({ ...current, [target.id]: snapshot }))
    } catch {
      setReadFailed((current) => new Set([...current, target.id]))
    }
  }
  // Each machine once, as it arrives: a setup resumed here starts before the machine list is in.
  const seen = new Set<string>()
  createEffect(
    () => props.targets,
    (targets) => {
      const arrived = targets.filter((target) => !seen.has(target.id))
      if (arrived.length === 0) return
      for (const target of arrived) {
        seen.add(target.id)
        void read(target)
      }
      // A recheck, never an install: a resumed setup finds what is already there.
      void props.fleet.refresh(
        arrived.filter(hasPrerequisites).map((target) => target.id),
        { recheck: true }
      )
    }
  )

  const capabilities = (id: string) => {
    const snapshot = snapshots()[id]
    if (!snapshot) return undefined
    const report = props.fleet.state(id).report
    return withPrerequisites(
      snapshot.capabilities,
      report ? machinePrerequisiteSnapshot(id, report) : undefined
    )
  }
  const readiness = (target: MachineTarget): HostReadiness =>
    readFailed().has(target.id) && !snapshots()[target.id]
      ? 'offline'
      : executionReadiness(target, capabilities(target.id)?.[modeOf(target.id)])
  const allReadiness = createMemo(() => props.targets.map(readiness))

  /** The approved installs the chosen modes still need, every machine planned on its own. */
  const plans = () =>
    props.fleet
      .plan(ids(), mode(), props.overrides)
      .filter((plan) => plan.compatible && plan.installs.length > 0)
  const installSummary = () =>
    plans()
      .map((plan) => {
        const title = props.targets.find((target) => target.id === plan.machineId)?.title ?? ''
        return `${plan.installs.map((id) => PREREQUISITE_LABELS[id]).join(', ')} on ${title}`
      })
      .join('; ')
  let installButton: HTMLButtonElement | undefined
  let continueButton: HTMLButtonElement | undefined
  // A button is disabled while it works, which takes focus off it. Once it is done focus goes back
  // to it, or on to Continue when nothing is left to install, unless the person moved on.
  const returnFocus = (to: HTMLButtonElement | undefined) => {
    flush()
    const active = document.activeElement
    if (active && active !== document.body) return
    ;(to?.isConnected ? to : continueButton)?.focus()
  }
  const installAll = async () => {
    if (installing()) return
    setInstalling(true)
    try {
      setOutcomes(await props.fleet.apply(plans()))
    } finally {
      setInstalling(false)
      returnFocus(installButton)
    }
  }
  const failedOn = (id: string) =>
    outcomes().some((outcome) => outcome.machineId === id && outcome.result === 'failed')
  // Failures are toasts, so the machine rows keep their place; a failed row keeps its
  // prerequisites list, where Retry is.
  createNoticeToast(
    () =>
      props.targets
        .filter((target) => failedOn(target.id))
        .map((target) => `Setup did not finish on ${target.title}.`)
        .join(' '),
    { key: 'execution-setup-failed' }
  )
  createNoticeToast(
    () =>
      props.targets
        .filter((target) => errors()[target.id])
        .map((target) => `${target.title}: ${errors()[target.id]}`)
        .join(' '),
    { key: 'execution-save-failed' }
  )

  const choose = (next: ExecutionMode) => props.onChange(next, props.overrides)
  const override = (id: string, next: ExecutionMode) => {
    const { [id]: _previous, ...rest } = props.overrides
    props.onChange(mode(), next === mode() ? rest : { ...rest, [id]: next })
  }

  /** Stores each machine's default where it can run its mode; the rest keep theirs. */
  const save = async () => {
    if (saving()) return
    setSaving(true)
    setErrors({})
    const failures: Record<string, string> = {}
    await Promise.all(
      props.targets.map(async (target) => {
        const snapshot = snapshots()[target.id]
        const chosen = modeOf(target.id)
        if (!snapshot || readiness(target) === 'unsupported' || readiness(target) === 'offline')
          return
        if (snapshot.defaultMode === chosen && snapshot.origin === 'stored') return
        const access = executionAccess(target, machineAccess(target, runtimeReady(props.runtime)))
        if (!access.writable) return
        try {
          await writeMachineDefault(
            target,
            chosen,
            // What the person sees decides: Sandbox reads its Docker Sandboxes check (adea#336).
            {
              ...snapshot,
              capabilities: capabilities(target.id) ?? snapshot.capabilities,
            },
            {
              local: props.local,
              ...(props.runtime ? { runtime: props.runtime } : {}),
            },
            access
          )
        } catch (error) {
          failures[target.id] =
            error instanceof Error && error.message ? error.message : 'Not saved.'
        }
      })
    )
    setSaving(false)
    setErrors(failures)
    if (Object.keys(failures).length < props.targets.length) props.onDone()
    else returnFocus(continueButton)
  }

  const modeOptions = (id: string) =>
    EXECUTION_MODES.map((value) => ({
      value,
      label: EXECUTION_MODE_LABELS[value],
      icon: <ExecutionModeIcon mode={value} class="size-3.5" />,
      disabled: capabilities(id)?.[value].state === 'unsupported',
    }))

  return (
    <div class="flex flex-col gap-4" data-onboarding-execution>
      <RadioGroup
        aria-label="Execution mode"
        value={mode()}
        onChange={(value) => choose(value as ExecutionMode)}
      >
        <For each={choices()}>
          {(choice) => (
            <RadioGroupItem
              variant="card"
              value={choice.mode}
              data-mode-choice={choice.mode}
              media={<ExecutionModeIcon mode={choice.mode} class="size-4" />}
              label={
                choice.recommended
                  ? `${EXECUTION_MODE_LABELS[choice.mode]} (recommended)`
                  : EXECUTION_MODE_LABELS[choice.mode]
              }
              description={`${choice.pairs}. ${choice.tradeoff}`}
            />
          )}
        </For>
      </RadioGroup>

      <ul class="flex flex-col gap-2" aria-label="Machines">
        <For each={props.targets}>
          {(target) => (
            <li
              class="flex flex-col gap-2 rounded-lg border border-border p-3"
              data-execution-machine={target.id}
              data-readiness={readiness(target)}
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1 truncate text-sm font-medium">{target.title}</span>
                <Show when={props.targets.length > 1}>
                  <ChoiceGroup
                    aria-label={`Mode on ${target.title}`}
                    size="xs"
                    value={modeOf(target.id)}
                    options={modeOptions(target.id)}
                    onChange={(next) => override(target.id, next)}
                  />
                </Show>
                <StatusChip
                  tone={READINESS[readiness(target)].tone}
                  label={READINESS[readiness(target)].label}
                />
              </div>
              <Show
                when={(() => {
                  const capability = capabilities(target.id)?.[modeOf(target.id)]
                  return capability && capability.state !== 'ready' ? capability.hint : undefined
                })()}
              >
                {(hint) => (
                  <Text variant="caption" tone="muted">
                    {hint()}
                  </Text>
                )}
              </Show>
              <Show
                when={
                  readiness(target) === 'needs_setup' ||
                  failedOn(target.id) ||
                  props.fleet.state(target.id).error
                }
              >
                <MachinePrerequisiteList
                  fleet={props.fleet}
                  machineId={target.id}
                  mode={modeOf(target.id)}
                />
              </Show>
            </li>
          )}
        </For>
      </ul>

      <Show when={plans().length > 0}>
        <div class="flex flex-wrap items-center gap-3" data-onboarding-install-all>
          <Button
            ref={(element) => (installButton = element)}
            type="button"
            variant="outline"
            size="sm"
            disabled={installing()}
            onClick={() => void installAll()}
          >
            <Show when={installing()} fallback="Install what's needed">
              <Spinner size="inline" label="Installing" />
            </Show>
          </Button>
          <Text variant="caption" tone="muted">
            {installSummary()}
          </Text>
        </div>
      </Show>

      <StageActions
        onBack={props.onBack}
        onSkip={props.onSkip}
        primary="Continue"
        busy={saving()}
        primaryRef={(element) => (continueButton = element)}
        disabled={!canContinueWith(allReadiness())}
        note={canContinueWith(allReadiness()) ? undefined : 'Get one machine ready, or skip.'}
        onPrimary={() => void save()}
      />
    </div>
  )
}
