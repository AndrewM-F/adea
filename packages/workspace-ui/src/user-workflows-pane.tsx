/*
 * Settings › Machines › Octy › Workflows (adea#400): workflows a person writes for this workspace,
 * kept and run by this computer's agent host (its Control Plane, `user-workflow.*`). A workflow is
 * a named list of steps (an agent step with its prompt, or a person's approval), optional typed
 * inputs, and an optional schedule. Every save is a new version. Run now runs the version shown.
 * A schedule runs unattended only after the person approves that exact version, and saving again
 * withdraws the approval. History lists runs newest first with each step's evidence: a queued or
 * running run can be paused, resumed or cancelled, and an approval step waiting for a person is
 * approved or rejected here, with a reason when the step asks for one. An agent step may declare
 * typed output fields that later prompts use as `{{steps.<id>.<field>}}`; history shows the values
 * it reported. An approval step may have a deadline that fails or rejects the run. A workflow's
 * webhook lets a signed request start its approved version; the secret is shown once when it is
 * set or rotated and never again. Agent steps run as Dev sessions in the checkout the person picks
 * for this computer's step worker.
 *
 * Hidden entirely until the host says it serves workflows, so it stays out of sight on a host
 * from before the capability shipped.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Snippet } from '@adea-ai/ui/components/composites/snippet'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js'

import type {
  UserWorkflow,
  UserWorkflowCheckout,
  UserWorkflowInputValues,
  UserWorkflowRun,
  UserWorkflowStepRun,
  UserWorkflowStepWorker,
  UserWorkflowWebhookSetup,
  UserWorkflowsService,
} from './platform'
import {
  MAX_INPUTS,
  MAX_OUTPUT_FIELDS,
  MAX_STEPS,
  RUN_STATE_LABELS,
  STEP_STATE_LABELS,
  draftFromSpec,
  draftProblems,
  draftStepIds,
  emptyDraft,
  failureText,
  newStep,
  outputLines,
  precheckFields,
  runIsActive,
  runSkipDetail,
  runSummary,
  specFromDraft,
  stepDetail,
  stepSessionId,
  webhookExample,
  workflowErrorMessage,
  workflowTrust,
  type WorkflowDraft,
} from './user-workflows-model'

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const when = (iso: string) => new Date(iso).toLocaleString()
const stepCount = (count: number) => (count === 1 ? '1 step' : `${count} steps`)

type Editing = { workflow?: UserWorkflow; draft: WorkflowDraft }
type RunForm = { workflow: UserWorkflow; values: Record<string, string | boolean> }
/** How often open history is read again while one of its runs is still going. */
const LIVE_HISTORY_MS = 5_000
const stepBadge = (state: UserWorkflowStepRun['state']) =>
  state === 'succeeded'
    ? 'success'
    : state === 'failed'
      ? 'destructive'
      : state === 'waiting' || state === 'running'
        ? 'info'
        : 'outline'

export function UserWorkflowsPane(props: { service: UserWorkflowsService; workspaceId: string }) {
  const [available, setAvailable] = createSignal(false)
  const [workflows, setWorkflows] = createSignal<readonly UserWorkflow[]>()
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'user-workflow-error' })
  const [editing, setEditing] = createSignal<Editing>()
  const [showProblems, setShowProblems] = createSignal(false)
  const [runForm, setRunForm] = createSignal<RunForm>()
  const [historyFor, setHistoryFor] = createSignal<string>()
  const [runs, setRuns] = createSignal<readonly UserWorkflowRun[]>()
  const [webhookSetup, setWebhookSetup] = createSignal<UserWorkflowWebhookSetup>()
  const [worker, setWorker] = createSignal<UserWorkflowStepWorker>()
  const [checkouts, setCheckouts] = createSignal<readonly UserWorkflowCheckout[]>()

  const refresh = async () => {
    try {
      setWorkflows(await props.service.list(props.workspaceId))
    } catch (failure) {
      setWorkflows([])
      setError(workflowErrorMessage(failure))
    }
  }
  // The step worker's state is this computer's own; a host without it just shows no choice.
  const refreshWorker = async () => {
    const [status, list] = await Promise.all([
      props.service.stepWorker(props.workspaceId).catch(() => undefined),
      props.service.checkouts(props.workspaceId).catch(() => []),
    ])
    setWorker(status)
    setCheckouts(list)
  }

  onSettled(() => {
    void props.service.available(props.workspaceId).then((served) => {
      setAvailable(served)
      if (served) {
        void refresh()
        void refreshWorker()
      }
    })
  })

  // Open history with a run still going is read again until it settles, without a skeleton.
  const live = createMemo(
    () => historyFor() !== undefined && (runs() ?? []).some((run) => runIsActive(run))
  )
  createEffect(live, (on) => {
    if (!on) return
    const timer = setInterval(() => {
      const workflowId = historyFor()
      if (!workflowId) return
      void props.service
        .runs(props.workspaceId, workflowId)
        .then((answer) => {
          if (historyFor() === workflowId) setRuns(answer)
        })
        .catch(() => undefined)
      void props.service
        .stepWorker(props.workspaceId)
        .then(setWorker)
        .catch(() => undefined)
    }, LIVE_HISTORY_MS)
    return () => clearInterval(timer)
  })

  const act = async <T,>(key: string, change: () => Promise<T>): Promise<T | undefined> => {
    setBusy(key)
    setError(undefined)
    try {
      return await change()
    } catch (failure) {
      setError(workflowErrorMessage(failure))
      return undefined
    } finally {
      setBusy(undefined)
    }
  }

  const replace = (workflow: UserWorkflow) =>
    setWorkflows((current) => {
      const list = current ?? []
      return list.some((entry) => entry.workflowId === workflow.workflowId)
        ? list.map((entry) => (entry.workflowId === workflow.workflowId ? workflow : entry))
        : [...list, workflow]
    })

  const loadHistory = async (workflowId: string) => {
    setHistoryFor(workflowId)
    setRuns(undefined)
    const answer = await act(`history:${workflowId}`, () =>
      props.service.runs(props.workspaceId, workflowId)
    )
    if (historyFor() === workflowId) setRuns(answer ?? [])
  }

  const startRun = async (workflow: UserWorkflow, values: UserWorkflowInputValues) => {
    const run = await act(`run:${workflow.workflowId}`, () =>
      props.service.run(props.workspaceId, workflow.workflowId, workflow.version, values)
    )
    if (!run) return
    setRunForm(undefined)
    await loadHistory(workflow.workflowId)
  }

  const runNow = (workflow: UserWorkflow) => {
    if (workflow.spec.inputs.length === 0) return void startRun(workflow, {})
    const values: Record<string, string | boolean> = {}
    for (const input of workflow.spec.inputs)
      values[input.name] = input.type === 'boolean' ? false : ''
    setRunForm({ workflow, values })
  }

  const runValues = (form: RunForm): UserWorkflowInputValues | string => {
    const values: Record<string, string | number | boolean> = {}
    for (const input of form.workflow.spec.inputs) {
      const value = form.values[input.name]
      if (input.type === 'boolean') values[input.name] = value === true
      else if (typeof value === 'string' && value.trim()) {
        if (input.type === 'number') {
          const number = Number(value)
          if (!Number.isFinite(number)) return `${input.name} must be a number.`
          values[input.name] = number
        } else values[input.name] = value
      } else if (input.required) return `${input.name} is required.`
    }
    return values
  }

  const changeRun = async (key: string, change: () => Promise<UserWorkflowRun>) => {
    const next = await act(key, change)
    if (next)
      setRuns((current) =>
        (current ?? []).map((entry) => (entry.runId === next.runId ? next : entry))
      )
  }
  const cancelRun = (run: UserWorkflowRun) =>
    changeRun(`cancel:${run.runId}`, () => props.service.cancel(props.workspaceId, run.runId))
  const pauseRun = (run: UserWorkflowRun) =>
    changeRun(`pause:${run.runId}`, () =>
      run.paused
        ? props.service.resume(props.workspaceId, run.runId)
        : props.service.pause(props.workspaceId, run.runId)
    )
  const decide = (
    run: UserWorkflowRun,
    step: UserWorkflowStepRun,
    decision: 'approve' | 'reject',
    note: string
  ) =>
    changeRun(`decide:${run.runId}`, () =>
      props.service.decide(props.workspaceId, run.runId, step.stepId, decision, note)
    )

  const enableWebhook = async (workflow: UserWorkflow) => {
    const setup = await act(`webhook:${workflow.workflowId}`, () =>
      props.service.enableWebhook(props.workspaceId, workflow.workflowId)
    )
    if (!setup) return
    replace(setup.workflow)
    setWebhookSetup(setup)
  }
  const disableWebhook = async (workflow: UserWorkflow) => {
    const next = await act(`webhook:${workflow.workflowId}`, () =>
      props.service.disableWebhook(props.workspaceId, workflow.workflowId)
    )
    if (!next) return
    replace(next)
    if (webhookSetup()?.workflow.workflowId === workflow.workflowId) setWebhookSetup(undefined)
  }

  const chooseCheckout = async (worktreeId: string | null) => {
    const next = await act('worker', () =>
      props.service.setStepWorker(props.workspaceId, worktreeId)
    )
    if (next) setWorker(next)
  }

  const edit = (workflow?: UserWorkflow) => {
    setShowProblems(false)
    setRunForm(undefined)
    setEditing(
      workflow
        ? { workflow, draft: draftFromSpec(workflow.spec, localTimeZone()) }
        : { draft: emptyDraft(localTimeZone()) }
    )
  }
  const update = (change: (draft: WorkflowDraft) => WorkflowDraft) =>
    setEditing((current) => (current ? { ...current, draft: change(current.draft) } : current))
  const problems = createMemo(() => {
    const current = editing()
    return current ? draftProblems(current.draft) : []
  })
  const problem = (field: string) =>
    showProblems() ? problems().find((entry) => entry.field === field)?.message : undefined

  const save = async () => {
    const current = editing()
    if (!current) return
    if (problems().length > 0) return void setShowProblems(true)
    const saved = await act('save', () =>
      props.service.save(
        props.workspaceId,
        specFromDraft(current.draft),
        current.workflow
          ? { workflowId: current.workflow.workflowId, expectedVersion: current.workflow.version }
          : undefined
      )
    )
    if (!saved) return
    replace(saved)
    setEditing(undefined)
  }

  return (
    <Show when={available()}>
      <SettingsSection
        title="Workflows"
        help="Steps you write once and run on this computer’s agent host. A schedule runs on its own only after you approve that version."
      >
        <Show
          when={editing()}
          fallback={
            <Show
              when={workflows()}
              fallback={
                <div class="p-4">
                  <LoadingSkeleton label="Loading workflows" count={2} />
                </div>
              }
            >
              {(list) => (
                <>
                  <StepWorkerRow
                    worker={worker()}
                    checkouts={checkouts()}
                    busy={busy() !== undefined}
                    onChoose={(worktreeId) => void chooseCheckout(worktreeId)}
                  />
                  <Show
                    when={list().length > 0}
                    fallback={
                      <p class="p-4 text-sm text-muted-foreground">
                        No workflows yet. Write one to run the same steps whenever you need them.
                      </p>
                    }
                  >
                    <ul class="divide-y divide-border" aria-label="Workflows">
                      <For each={list()}>
                        {(workflow) => (
                          <li
                            data-slot="user-workflow-row"
                            data-workflow-id={workflow.workflowId}
                            class="flex flex-col gap-3 p-4"
                          >
                            <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                              <div class="flex min-w-0 flex-auto flex-col gap-1">
                                <span class="truncate text-sm font-medium">
                                  {workflow.spec.name}
                                  <span class="text-muted-foreground">
                                    {` · v${workflow.version}`}
                                  </span>
                                </span>
                                <span class="text-sm text-pretty text-muted-foreground contain-inline-size">
                                  {[
                                    stepCount(workflow.spec.steps.length),
                                    workflow.spec.schedule
                                      ? `${workflow.spec.schedule.cron} (${workflow.spec.schedule.timeZone})`
                                      : 'Run by hand',
                                    ...(workflow.nextRunAt
                                      ? [`next ${when(workflow.nextRunAt)}`]
                                      : []),
                                  ].join(' · ')}
                                </span>
                              </div>
                              <div class="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                                <Show when={workflowTrust(workflow) === 'approved'}>
                                  <Badge variant="success">Approved</Badge>
                                </Show>
                                <Show when={workflowTrust(workflow) === 'needs-approval'}>
                                  <Badge variant="warning">Needs approval</Badge>
                                </Show>
                                <Show when={workflow.webhook}>
                                  <Badge variant="outline">Webhook</Badge>
                                </Show>
                                <Button
                                  size="sm"
                                  disabled={busy() !== undefined}
                                  onClick={() => runNow(workflow)}
                                >
                                  <Show when={busy() === `run:${workflow.workflowId}`}>
                                    <Spinner size="inline" label={false} />
                                  </Show>
                                  Run now
                                </Button>
                                <Show when={workflowTrust(workflow) === 'needs-approval'}>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={busy() !== undefined}
                                    onClick={() =>
                                      void act(`approve:${workflow.workflowId}`, () =>
                                        props.service.approve(
                                          props.workspaceId,
                                          workflow.workflowId,
                                          workflow.version,
                                          'unattended'
                                        )
                                      ).then((approved) => approved && replace(approved))
                                    }
                                  >
                                    {workflow.spec.schedule
                                      ? 'Approve schedule'
                                      : 'Approve for webhook'}
                                  </Button>
                                </Show>
                                <Show when={workflowTrust(workflow) === 'approved'}>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy() !== undefined}
                                    onClick={() =>
                                      void act(`approve:${workflow.workflowId}`, () =>
                                        props.service.approve(
                                          props.workspaceId,
                                          workflow.workflowId,
                                          workflow.version,
                                          'revoked'
                                        )
                                      ).then((revoked) => revoked && replace(revoked))
                                    }
                                  >
                                    Revoke approval
                                  </Button>
                                </Show>
                                <Show
                                  when={workflow.webhook}
                                  fallback={
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={busy() !== undefined}
                                      onClick={() => void enableWebhook(workflow)}
                                    >
                                      Set up webhook
                                    </Button>
                                  }
                                >
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy() !== undefined}
                                    onClick={() => void enableWebhook(workflow)}
                                  >
                                    Rotate secret
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy() !== undefined}
                                    onClick={() => void disableWebhook(workflow)}
                                  >
                                    Turn off webhook
                                  </Button>
                                </Show>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={busy() !== undefined}
                                  onClick={() => edit(workflow)}
                                >
                                  Edit
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-expanded={
                                    historyFor() === workflow.workflowId ? 'true' : 'false'
                                  }
                                  onClick={() =>
                                    historyFor() === workflow.workflowId
                                      ? setHistoryFor(undefined)
                                      : void loadHistory(workflow.workflowId)
                                  }
                                >
                                  History
                                </Button>
                              </div>
                            </div>
                            <Show
                              when={
                                webhookSetup()?.workflow.workflowId === workflow.workflowId
                                  ? webhookSetup()
                                  : undefined
                              }
                            >
                              {(setup) => (
                                <WebhookSetupPanel
                                  setup={setup()}
                                  onDone={() => setWebhookSetup(undefined)}
                                />
                              )}
                            </Show>
                            <Show when={runForm()?.workflow.workflowId === workflow.workflowId}>
                              <form
                                aria-label={`Run ${workflow.spec.name}`}
                                autocomplete="off"
                                class="flex flex-col gap-2 rounded-lg border border-border p-3"
                                onSubmit={(event) => {
                                  event.preventDefault()
                                  const form = runForm()
                                  if (!form) return
                                  const values = runValues(form)
                                  if (typeof values === 'string') return void setError(values)
                                  void startRun(form.workflow, values)
                                }}
                              >
                                <For each={workflow.spec.inputs}>
                                  {(input) => (
                                    <SettingsRow
                                      orientation="vertical"
                                      label={
                                        input.required ? `${input.name} (required)` : input.name
                                      }
                                    >
                                      <Show
                                        when={input.type === 'boolean'}
                                        fallback={
                                          <Input
                                            aria-label={input.name}
                                            inputmode={input.type === 'number' ? 'decimal' : 'text'}
                                            value={String(runForm()?.values[input.name] ?? '')}
                                            onInput={(event) => {
                                              const value = event.currentTarget.value
                                              setRunForm((form) =>
                                                form
                                                  ? {
                                                      ...form,
                                                      values: {
                                                        ...form.values,
                                                        [input.name]: value,
                                                      },
                                                    }
                                                  : form
                                              )
                                            }}
                                          />
                                        }
                                      >
                                        <Switch
                                          aria-label={input.name}
                                          checked={runForm()?.values[input.name] === true}
                                          onChange={(checked) =>
                                            setRunForm((form) =>
                                              form
                                                ? {
                                                    ...form,
                                                    values: {
                                                      ...form.values,
                                                      [input.name]: checked,
                                                    },
                                                  }
                                                : form
                                            )
                                          }
                                        />
                                      </Show>
                                    </SettingsRow>
                                  )}
                                </For>
                                <div class="flex items-center gap-2">
                                  <Button type="submit" size="sm" disabled={busy() !== undefined}>
                                    Run
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setRunForm(undefined)}
                                  >
                                    Cancel
                                  </Button>
                                </div>
                              </form>
                            </Show>
                            <Show when={historyFor() === workflow.workflowId}>
                              <Show
                                when={runs()}
                                fallback={
                                  <LoadingSkeleton
                                    label={`Loading ${workflow.spec.name} runs`}
                                    shape="lines"
                                    count={2}
                                  />
                                }
                              >
                                {(history) => (
                                  <Show
                                    when={history().length > 0}
                                    fallback={
                                      <p class="text-sm text-muted-foreground">No runs yet.</p>
                                    }
                                  >
                                    <ul
                                      class="flex flex-col gap-2"
                                      aria-label={`${workflow.spec.name} runs`}
                                    >
                                      <For each={history()}>
                                        {(run) => (
                                          <RunEntry
                                            run={run}
                                            workflow={workflow}
                                            busy={busy() !== undefined}
                                            onCancel={() => void cancelRun(run)}
                                            onPause={() => void pauseRun(run)}
                                            onDecide={(step, decision, note) =>
                                              void decide(run, step, decision, note)
                                            }
                                          />
                                        )}
                                      </For>
                                    </ul>
                                  </Show>
                                )}
                              </Show>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                  <div class="p-4">
                    <Button size="sm" variant="outline" onClick={() => edit()}>
                      New workflow
                    </Button>
                  </div>
                </>
              )}
            </Show>
          }
        >
          {(current) => (
            <WorkflowEditor
              editing={current()}
              busy={busy() !== undefined}
              problem={problem}
              update={update}
              onSave={() => void save()}
              onCancel={() => setEditing(undefined)}
            />
          )}
        </Show>
      </SettingsSection>
    </Show>
  )
}

function StepWorkerRow(props: {
  worker: UserWorkflowStepWorker | undefined
  checkouts: readonly UserWorkflowCheckout[] | undefined
  busy: boolean
  onChoose: (worktreeId: string | null) => void
}) {
  const options = () => [
    { value: '', label: 'Not on this computer' },
    ...(props.checkouts ?? []).map((checkout) => ({
      value: checkout.worktreeId,
      label: checkout.label,
    })),
  ]
  return (
    <Show when={props.worker}>
      {(worker) => (
        <SettingsRow
          label="Agent steps"
          description={
            (props.checkouts ?? []).length === 0
              ? 'Agent steps run here as Dev sessions in this checkout. Add a project in Dev to choose one.'
              : 'Agent steps run here as Dev sessions in this checkout. Open one in Dev to read or continue it.'
          }
        >
          <div class="flex flex-col items-end gap-1">
            <NativeSelect
              aria-label="Checkout for agent steps"
              size="sm"
              disabled={props.busy || (props.checkouts ?? []).length === 0}
              value={worker().worktreeId ?? ''}
              options={options()}
              onChange={(event) => props.onChoose(event.currentTarget.value || null)}
            />
            <Show
              when={worker().current}
              fallback={
                <Show when={worker().last}>
                  {(last) => (
                    <span
                      class="text-sm text-muted-foreground"
                      data-slot="user-workflow-worker-last"
                    >
                      {`Last: ${last().title} · ${
                        last().outcome === 'succeeded'
                          ? 'Done'
                          : `Failed${last().failureCode ? ` (${failureText(last().failureCode!)})` : ''}`
                      } · ${when(last().at)}`}
                    </span>
                  )}
                </Show>
              }
            >
              {(current) => (
                <span
                  class="flex items-center gap-2 text-sm text-muted-foreground"
                  data-slot="user-workflow-worker-current"
                >
                  <Spinner size="inline" label={false} />
                  {`Working on ${current().title}`}
                </span>
              )}
            </Show>
          </div>
        </SettingsRow>
      )}
    </Show>
  )
}

function WebhookSetupPanel(props: { setup: UserWorkflowWebhookSetup; onDone: () => void }) {
  return (
    <section
      aria-label="Webhook setup"
      data-slot="user-workflow-webhook-setup"
      class="flex flex-col gap-3 rounded-lg border border-border p-3"
    >
      <p class="text-sm font-medium">Copy the secret now. It is not shown again.</p>
      <Snippet label="Webhook secret" size="sm" code={props.setup.secret} />
      <p class="text-sm text-muted-foreground">
        A sender on this computer posts JSON to this address. The address can change when the agent
        host restarts.
      </p>
      <Snippet label="Delivery address" size="sm" code={props.setup.endpoint.url} />
      <p class="text-sm text-muted-foreground">
        {`Sign the exact body with HMAC-SHA256 using the secret, and send sha256= followed by the hex digest in the ${props.setup.endpoint.signatureHeader} header. Keys are sorted with no spaces. sentAt must be within 5 minutes, and each deliveryId is used once. Only the approved version runs.`}
      </p>
      <CodeBlock
        language="json"
        size="sm"
        code={webhookExample(props.setup.workflow.workflowId, props.setup.endpoint.workspaceId)}
      />
      <div>
        <Button size="sm" onClick={() => props.onDone()}>
          Done
        </Button>
      </div>
    </section>
  )
}

function RunEntry(props: {
  run: UserWorkflowRun
  workflow: UserWorkflow
  busy: boolean
  onCancel: () => void
  onPause: () => void
  onDecide: (step: UserWorkflowStepRun, decision: 'approve' | 'reject', note: string) => void
}) {
  // The steps as this version declares them; an older run's version is the closest we have.
  const declared = (stepId: string) => props.workflow.spec.steps.find((step) => step.id === stepId)
  const title = (stepId: string) => declared(stepId)?.title ?? stepId
  const kindOf = (stepId: string | undefined) =>
    props.run.steps?.find((step) => step.stepId === stepId)?.kind
  const [reason, setReason] = createSignal('')
  const needsReason = (stepId: string) =>
    declared(stepId)?.reasonRequiredOn?.includes('reject') === true
  return (
    <li
      data-slot="user-workflow-run"
      data-run-id={props.run.runId}
      class="flex flex-col gap-2 text-sm"
    >
      <div class="flex items-center justify-between gap-3">
        <span class="flex min-w-0 items-center gap-2">
          <Badge
            variant={
              props.run.state === 'succeeded'
                ? 'success'
                : props.run.state === 'failed'
                  ? 'destructive'
                  : runIsActive(props.run)
                    ? 'info'
                    : 'outline'
            }
          >
            {RUN_STATE_LABELS[props.run.state]}
          </Badge>
          <Show when={props.run.paused && runIsActive(props.run)}>
            <Badge variant="warning">Paused</Badge>
          </Show>
          <span class="truncate text-muted-foreground">{runSummary(props.run, when)}</span>
        </span>
        <Show when={runIsActive(props.run)}>
          <span class="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="ghost" disabled={props.busy} onClick={() => props.onPause()}>
              {props.run.paused ? 'Resume' : 'Pause'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={props.busy}
              onClick={() => props.onCancel()}
            >
              Cancel run
            </Button>
          </span>
        </Show>
      </div>
      <Show when={props.run.failure}>
        {(failure) => (
          <span class="text-destructive">
            {failure().stepId
              ? `${title(failure().stepId!)}: ${failureText(failure().code, kindOf(failure().stepId))}`
              : failureText(failure().code)}
          </span>
        )}
      </Show>
      <Show when={runSkipDetail(props.run)}>
        {(detail) => <span class="text-muted-foreground">{detail()}</span>}
      </Show>
      <Show when={(props.run.steps ?? []).length > 0}>
        <ol
          class="flex flex-col gap-2 border-l border-border pl-3"
          aria-label={`Steps of this run`}
        >
          <For each={props.run.steps ?? []}>
            {(step) => (
              <li
                data-slot="user-workflow-step-run"
                data-step-id={step.stepId}
                class="flex flex-col gap-1"
              >
                <div class="flex items-center justify-between gap-3">
                  <span class="flex min-w-0 items-center gap-2">
                    <Badge variant={stepBadge(step.state)}>{STEP_STATE_LABELS[step.state]}</Badge>
                    <span class="truncate">{title(step.stepId)}</span>
                  </span>
                  <Show
                    when={
                      step.kind === 'approval' && step.state === 'waiting' && runIsActive(props.run)
                    }
                  >
                    <span class="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        disabled={props.busy}
                        onClick={() => props.onDecide(step, 'approve', reason())}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={props.busy || (needsReason(step.stepId) && !reason().trim())}
                        onClick={() => props.onDecide(step, 'reject', reason())}
                      >
                        Reject
                      </Button>
                    </span>
                  </Show>
                </div>
                <Show
                  when={
                    step.kind === 'approval' && step.state === 'waiting' && runIsActive(props.run)
                  }
                >
                  <Input
                    aria-label={`Reason for ${title(step.stepId)}`}
                    placeholder={
                      needsReason(step.stepId) ? 'Reason (needed to reject)' : 'Reason (optional)'
                    }
                    maxlength={2000}
                    value={reason()}
                    onInput={(event) => setReason(event.currentTarget.value)}
                  />
                </Show>
                <Show when={stepDetail(step, when)}>
                  {(detail) => <span class="text-muted-foreground">{detail()}</span>}
                </Show>
                <Show when={step.summary}>
                  {(summary) => <span class="text-pretty">{summary()}</span>}
                </Show>
                <For each={outputLines(step, declared(step.stepId))}>
                  {(line) => <span class="font-mono text-xs break-words">{line}</span>}
                </For>
                <Show when={stepSessionId(step)}>
                  <span class="text-muted-foreground">
                    In Dev on this computer: {`Workflow · ${title(step.stepId)}`}
                  </span>
                </Show>
              </li>
            )}
          </For>
        </ol>
      </Show>
    </li>
  )
}

function FieldProblem(props: { message: string | undefined }) {
  return (
    <Show when={props.message}>
      {(message) => <span class="text-sm text-destructive">{message()}</span>}
    </Show>
  )
}

function WorkflowEditor(props: {
  editing: Editing
  busy: boolean
  problem: (field: string) => string | undefined
  update: (change: (draft: WorkflowDraft) => WorkflowDraft) => void
  onSave: () => void
  onCancel: () => void
}) {
  const draft = () => props.editing.draft
  // Rows follow positions, not objects, so typing in a step keeps its field focused.
  const stepIndexes = () => draft().steps.map((_, index) => index)
  const inputIndexes = () => draft().inputs.map((_, index) => index)
  const setStep = (index: number, change: Partial<WorkflowDraft['steps'][number]>) =>
    props.update((current) => ({
      ...current,
      steps: current.steps.map((step, at) => (at === index ? { ...step, ...change } : step)),
    }))
  type OutputField = WorkflowDraft['steps'][number]['outputs'][number]
  const setOutputs = (index: number, change: (outputs: OutputField[]) => OutputField[]) =>
    props.update((current) => ({
      ...current,
      steps: current.steps.map((step, at) =>
        at === index ? { ...step, outputs: change(step.outputs) } : step
      ),
    }))
  const setOutput = (index: number, at: number, change: Partial<OutputField>) =>
    setOutputs(index, (outputs) =>
      outputs.map((field, position) => (position === at ? { ...field, ...change } : field))
    )
  const stepIds = createMemo(() => draftStepIds(draft()))
  const setInput = (index: number, change: Partial<WorkflowDraft['inputs'][number]>) =>
    props.update((current) => ({
      ...current,
      inputs: current.inputs.map((input, at) => (at === index ? { ...input, ...change } : input)),
    }))

  return (
    <form
      aria-label={props.editing.workflow ? 'Edit workflow' : 'New workflow'}
      autocomplete="off"
      class="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        props.onSave()
      }}
    >
      <Show when={props.editing.workflow?.approval}>
        <p class="px-4 pt-4 text-sm text-muted-foreground">
          Saving makes a new version. Its schedule waits for a new approval.
        </p>
      </Show>
      <SettingsRow orientation="vertical" label="Name">
        <Input
          aria-label="Workflow name"
          maxlength={120}
          value={draft().name}
          onInput={(event) => {
            const name = event.currentTarget.value
            props.update((current) => ({ ...current, name }))
          }}
        />
        <FieldProblem message={props.problem('name')} />
      </SettingsRow>
      <SettingsRow orientation="vertical" label="Description">
        <Textarea
          aria-label="Workflow description"
          rows={2}
          maxlength={2000}
          value={draft().description}
          onInput={(event) => {
            const description = event.currentTarget.value
            props.update((current) => ({ ...current, description }))
          }}
        />
      </SettingsRow>
      <SettingsRow orientation="vertical" label="Steps">
        <ol class="flex flex-col gap-3" aria-label="Steps">
          <For each={stepIndexes()}>
            {(index) => (
              <li
                data-slot="user-workflow-step"
                class="flex flex-col gap-2 rounded-lg border border-border p-3"
              >
                <div class="flex flex-wrap items-center gap-2">
                  <Input
                    class="min-w-0 flex-1"
                    aria-label={`Step ${index + 1} title`}
                    placeholder="Review the open pull requests"
                    maxlength={200}
                    value={draft().steps[index]?.title ?? ''}
                    onInput={(event) => setStep(index, { title: event.currentTarget.value })}
                  />
                  <NativeSelect
                    aria-label={`Step ${index + 1} kind`}
                    size="sm"
                    value={draft().steps[index]?.kind ?? 'agent'}
                    options={[
                      { value: 'agent', label: 'Agent does it' },
                      { value: 'approval', label: 'You approve' },
                    ]}
                    onChange={(event) =>
                      setStep(index, {
                        kind: event.currentTarget.value === 'approval' ? 'approval' : 'agent',
                      })
                    }
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={draft().steps.length <= 1}
                    onClick={() =>
                      props.update((current) => ({
                        ...current,
                        steps: current.steps.filter((_, at) => at !== index),
                      }))
                    }
                  >
                    Remove
                  </Button>
                </div>
                <FieldProblem message={props.problem(`steps.${index}.title`)} />
                <Show when={draft().steps[index]?.kind === 'agent'}>
                  <Textarea
                    aria-label={`Step ${index + 1} prompt`}
                    placeholder="What should the agent do?"
                    rows={3}
                    maxlength={8000}
                    value={draft().steps[index]?.prompt ?? ''}
                    onInput={(event) => setStep(index, { prompt: event.currentTarget.value })}
                  />
                  <FieldProblem message={props.problem(`steps.${index}.prompt`)} />
                  <ul class="flex flex-col gap-2" aria-label={`Step ${index + 1} output fields`}>
                    <For each={(draft().steps[index]?.outputs ?? []).map((_, at) => at)}>
                      {(at) => (
                        <li class="flex flex-col gap-1">
                          <div class="flex flex-wrap items-center gap-2">
                            <Input
                              class="min-w-0 flex-1"
                              aria-label={`Step ${index + 1} output ${at + 1} name`}
                              placeholder="summary"
                              maxlength={64}
                              value={draft().steps[index]?.outputs[at]?.name ?? ''}
                              onInput={(event) =>
                                setOutput(index, at, { name: event.currentTarget.value })
                              }
                            />
                            <NativeSelect
                              aria-label={`Step ${index + 1} output ${at + 1} type`}
                              size="sm"
                              value={draft().steps[index]?.outputs[at]?.type ?? 'string'}
                              options={[
                                { value: 'string', label: 'Text' },
                                { value: 'number', label: 'Number' },
                                { value: 'boolean', label: 'Yes or no' },
                              ]}
                              onChange={(event) => {
                                const type = event.currentTarget.value
                                setOutput(index, at, {
                                  type: type === 'number' || type === 'boolean' ? type : 'string',
                                })
                              }}
                            />
                            <Switch
                              label="Required"
                              checked={draft().steps[index]?.outputs[at]?.required ?? false}
                              onChange={(required) => setOutput(index, at, { required })}
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setOutputs(index, (outputs) =>
                                  outputs.filter((_, position) => position !== at)
                                )
                              }
                            >
                              Remove
                            </Button>
                          </div>
                          <FieldProblem
                            message={props.problem(`steps.${index}.outputs.${at}.name`)}
                          />
                        </li>
                      )}
                    </For>
                  </ul>
                  <FieldProblem message={props.problem(`steps.${index}.outputs`)} />
                  <div class="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={(draft().steps[index]?.outputs.length ?? 0) >= MAX_OUTPUT_FIELDS}
                      onClick={() =>
                        setOutputs(index, (outputs) => [
                          ...outputs,
                          { name: '', type: 'string', required: true },
                        ])
                      }
                    >
                      Add output field
                    </Button>
                    <Show when={(draft().steps[index]?.outputs.length ?? 0) > 0}>
                      <span class="text-sm text-muted-foreground">
                        {`Later steps can use these as {{steps.${stepIds()[index]}.<name>}}.`}
                      </span>
                    </Show>
                  </div>
                  <Show
                    when={
                      precheckFields(draft().steps[index]!).length > 0 ||
                      draft().steps[index]?.continueIf
                    }
                  >
                    <div class="flex flex-wrap items-center gap-2">
                      <NativeSelect
                        aria-label={`Step ${index + 1} precheck`}
                        size="sm"
                        value={draft().steps[index]?.continueIf ?? ''}
                        options={[
                          { value: '', label: 'Always continue' },
                          ...precheckFields(draft().steps[index]!).map((name) => ({
                            value: name,
                            label: `Continue only if ${name} is true`,
                          })),
                        ]}
                        onChange={(event) =>
                          setStep(index, { continueIf: event.currentTarget.value })
                        }
                      />
                      <span class="text-sm text-muted-foreground">
                        Otherwise the later steps are skipped.
                      </span>
                    </div>
                    <FieldProblem message={props.problem(`steps.${index}.continueIf`)} />
                  </Show>
                </Show>
                <Show when={draft().steps[index]?.kind === 'approval'}>
                  <div class="flex flex-wrap items-center gap-2">
                    <Input
                      class="w-32"
                      aria-label={`Step ${index + 1} decide within minutes`}
                      placeholder="No deadline"
                      inputmode="numeric"
                      maxlength={5}
                      value={draft().steps[index]?.timeoutMinutes ?? ''}
                      onInput={(event) =>
                        setStep(index, { timeoutMinutes: event.currentTarget.value })
                      }
                    />
                    <span class="text-sm text-muted-foreground">minutes to decide</span>
                    <NativeSelect
                      aria-label={`Step ${index + 1} when no one decides`}
                      size="sm"
                      value={draft().steps[index]?.onTimeout ?? 'fail'}
                      options={[
                        { value: 'fail', label: 'Then fail the run' },
                        { value: 'reject', label: 'Then reject' },
                      ]}
                      onChange={(event) =>
                        setStep(index, {
                          onTimeout: event.currentTarget.value === 'reject' ? 'reject' : 'fail',
                        })
                      }
                    />
                    <Switch
                      label="Ask for a reason to reject"
                      checked={draft().steps[index]?.reasonRequired ?? false}
                      onChange={(reasonRequired) => setStep(index, { reasonRequired })}
                    />
                  </div>
                  <FieldProblem message={props.problem(`steps.${index}.timeout`)} />
                </Show>
              </li>
            )}
          </For>
        </ol>
        <FieldProblem message={props.problem('steps')} />
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={draft().steps.length >= MAX_STEPS}
            onClick={() =>
              props.update((current) => ({ ...current, steps: [...current.steps, newStep()] }))
            }
          >
            Add step
          </Button>
        </div>
      </SettingsRow>
      <SettingsRow orientation="vertical" label="Inputs">
        <Show
          when={draft().inputs.length > 0}
          fallback={
            <span class="text-sm text-muted-foreground">
              Values a person fills in on each manual run.
            </span>
          }
        >
          <ul class="flex flex-col gap-2" aria-label="Inputs">
            <For each={inputIndexes()}>
              {(index) => (
                <li class="flex flex-col gap-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <Input
                      class="min-w-0 flex-1"
                      aria-label={`Input ${index + 1} name`}
                      placeholder="branch"
                      maxlength={64}
                      value={draft().inputs[index]?.name ?? ''}
                      onInput={(event) => setInput(index, { name: event.currentTarget.value })}
                    />
                    <NativeSelect
                      aria-label={`Input ${index + 1} type`}
                      size="sm"
                      value={draft().inputs[index]?.type ?? 'string'}
                      options={[
                        { value: 'string', label: 'Text' },
                        { value: 'number', label: 'Number' },
                        { value: 'boolean', label: 'Yes or no' },
                      ]}
                      onChange={(event) => {
                        const type = event.currentTarget.value
                        setInput(index, {
                          type: type === 'number' || type === 'boolean' ? type : 'string',
                        })
                      }}
                    />
                    <Switch
                      label="Required"
                      checked={draft().inputs[index]?.required ?? false}
                      onChange={(required) => setInput(index, { required })}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        props.update((current) => ({
                          ...current,
                          inputs: current.inputs.filter((_, at) => at !== index),
                        }))
                      }
                    >
                      Remove
                    </Button>
                  </div>
                  <FieldProblem message={props.problem(`inputs.${index}.name`)} />
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={draft().inputs.length >= MAX_INPUTS}
            onClick={() =>
              props.update((current) => ({
                ...current,
                inputs: [...current.inputs, { name: '', type: 'string', required: false }],
              }))
            }
          >
            Add input
          </Button>
        </div>
      </SettingsRow>
      <SettingsRow
        orientation="vertical"
        label="Schedule"
        description="Runs on its own only once you approve this version."
      >
        <Switch
          label="Run on a schedule"
          checked={draft().scheduled}
          onChange={(scheduled) => props.update((current) => ({ ...current, scheduled }))}
        />
        <Show when={draft().scheduled}>
          <div class="flex flex-wrap items-center gap-2">
            <Input
              class="min-w-0 flex-1"
              aria-label="Cron schedule"
              placeholder="0 9 * * 1-5"
              maxlength={120}
              value={draft().cron}
              onInput={(event) => {
                const cron = event.currentTarget.value
                props.update((current) => ({ ...current, cron }))
              }}
            />
            <Input
              class="min-w-0 flex-1"
              aria-label="Time zone"
              maxlength={64}
              value={draft().timeZone}
              onInput={(event) => {
                const timeZone = event.currentTarget.value
                props.update((current) => ({ ...current, timeZone }))
              }}
            />
            <NativeSelect
              aria-label="When the last run is still going"
              size="sm"
              value={draft().overlap}
              options={[
                { value: 'skip', label: 'Skip if still running' },
                { value: 'queue', label: 'Queue if still running' },
              ]}
              onChange={(event) => {
                const overlap = event.currentTarget.value === 'queue' ? 'queue' : 'skip'
                props.update((current) => ({ ...current, overlap }))
              }}
            />
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <Input
              class="w-32"
              aria-label="Skip a due time missed by more than minutes"
              placeholder="Catch up"
              inputmode="numeric"
              maxlength={5}
              value={draft().expireAfterMinutes}
              onInput={(event) => {
                const expireAfterMinutes = event.currentTarget.value
                props.update((current) => ({ ...current, expireAfterMinutes }))
              }}
            />
            <span class="text-sm text-muted-foreground">
              minutes late at most; empty runs once to catch up after the computer was off
            </span>
          </div>
          <FieldProblem message={props.problem('schedule.cron')} />
          <FieldProblem message={props.problem('schedule.timeZone')} />
          <FieldProblem message={props.problem('schedule.expireAfterMinutes')} />
          <FieldProblem message={props.problem('schedule')} />
        </Show>
      </SettingsRow>
      <div class="flex items-center gap-2 p-4">
        <Button type="submit" size="sm" disabled={props.busy}>
          <Show when={props.busy}>
            <Spinner size="inline" label={false} />
          </Show>
          {props.editing.workflow ? 'Save new version' : 'Save workflow'}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
