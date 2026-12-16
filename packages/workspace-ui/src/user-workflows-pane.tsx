/*
 * Settings › Machines › Octy › Workflows (adea#400): workflows a person writes for this workspace,
 * kept and run by this computer's agent host (its Control Plane, `user-workflow.*`). A workflow is
 * a named list of steps (an agent step with its prompt, or a person's approval), optional typed
 * inputs, and an optional schedule. Every save is a new version. Run now runs the version shown.
 * A schedule runs unattended only after the person approves that exact version, and saving again
 * withdraws the approval. History lists runs newest first, and a queued or running run can be
 * cancelled.
 *
 * Hidden entirely until the host says it serves workflows, so it stays out of sight on a host
 * from before the capability shipped.
 */
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { For, Show, createMemo, createSignal, onSettled } from 'solid-js'

import type {
  UserWorkflow,
  UserWorkflowInputValues,
  UserWorkflowRun,
  UserWorkflowsService,
} from './platform'
import {
  MAX_INPUTS,
  MAX_STEPS,
  RUN_STATE_LABELS,
  draftFromSpec,
  draftProblems,
  emptyDraft,
  newStep,
  runIsActive,
  runSummary,
  specFromDraft,
  workflowErrorMessage,
  workflowTrust,
  type WorkflowDraft,
} from './user-workflows-model'

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const when = (iso: string) => new Date(iso).toLocaleString()
const stepCount = (count: number) => (count === 1 ? '1 step' : `${count} steps`)

type Editing = { workflow?: UserWorkflow; draft: WorkflowDraft }
type RunForm = { workflow: UserWorkflow; values: Record<string, string | boolean> }

export function UserWorkflowsPane(props: { service: UserWorkflowsService; workspaceId: string }) {
  const [available, setAvailable] = createSignal(false)
  const [workflows, setWorkflows] = createSignal<readonly UserWorkflow[]>()
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  const [editing, setEditing] = createSignal<Editing>()
  const [showProblems, setShowProblems] = createSignal(false)
  const [runForm, setRunForm] = createSignal<RunForm>()
  const [historyFor, setHistoryFor] = createSignal<string>()
  const [runs, setRuns] = createSignal<readonly UserWorkflowRun[]>()

  const refresh = async () => {
    try {
      setWorkflows(await props.service.list(props.workspaceId))
    } catch (failure) {
      setWorkflows([])
      setError(workflowErrorMessage(failure))
    }
  }

  onSettled(() => {
    void props.service.available(props.workspaceId).then((served) => {
      setAvailable(served)
      if (served) void refresh()
    })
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

  const cancelRun = async (run: UserWorkflowRun) => {
    const cancelled = await act(`cancel:${run.runId}`, () =>
      props.service.cancel(props.workspaceId, run.runId)
    )
    if (cancelled)
      setRuns((current) =>
        (current ?? []).map((entry) => (entry.runId === cancelled.runId ? cancelled : entry))
      )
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
                <div class="flex items-center gap-3 p-4">
                  <Skeleton class="size-8" />
                  <Skeleton class="h-3.5 w-48" />
                </div>
              }
            >
              {(list) => (
                <>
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
                            <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                              <div class="flex min-w-0 flex-1 flex-col gap-1">
                                <span class="truncate text-sm font-medium">
                                  {workflow.spec.name}
                                  <span class="text-muted-foreground">
                                    {` · v${workflow.version}`}
                                  </span>
                                </span>
                                <span class="text-sm text-pretty text-muted-foreground">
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
                              <div class="flex shrink-0 flex-wrap items-center gap-2">
                                <Show when={workflowTrust(workflow) === 'approved'}>
                                  <Badge variant="success">Approved</Badge>
                                </Show>
                                <Show when={workflowTrust(workflow) === 'needs-approval'}>
                                  <Badge variant="warning">Needs approval</Badge>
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
                                    Approve schedule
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
                              <Show when={runs()} fallback={<Skeleton class="h-3.5 w-40" />}>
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
                                          <li
                                            data-slot="user-workflow-run"
                                            data-run-id={run.runId}
                                            class="flex items-center justify-between gap-3 text-sm"
                                          >
                                            <span class="flex min-w-0 items-center gap-2">
                                              <Badge
                                                variant={
                                                  run.state === 'succeeded'
                                                    ? 'success'
                                                    : run.state === 'failed'
                                                      ? 'destructive'
                                                      : runIsActive(run)
                                                        ? 'info'
                                                        : 'outline'
                                                }
                                              >
                                                {RUN_STATE_LABELS[run.state]}
                                              </Badge>
                                              <span class="truncate text-muted-foreground">
                                                {runSummary(run, when)}
                                              </span>
                                            </span>
                                            <Show when={runIsActive(run)}>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                disabled={busy() !== undefined}
                                                onClick={() => void cancelRun(run)}
                                              >
                                                Cancel run
                                              </Button>
                                            </Show>
                                          </li>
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
        <Show when={error()}>
          {(message) => (
            <p role="alert" class="p-4 text-sm text-destructive">
              {message()}
            </p>
          )}
        </Show>
      </SettingsSection>
    </Show>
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
          <FieldProblem message={props.problem('schedule.cron')} />
          <FieldProblem message={props.problem('schedule.timeZone')} />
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
