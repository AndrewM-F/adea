/*
 * Project actions (adea#396): the palette of a worktree's repository-defined actions. Type to find
 * an action; Enter runs it when it is approved, or shows what it would run so it can be approved.
 * The detail beside the list shows the exact argv, folder and environment names, the approval
 * state, and the newest run's output with Stop and Run again. Loaded on first use.
 */
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type {
  ProjectAction,
  ProjectActionRun,
  ProjectActionSet,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { Terminal, type TerminalStatus } from '@adea-ai/ui/components/composites/terminal'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandHint,
  CommandInput,
  CommandItem,
  CommandList,
} from '@adea-ai/ui/components/ui/command'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { For, Show, createMemo, createSignal, onSettled, untrack } from 'solid-js'

import { createOutcome } from '../sidebar/dialog-outcome'
import type { Execute } from '../sidebar/runtime-actions'
import {
  actionStatus,
  anyRunning,
  commandPreview,
  exampleManifest,
  groupActions,
  keepSelection,
  latestRuns,
} from './project-actions-model'
import {
  approveProjectActions,
  cancelProjectActionRun,
  configureProjectActions,
  listProjectActionRuns,
  listProjectActions,
  runProjectAction,
  type ProjectActionsTarget,
} from './project-actions-runtime'

const POLL_MS = 1_000

export type ProjectActionsDialogProps = Readonly<{
  runtime: Execute
  scope: Scope
  target: ProjectActionsTarget
  /** The worktree or checkout, as the sidebar names it. */
  label: string
  onClose: () => void
}>

function terminalStatus(run: ProjectActionRun): TerminalStatus {
  if (run.state === 'running') return { state: 'running' }
  if (run.state === 'cancelled') return { state: 'cancelled' }
  return { state: 'exited', code: run.exitCode ?? (run.state === 'failed' ? 1 : 0) }
}

/** The palette's value of an action's row. */
const itemValue = (action: ProjectAction | undefined) => action && `${action.label} ${action.id}`

export function ProjectActionsDialog(props: ProjectActionsDialogProps) {
  const [set, setSet] = createSignal<ProjectActionSet>()
  const [runs, setRuns] = createSignal<readonly ProjectActionRun[]>([])
  const [selectedId, setSelectedId] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'project-actions' })
  const [busy, setBusy] = createSignal(false)
  const [loaded, setLoaded] = createSignal(false)

  const latest = createMemo(() => latestRuns(runs()))
  const selected = createMemo(() => set()?.actions.find((action) => action.id === selectedId()))
  const selectedRun = createMemo(() => {
    const id = selectedId()
    return id ? latest().get(id) : undefined
  })

  const runningRun = () => {
    const run = selectedRun()
    return run?.state === 'running' ? run : undefined
  }

  const applySet = (next: ProjectActionSet) => {
    setSet(next)
    setSelectedId(keepSelection(next, selectedId()))
  }

  const refreshRuns = async () => {
    const result = await listProjectActionRuns(props.runtime, props.scope, props.target)
    if (result.ok) setRuns(result.value)
  }

  const load = async () => {
    const result = await listProjectActions(props.runtime, props.scope, props.target)
    if (result.ok) {
      applySet(result.value)
      setError(undefined)
    } else setError(result.message)
    await refreshRuns()
    setLoaded(true)
  }

  const pollRunningAction = () => {
    if (anyRunning(runs())) void refreshRuns()
  }
  onSettled(() => {
    void load()
    // Reads the runs while one is going and the window is visible, including passive watching
    // with no input. A hidden window keeps no timer and catches up once when shown again.
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = () => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    }
    const start = () => {
      if (timer !== undefined || document.visibilityState === 'hidden') return
      timer = setInterval(pollRunningAction, POLL_MS)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        stop()
        return
      }
      if (timer === undefined) {
        pollRunningAction()
        start()
      }
    }
    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  })

  // Approve setup gives way to the switch it turns on, and the switch waits for its save.
  let setupRow: HTMLElement | undefined
  const holdBusy = keepFocusWhile(setBusy, () =>
    setupRow?.querySelector<HTMLElement>('button, input, [role="switch"]')
  )

  // Work can outlive the dialog: its failure is still said.
  const outcome = createOutcome(setError)
  const act = async (work: () => Promise<string | undefined>) => {
    if (busy()) return
    holdBusy(true)
    // Cleared first, so the same failure twice toasts twice.
    setError(undefined)
    try {
      outcome(await work())
    } finally {
      holdBusy(false)
    }
  }

  const start = (action: ProjectAction) =>
    act(async () => {
      const result = await runProjectAction(props.runtime, props.scope, props.target, action)
      if (!result.ok) {
        // A refused run re-reads the actions: the manifest or an approval may have moved.
        await load()
        return `${action.label} did not start: ${result.message}`
      }
      setRuns((current) => [result.value, ...current])
      return undefined
    })

  const approve = (action: ProjectAction, runAfter: boolean) =>
    act(async () => {
      const current = set()
      if (current?.manifest.state !== 'valid') return 'The actions could not be read.'
      const result = await approveProjectActions(props.runtime, props.scope, props.target, {
        manifestDigest: current.manifest.digest,
        actionIds: [action.id],
        worktreeSetup: false,
      })
      if (!result.ok) {
        await load()
        return `${action.label} was not approved: ${result.message}`
      }
      applySet(result.value)
      const approved = result.value.actions.find((candidate) => candidate.id === action.id)
      if (runAfter && approved?.approval === 'approved') {
        const started = await runProjectAction(props.runtime, props.scope, props.target, approved)
        if (!started.ok) return `${action.label} did not start: ${started.message}`
        setRuns((runsNow) => [started.value, ...runsNow])
      }
      return undefined
    })

  const approveSetup = () =>
    act(async () => {
      const current = set()
      if (current?.manifest.state !== 'valid') return 'The actions could not be read.'
      const result = await approveProjectActions(props.runtime, props.scope, props.target, {
        manifestDigest: current.manifest.digest,
        actionIds: [],
        worktreeSetup: true,
      })
      if (!result.ok) return `The worktree setup was not approved: ${result.message}`
      applySet(result.value)
      return undefined
    })

  const setSetupOn = (on: boolean) =>
    act(async () => {
      const current = set()
      if (!current) return undefined
      const result = await configureProjectActions(props.runtime, props.scope, props.target, {
        ...current.overrides,
        worktreeSetup: on ? 'repository' : 'off',
      })
      if (!result.ok) return `The setting was not saved: ${result.message}`
      applySet(result.value)
      return undefined
    })

  const stop = (run: ProjectActionRun) =>
    act(async () => {
      const result = await cancelProjectActionRun(props.runtime, props.scope, props.target, run.id)
      if (!result.ok) return `${run.label} could not be stopped: ${result.message}`
      await refreshRuns()
      return undefined
    })

  /** Enter in the palette: an approved action runs; any other shows what approving it means. */
  const choose = (action: ProjectAction) => {
    setSelectedId(action.id)
    const run = latest().get(action.id)
    if (action.approval === 'approved' && !action.disabled && run?.state !== 'running')
      void start(action)
  }

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title="Project actions"
      description={`${props.label} · .adea/actions.json`}
      size="settings"
    >
      {/* The settings-size shell pads only its header band; the body takes the shared
          settings-panel padding and scrolls inside the dialog. */}
      <div
        class="conventional-settings-panel relative flex flex-col gap-4"
        data-dev-project-actions=""
      >
        <Show when={loaded()} fallback={<LoadingBar label="Reading the project's actions" />}>
          <Show when={set()}>
            {(current) => (
              <>
                <Show when={current().manifest.state === 'absent'}>
                  <Text as="p" tone="muted">
                    This repository has no actions yet. Commit a .adea/actions.json like this one
                    and everyone who opens the project sees the same actions. ADEA runs nothing
                    until you approve it on this computer.
                  </Text>
                  <CodeBlock
                    code={exampleManifest}
                    language="json"
                    title=".adea/actions.json"
                    complete
                  />
                </Show>
                <Show
                  when={(() => {
                    const manifest = current().manifest
                    return manifest.state === 'invalid' ? manifest.problems : undefined
                  })()}
                >
                  {(problems) => (
                    <div class="flex flex-col gap-1" data-dev-project-actions-problems="">
                      <Text as="p">.adea/actions.json has problems. Nothing in it can run.</Text>
                      <ul class="flex flex-col gap-1 text-sm text-muted-foreground">
                        <For each={problems()}>
                          {(problem) => (
                            <li>
                              <code>{problem.path || 'file'}</code>: {problem.message}
                            </li>
                          )}
                        </For>
                      </ul>
                    </div>
                  )}
                </Show>
                <Show when={current().worktreeSetup}>
                  {(setup) => (
                    <section
                      aria-label="Worktree setup"
                      class="flex flex-wrap items-center gap-3"
                      data-dev-project-actions-setup=""
                      ref={(element) => {
                        setupRow = element
                      }}
                    >
                      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                        <Text as="span" variant="label">
                          Worktree setup
                        </Text>
                        <Text as="span" variant="caption" tone="muted">
                          Runs {setup().actionIds.join(', ')} in each new worktree ADEA creates.
                        </Text>
                      </div>
                      <Show
                        when={setup().approval === 'approved'}
                        fallback={
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy()}
                            onClick={approveSetup}
                          >
                            {setup().approval === 'changed' ? 'Approve again' : 'Approve setup'}
                          </Button>
                        }
                      >
                        <Switch
                          checked={current().overrides.worktreeSetup !== 'off'}
                          disabled={busy()}
                          aria-label="Run the worktree setup on new worktrees"
                          onChange={(checked: boolean) => void setSetupOn(checked)}
                          children={false}
                        />
                      </Show>
                    </section>
                  )}
                </Show>
                <Show when={current().actions.length > 0}>
                  <div class="grid min-h-0 gap-4 md:grid-cols-2">
                    <Command
                      label="Find an action"
                      loop
                      class="min-h-0"
                      defaultValue={itemValue(untrack(selected))}
                    >
                      <CommandInput placeholder="Run an action…" />
                      <CommandEmpty>No action matches.</CommandEmpty>
                      <CommandList aria-label="Project actions" class="max-h-80">
                        <For each={groupActions(current().actions)}>
                          {(group) => (
                            <CommandGroup heading={group.label}>
                              <For each={group.actions}>
                                {(action) => {
                                  const status = () => actionStatus(action, latest().get(action.id))
                                  return (
                                    <CommandItem
                                      value={itemValue(action)}
                                      keywords={[group.label, ...action.argv]}
                                      onSelect={() => choose(action)}
                                    >
                                      <span class="flex min-w-0 flex-1 flex-col">
                                        <span class="truncate">{action.label}</span>
                                        <span class="truncate font-mono text-xs text-muted-foreground">
                                          {commandPreview(action.argv)}
                                        </span>
                                      </span>
                                      <StatusChip
                                        tone={status().tone}
                                        label={status().label}
                                        {...(status().detail ? { detail: status().detail } : {})}
                                      />
                                    </CommandItem>
                                  )
                                }}
                              </For>
                            </CommandGroup>
                          )}
                        </For>
                      </CommandList>
                      <CommandHint>↑↓ move · Enter run · Esc close</CommandHint>
                    </Command>
                    <Show when={selected()}>
                      {(action) => (
                        <section
                          aria-label={action().label}
                          class="flex min-w-0 flex-col gap-3"
                          data-dev-project-action-detail=""
                        >
                          <Heading as="h3" size="subsection">
                            <span class="block truncate" title={action().label}>
                              {action().label}
                            </span>
                          </Heading>
                          <CodeBlock
                            code={commandPreview(action().argv)}
                            title={action().cwd ? `in ${action().cwd}` : 'in the worktree root'}
                            size="sm"
                            wrap
                            complete
                          />
                          <Show when={action().envKeys.length > 0}>
                            <Text as="p" variant="caption" tone="muted">
                              Passes these variables from this computer:{' '}
                              {action().envKeys.join(', ')}
                            </Text>
                          </Show>
                          <Show when={action().approval !== 'approved'}>
                            <div class="flex flex-col gap-1">
                              <Text as="p">
                                {action().approval === 'changed'
                                  ? 'This action changed since you approved it'
                                  : 'Approve before it runs'}
                              </Text>
                              <Text as="p" variant="caption" tone="muted">
                                The approval is for this repository on this computer and this exact
                                command. If .adea/actions.json changes it, ADEA asks again.
                              </Text>
                            </div>
                          </Show>
                          {/* One button for every state, so the keyboard stays on it from Run to Stop
                              and back. `act` ignores a press while one is being answered. */}
                          <div class="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              variant={runningRun() ? 'outline' : 'default'}
                              disabled={!runningRun() && action().disabled}
                              aria-busy={busy() ? 'true' : undefined}
                              onClick={() => {
                                const run = runningRun()
                                if (run) void stop(run)
                                else if (action().approval === 'approved') void start(action())
                                else void approve(action(), true)
                              }}
                            >
                              {runningRun()
                                ? 'Stop'
                                : action().approval !== 'approved'
                                  ? 'Approve and run'
                                  : selectedRun()
                                    ? 'Run again'
                                    : 'Run'}
                            </Button>
                          </div>
                          <Show when={selectedRun()}>
                            {(run) => (
                              <>
                                <Show when={run().failure}>
                                  {(failure) => (
                                    <Text as="p" variant="caption" role="status">
                                      {failure()}
                                    </Text>
                                  )}
                                </Show>
                                <Terminal
                                  output={run().log}
                                  command={commandPreview(action().argv)}
                                  status={terminalStatus(run())}
                                  size="sm"
                                  maxHeight="16rem"
                                  wrap
                                />
                              </>
                            )}
                          </Show>
                        </section>
                      )}
                    </Show>
                  </div>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </ModalDialog>
  )
}
