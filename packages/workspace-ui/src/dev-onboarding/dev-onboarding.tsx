/*
 * Dev view setup (adea#333-#335): six short stages in the empty Dev view, before the first
 * project. Welcome, Where, How, Agents, Make ADEA yours, First project. Every stage but Welcome
 * can be skipped, the whole setup can be skipped from any stage, and leaving it anywhere resumes
 * there. Each stage reuses what Settings › Machines and Appearance already ship (the machine
 * directory and Add machine picker, the machine execution services and prerequisite manager, the
 * per-machine harness controller, the existing preference stores), so the setup holds no second
 * copy of any setting and installs nothing twice.
 *
 * The chat first run (#189) is not touched: it shows for projects that have no session yet, and
 * this setup only for a workspace with no project at all.
 */
import { createGitButlerClient } from '@adea-ai/dev-view/gitbutler'
import {
  createMachineHarnessesController,
  type MachineHarnessesController,
} from '@adea-ai/dev-view/machines'
import {
  listMachines,
  machineTargets,
  type LocalExecutionPreferences,
  type MachineTarget,
} from '@adea-ai/dev-view/machine-execution'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  createPrerequisiteFleet,
  machinePrerequisitePort,
  type PrerequisiteFleet,
} from '@adea-ai/dev-view/prerequisites'
import { ExecutionModeIcon } from '@adea-ai/dev-view/execution-mode'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { EXECUTION_MODE_LABELS, type ExecutionMode } from '@adea-ai/types/execution-mode'
import { LOCAL_FOLDER_HOST_ID, type FolderHostId } from '@adea-ai/types/machine-host'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { Box, Layers, Network } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { AgentsStage } from './agents-stage'
import { announceDevDiscovery } from './progress'
import { ExecutionStage } from './execution-stage'
import { firstProjectCaption, type FirstProjectAdapter } from './first-project'
import { MachinesStage } from './machines-stage'
import {
  advanceDevOnboarding,
  backDevOnboarding,
  DEV_ONBOARDING_STAGES,
  dismissDevOnboarding,
  finishDevOnboarding,
  modeFor,
  openDevOnboarding,
  openingFirstProject,
  readDevOnboarding,
  resolveSetupMachines,
  resumeDevOnboarding,
  showsDevOnboarding,
  writeDevOnboarding,
  type DevOnboardingStage,
  type DevOnboardingState,
} from './model'
import { PersonalizeStage, type AppearanceModePort } from './personalize-stage'
import { StageActions } from './stage-actions'

type SetupStorage = Pick<Storage, 'getItem' | 'setItem'>

export type DevOnboardingProps = Readonly<{
  runtime?: DevRuntimeService | undefined
  /** This computer's execution preferences (the device's settings provider). */
  local: LocalExecutionPreferences
  firstProject: FirstProjectAdapter
  /** Dev view's own empty state, shown once the setup is finished or skipped. */
  fallback: JSX.Element
  theme?: AppearanceModePort | undefined
  openLink?: (url: string) => void
  storage?: SetupStorage
  /** Overrides for tests: the machine list, the prerequisite fleet and the harness controller. */
  listTargets?: () => Promise<readonly MachineTarget[]>
  prerequisites?: PrerequisiteFleet
  harnesses?: MachineHarnessesController
  /** Override for tests: This computer's GitButler state. */
  gitbutlerStatus?: () => Promise<GitButlerState>
}>

const TITLES: Readonly<Record<DevOnboardingStage, string>> = {
  welcome: 'Welcome to Dev view',
  machines: 'Where do you want to work?',
  execution: 'How do you want to work?',
  agents: 'Which agents do you use?',
  personalize: 'Make ADEA yours',
  project: 'Open your first project',
}

const LOCAL_ONLY: readonly FolderHostId[] = [LOCAL_FOLDER_HOST_ID]

const runtimeReady = (runtime: DevRuntimeService | undefined) =>
  runtime?.state().status === 'ready' && runtime.preferenceScope?.() !== undefined

/** How often the machine list is read again while Where is open, so an added machine shows. */
const MACHINE_POLL_MS = 4_000

export function DevOnboarding(props: DevOnboardingProps): JSX.Element {
  const [state, setState] = createSignal<DevOnboardingState>(
    untrack(() => openDevOnboarding(readDevOnboarding(props.storage)))
  )
  // The newest state, written through at once: a signal read in the same tick still answers the
  // committed value, and two updates from one click must build on each other.
  let latest = untrack(state)
  const update = (change: (current: DevOnboardingState) => DevOnboardingState) => {
    latest = change(latest)
    setState(latest)
    writeDevOnboarding(latest, props.storage)
  }
  onSettled(() => {
    // The opened state (a new setup now under way) is stored at once.
    writeDevOnboarding(latest, props.storage)
  })

  const [targets, setTargets] = createSignal<readonly MachineTarget[]>()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const readTargets = async () => {
    const list = props.listTargets
      ? await props.listTargets().catch(() => machineTargets({}))
      : machineTargets({
          ...(runtimeReady(props.runtime)
            ? await listMachines(props.runtime).catch(() => ({ ssh: [], direct: [], peers: [] }))
            : {}),
          ...(typeof navigator !== 'undefined' ? { localPlatform: navigator.platform } : {}),
        })
    if (disposed) return
    setTargets(list)
  }
  onSettled(() => {
    void readTargets()
    const timer = setInterval(() => {
      if (state().stage === 'machines') void readTargets()
    }, MACHINE_POLL_MS)
    // onSettled takes its cleanup as a return value: onCleanup inside it halts Solid's dev build.
    return () => clearInterval(timer)
  })

  /** The setup's machines as today's directory lists them: one entry per machine. */
  const machines = createMemo(() => {
    const list = targets()
    return list ? resolveSetupMachines(state().machines, list) : LOCAL_ONLY
  })
  const selectedTargets = createMemo(() => {
    const list = targets() ?? machineTargets({})
    return machines().flatMap((id) => {
      const target = list.find((candidate) => candidate.id === id)
      return target ? [target] : []
    })
  })

  const fleet = createMemo(
    () =>
      props.prerequisites ??
      createPrerequisiteFleet({
        port: (machineId) =>
          runtimeReady(props.runtime) && props.runtime
            ? machinePrerequisitePort(props.runtime, machineId)
            : undefined,
      })
  )
  const harnesses = createMemo(
    () =>
      props.harnesses ??
      (props.runtime ? createMachineHarnessesController({ runtime: props.runtime }) : undefined)
  )
  const gitbutler = createMemo(() =>
    runtimeReady(props.runtime) && props.runtime ? createGitButlerClient(props.runtime) : undefined
  )
  const gitbutlerStatus = (): (() => Promise<GitButlerState>) | undefined => {
    if (props.gitbutlerStatus) return props.gitbutlerStatus
    const client = gitbutler()
    return client ? () => client.status() : undefined
  }

  const advance = (outcome: 'done' | 'skipped') =>
    update((current) => advanceDevOnboarding(current, outcome))
  const back = () => update(backDevOnboarding)
  const stageIndex = () => DEV_ONBOARDING_STAGES.indexOf(state().stage)
  // The button that changed the stage goes with it, which left the keyboard at the top of the
  // window. The setup itself takes the focus, so Tab carries on in it and its new title is read out.
  let setup: HTMLElement | undefined
  createEffect(
    () => state().stage,
    () => {
      if (setup?.isConnected) setup.focus()
    },
    { defer: true }
  )

  // Each step takes the button just pressed with it, so focus follows to what replaced it: the
  // next stage's title, or Dev view's own content once the setup is left.
  let title: HTMLHeadingElement | undefined
  let finished: HTMLDivElement | undefined
  createEffect(
    () => ({ shown: showsDevOnboarding(state()), stage: state().stage }),
    (now, before) => {
      if (!before || (now.shown === before.shown && now.stage === before.stage)) return
      const next = now.shown ? title : finished
      next?.focus()
    }
  )

  return (
    <Show
      when={showsDevOnboarding(state())}
      fallback={
        <div
          ref={(element) => (finished = element)}
          class="flex h-full min-h-0 flex-col"
          tabindex={-1}
          data-dev-onboarding="finished"
        >
          <div class="min-h-0 flex-1">{props.fallback}</div>
          <Show when={state().status === 'dismissed'}>
            <div class="flex justify-center pb-6">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => update(resumeDevOnboarding)}
              >
                Resume setup
              </Button>
            </div>
          </Show>
        </div>
      }
    >
      <section
        ref={(element: HTMLElement) => (setup = element)}
        tabindex={-1}
        class="flex h-full min-h-0 flex-col items-center overflow-y-auto px-6 py-10 outline-none"
        aria-labelledby="dev-onboarding-title"
        data-dev-onboarding={state().stage}
      >
        <div class="flex w-full max-w-2xl flex-col gap-6">
          <div class="flex items-center gap-3">
            <Progress
              class="flex-1"
              aria-label="Setup progress"
              value={(stageIndex() / (DEV_ONBOARDING_STAGES.length - 1)) * 100}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => update(dismissDevOnboarding)}
            >
              Skip setup
            </Button>
          </div>
          <Heading
            size="page"
            id="dev-onboarding-title"
            tabindex={-1}
            ref={(element) => (title = element)}
          >
            {TITLES[state().stage]}
          </Heading>
          <Switch>
            <Match when={state().stage === 'welcome'}>
              <Welcome onStart={() => advance('done')} />
            </Match>
            <Match when={state().stage === 'machines'}>
              <MachinesStage
                targets={targets()}
                selected={machines()}
                {...(props.runtime ? { runtime: props.runtime } : {})}
                onChange={(next) => update((current) => ({ ...current, machines: next }))}
              />
              <StageActions
                onBack={back}
                onSkip={() => {
                  update((current) => ({ ...current, machines: LOCAL_ONLY }))
                  advance('skipped')
                }}
                primary="Continue"
                onPrimary={() => {
                  update((current) => ({ ...current, machines: machines() }))
                  advance('done')
                }}
              />
            </Match>
            {/* These read each chosen machine as they open, so a reload waits for the list. */}
            <Match
              when={!targets() && (state().stage === 'execution' || state().stage === 'agents')}
            >
              <LoadingSkeleton label="Finding your machines" count={2} />
            </Match>
            <Match when={state().stage === 'execution'}>
              <ExecutionStage
                targets={selectedTargets()}
                {...(props.runtime ? { runtime: props.runtime } : {})}
                local={props.local}
                fleet={fleet()}
                {...(gitbutlerStatus() ? { gitbutlerStatus: gitbutlerStatus()! } : {})}
                mode={state().execution.mode}
                overrides={state().execution.overrides}
                onChange={(mode, overrides) =>
                  update((current) => ({ ...current, execution: { mode, overrides } }))
                }
                onDone={() => {
                  // The chosen mode is stored even when it was the shown default.
                  update((current) => ({
                    ...current,
                    execution: { ...current.execution, mode: current.execution.mode ?? 'local' },
                  }))
                  advance('done')
                }}
                onSkip={() => advance('skipped')}
                onBack={back}
              />
            </Match>
            <Match when={state().stage === 'agents'}>
              <Show
                when={harnesses()}
                fallback={
                  <>
                    <Text tone="muted">Agents install with ADEA Desktop.</Text>
                    <StageActions
                      onBack={back}
                      primary="Continue"
                      onPrimary={() => advance('skipped')}
                    />
                  </>
                }
              >
                {(controller) => (
                  <AgentsStage
                    targets={selectedTargets()}
                    controller={controller()}
                    {...(props.openLink ? { openLink: props.openLink } : {})}
                    onDone={() => advance('done')}
                    onSkip={() => advance('skipped')}
                    onBack={back}
                  />
                )}
              </Show>
            </Match>
            <Match when={state().stage === 'personalize'}>
              <PersonalizeStage
                theme={props.theme}
                onDone={() => advance('done')}
                onSkip={() => advance('skipped')}
                onBack={back}
              />
            </Match>
            <Match when={state().stage === 'project'}>
              <ProjectStage
                targets={selectedTargets()}
                state={state()}
                adapter={props.firstProject}
                {...(gitbutlerStatus() ? { gitbutlerStatus: gitbutlerStatus()! } : {})}
                onOpen={(machineId) => {
                  update(openingFirstProject)
                  props.firstProject.open(machineId)
                }}
                onSkip={() => {
                  update((current) => finishDevOnboarding(current, 'skipped'))
                  announceDevDiscovery(latest)
                }}
                onBack={back}
              />
            </Match>
          </Switch>
        </div>
      </section>
    </Show>
  )
}

function Welcome(props: { onStart: () => void }): JSX.Element {
  const points = [
    { icon: Layers, text: 'Run agents side by side.' },
    { icon: Box, text: 'Keep each session apart.' },
    { icon: Network, text: 'Work across your machines.' },
  ]
  return (
    <div class="flex flex-col gap-4" data-onboarding-welcome>
      <ul class="flex flex-col gap-3">
        <For each={points}>
          {(point) => (
            <li class="flex items-center gap-3">
              <span class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted">
                <point.icon class="size-4" aria-hidden="true" />
              </span>
              <Text as="span">{point.text}</Text>
            </li>
          )}
        </For>
      </ul>
      <StageActions primary="Get started" onPrimary={props.onStart} />
    </div>
  )
}

/**
 * Open your first project: the machine (one the adapter can open a project on), its mode, and
 * the folder picker. The session starts in the mode the machine resolves, in the default agent
 * (a terminal where none is installed); the caption says so, and names the GitButler offer only
 * where Dev view will make it (#348 Q01).
 */
function ProjectStage(props: {
  targets: readonly MachineTarget[]
  state: DevOnboardingState
  adapter: FirstProjectAdapter
  gitbutlerStatus?: () => Promise<GitButlerState>
  onOpen: (machineId: FolderHostId) => void
  onSkip: () => void
  onBack: () => void
}): JSX.Element {
  const openable = () => props.targets.filter((target) => props.adapter.supports(target.id))
  const [chosen, setChosen] = createSignal<FolderHostId | undefined>()
  const machine = () => openable().find((target) => target.id === chosen()) ?? openable()[0]
  const mode = (target: MachineTarget): ExecutionMode | undefined =>
    modeFor(props.state, target.id) ?? target.storedMode
  const [gitbutlerState, setGitbutlerState] = createSignal<GitButlerState>()
  let stageGone = false
  onCleanup(() => {
    stageGone = true
  })
  onSettled(() => {
    const read = untrack(() => props.gitbutlerStatus)
    if (!read) return
    void read()
      .then((state) => {
        if (!stageGone) setGitbutlerState(() => state)
      })
      .catch(() => undefined)
  })
  return (
    <div class="flex flex-col gap-4" data-onboarding-project>
      <Show
        when={openable().length > 0}
        fallback={
          <Text tone="muted" data-onboarding-project-unsupported>
            Open a project on {props.targets[0]?.title ?? 'your machine'} from the sidebar.
          </Text>
        }
      >
        <RadioGroup
          aria-label="Machine"
          value={machine()?.id ?? ''}
          onChange={(value) => setChosen(() => value as FolderHostId)}
        >
          <For each={openable()}>
            {(target) => (
              <RadioGroupItem
                variant="card"
                value={target.id}
                label={target.title}
                description={(() => {
                  const current = mode(target)
                  return current ? EXECUTION_MODE_LABELS[current] : undefined
                })()}
                media={(() => {
                  const current = mode(target)
                  return current ? <ExecutionModeIcon mode={current} class="size-4" /> : undefined
                })()}
              />
            )}
          </For>
        </RadioGroup>
        <Text variant="caption" tone="muted" data-onboarding-project-caption>
          {firstProjectCaption(machine()?.id, gitbutlerState())}
        </Text>
      </Show>
      <StageActions
        onBack={props.onBack}
        onSkip={props.onSkip}
        skipLabel={openable().length > 0 ? 'Skip' : 'Finish'}
        primary="Choose a folder"
        disabled={!machine()}
        onPrimary={() => {
          const target = machine()
          if (target) props.onOpen(target.id)
        }}
      />
    </div>
  )
}
