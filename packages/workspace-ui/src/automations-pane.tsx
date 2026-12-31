/*
 * Settings › Machines › Octy › Automations (adea#400; Workflows until adea#445): automations a
 * person writes for this workspace, kept and run by this computer's agent host (its Control Plane,
 * `user-workflow.*` until the rename ships there). An automation is a named list of steps (an
 * agent step with its prompt, or a person's approval), optional typed inputs, and an optional
 * schedule. Every save is a new version. Run now runs the version shown.
 * A schedule runs unattended only after the person approves that exact version, and saving again
 * withdraws the approval. History lists runs newest first with each step's evidence: a queued or
 * running run can be paused, resumed or cancelled, and an approval step waiting for a person is
 * approved or rejected here, with a reason when the step asks for one. An agent step may declare
 * typed output fields that later prompts use as `{{steps.<id>.<field>}}`; history shows the values
 * it reported. An approval step may have a deadline that fails or rejects the run. An automation's
 * webhook lets a signed request start its approved version; the secret is shown once when it is
 * set or rotated and never again. Agent steps run as Dev sessions in the checkout the person picks
 * for this computer's step worker.
 *
 * Hidden entirely until the host says it serves automations, so it stays out of sight on a host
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
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  onSettled,
} from 'solid-js'
import { visibleInterval } from '@adea-ai/state/visible-interval'

import type {
  Automation,
  AutomationCheckout,
  AutomationInputValues,
  AutomationRun,
  AutomationStepRun,
  AutomationStepWorker,
  AutomationWebhookSetup,
  AutomationsService,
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
  createTimestampFormatter,
  emptyDraft,
  failureText,
  newStep,
  outputLines,
  precheckFields,
  reconcileRecords,
  runFailureText,
  sameData,
  runIsActive,
  runSkipDetail,
  runSummary,
  specFromDraft,
  stepDetail,
  stepSessionId,
  webhookExample,
  automationErrorMessage,
  automationTrust,
  type AutomationDraft,
} from './automations-model'
import {
  AutomationDeleteDialog,
  canDeleteAutomation,
  deleteAutomation,
} from './automation-delete-dialog'
import { AutomationPayerDialog } from './automation-payer-dialog'
import { runAutomationNow } from './automation-run-now'
import { askPayer, showRunToast, type PayerGate } from './automation-run-toast'
import { BackgroundWorkCard } from './background-work-card'
import { focusWithAttentionOnMount } from './focus-attention'
import { keepFocus } from './keep-focus'
import { backgroundWorkNext, backgroundWorkSources } from './background-work-inputs'
import type { BackgroundWorkAgent } from './background-work-model'

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const stepCount = (count: number) => (count === 1 ? '1 step' : `${count} steps`)

const approveLabel = (automation: Automation) =>
  automation.spec.schedule ? 'Approve schedule' : 'Approve for webhook'

/** The editor's subject: an automation's next version, or a new one. */
export type Editing = { automation?: Automation; draft: AutomationDraft }
type RunForm = { automation: Automation; values: Record<string, string | boolean> }
/** How often open history is read again while one of its runs is still going. */
const LIVE_HISTORY_MS = 5_000
const stepBadge = (state: AutomationStepRun['state']) =>
  state === 'succeeded'
    ? 'success'
    : state === 'failed'
      ? 'destructive'
      : state === 'waiting' || state === 'running'
        ? 'info'
        : 'outline'

export function AutomationsPane(props: {
  service: AutomationsService
  workspaceId: string
  /** The workspace lead: shows its Background work card (adea#442) above the list. */
  agent?: BackgroundWorkAgent
}) {
  const [available, setAvailable] = createSignal(false)
  const [automations, setAutomations] = createSignal<readonly Automation[]>()
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'automation-error' })
  /** Why the first read failed, while there is no list to show. */
  const [unread, setUnread] = createSignal<string>()
  const [editing, setEditing] = createSignal<Editing>()
  const [showProblems, setShowProblems] = createSignal(false)
  const [runForm, setRunForm] = createSignal<RunForm>()
  const [historyFor, setHistoryFor] = createSignal<string>()
  const [runs, setRuns] = createSignal<readonly AutomationRun[]>()
  const [deleting, setDeleting] = createSignal<{
    automation: Automation
    workspaceId: string
    service: AutomationsService
  }>()
  const [webhookSetup, setWebhookSetup] = createSignal<AutomationWebhookSetup>()
  const [worker, setWorker] = createSignal<AutomationStepWorker>()
  const [checkouts, setCheckouts] = createSignal<readonly AutomationCheckout[]>()
  const timestampFormatter = createTimestampFormatter()
  const [displayVersion, setDisplayVersion] = createSignal(0)
  const refreshDisplayContext = () => {
    if (timestampFormatter.refresh()) setDisplayVersion((version) => version + 1)
  }
  const when = (iso: string) => {
    displayVersion()
    return timestampFormatter(iso)
  }

  const refresh = async () => {
    try {
      const list = await props.service.list(props.workspaceId)
      refreshDisplayContext()
      setAutomations((current) => reconcileRecords(current, list, (entry) => entry.automationId))
      setUnread(undefined)
    } catch (failure) {
      if (automations()) setError(automationErrorMessage(failure))
      else setUnread(automationErrorMessage(failure))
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
    return visibleInterval(() => {
      const automationId = historyFor()
      if (!automationId) return
      void props.service
        .runs(props.workspaceId, automationId)
        .then((answer) => {
          if (historyFor() === automationId) {
            refreshDisplayContext()
            setRuns((current) => reconcileRecords(current, answer, (entry) => entry.runId))
          }
        })
        .catch(() => undefined)
      void props.service
        .stepWorker(props.workspaceId)
        .then((status) => setWorker((current) => (sameData(current, status) ? current : status)))
        .catch(() => undefined)
    }, LIVE_HISTORY_MS)
  })

  const act = async <T,>(key: string, change: () => Promise<T>): Promise<T | undefined> => {
    setBusy(key)
    setError(undefined)
    try {
      return await change()
    } catch (failure) {
      setError(automationErrorMessage(failure))
      return undefined
    } finally {
      setBusy(undefined)
    }
  }

  const replace = (automation: Automation) =>
    setAutomations((current) => {
      const list = current ?? []
      return list.some((entry) => entry.automationId === automation.automationId)
        ? list.map((entry) => (entry.automationId === automation.automationId ? automation : entry))
        : [...list, automation]
    })

  const loadHistory = async (automationId: string) => {
    setHistoryFor(automationId)
    setRuns(undefined)
    const answer = await act(`history:${automationId}`, () =>
      props.service.runs(props.workspaceId, automationId)
    )
    if (historyFor() === automationId) {
      refreshDisplayContext()
      setRuns((current) => reconcileRecords(current, answer ?? [], (entry) => entry.runId))
    }
  }

  // Run now passes the payer gate and is followed to its end (automation-run-now.ts).
  const [payerGate, setPayerGate] = createSignal<PayerGate>()
  // A run still followed when the view closes is left to the host; nothing more is read.
  let closed = false
  onCleanup(() => {
    closed = true
  })
  const startRun = async (automation: Automation, values: AutomationInputValues) => {
    const key = `run:${automation.automationId}`
    const workspaceId = props.workspaceId
    setBusy(key)
    setError(undefined)
    try {
      const outcome = await runAutomationNow({
        service: props.service,
        workspaceId,
        automation,
        inputs: values,
        confirmPayer: (request) => askPayer(setPayerGate, request),
        started: () => {
          setRunForm(undefined)
          if (busy() === key) setBusy(undefined)
          void loadHistory(automation.automationId)
        },
        live: () => !closed && props.workspaceId === workspaceId,
      })
      showRunToast(automation.spec.name, outcome)
      if (
        (outcome.kind === 'ended' || outcome.kind === 'stuck') &&
        historyFor() === automation.automationId
      )
        await loadHistory(automation.automationId)
    } catch (failure) {
      setError(automationErrorMessage(failure))
    } finally {
      if (busy() === key) setBusy(undefined)
    }
  }

  const runNow = (automation: Automation) => {
    if (automation.spec.inputs.length === 0) return void startRun(automation, {})
    const values: Record<string, string | boolean> = {}
    for (const input of automation.spec.inputs)
      values[input.name] = input.type === 'boolean' ? false : ''
    setRunForm({ automation, values })
  }

  const runValues = (form: RunForm): AutomationInputValues | string => {
    const values: Record<string, string | number | boolean> = {}
    for (const input of form.automation.spec.inputs) {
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

  const changeRun = async (key: string, change: () => Promise<AutomationRun>) => {
    const next = await act(key, change)
    if (next)
      setRuns((current) =>
        (current ?? []).map((entry) => (entry.runId === next.runId ? next : entry))
      )
  }
  const cancelRun = (run: AutomationRun) =>
    changeRun(`cancel:${run.runId}`, () => props.service.cancel(props.workspaceId, run.runId))
  const pauseRun = (run: AutomationRun) =>
    changeRun(`pause:${run.runId}`, () =>
      run.paused
        ? props.service.resume(props.workspaceId, run.runId)
        : props.service.pause(props.workspaceId, run.runId)
    )
  const decide = (
    run: AutomationRun,
    step: AutomationStepRun,
    decision: 'approve' | 'reject',
    note: string
  ) =>
    changeRun(`decide:${run.runId}`, () =>
      props.service.decide(props.workspaceId, run.runId, step.stepId, decision, note)
    )

  const enableWebhook = async (automation: Automation) => {
    const setup = await act(`webhook:${automation.automationId}`, () =>
      props.service.enableWebhook(props.workspaceId, automation.automationId)
    )
    if (!setup) return
    replace(setup.automation)
    setWebhookSetup(setup)
  }
  const disableWebhook = async (automation: Automation) => {
    const next = await act(`webhook:${automation.automationId}`, () =>
      props.service.disableWebhook(props.workspaceId, automation.automationId)
    )
    if (!next) return
    replace(next)
    if (webhookSetup()?.automation.automationId === automation.automationId)
      setWebhookSetup(undefined)
  }

  /** The dialog's answer; a refusal reads the list again, so the row shows what the host has. */
  const answerDelete = async (confirmed: boolean) => {
    const request = deleting()
    setDeleting(undefined)
    if (!confirmed || !request) return
    const { automation, workspaceId, service } = request
    const current = () => !closed && props.workspaceId === workspaceId && props.service === service
    if (!current()) return
    const { automationId } = automation
    const gone = await act(`delete:${automationId}`, () =>
      deleteAutomation(service, workspaceId, automation)
    )
    if (!current()) return
    if (!gone) return void refresh()
    setAutomations((list) => list?.filter((entry) => entry.automationId !== automationId))
    if (historyFor() === automationId) setHistoryFor(undefined)
    if (runForm()?.automation.automationId === automationId) setRunForm(undefined)
    if (webhookSetup()?.automation.automationId === automationId) setWebhookSetup(undefined)
  }

  const chooseCheckout = async (worktreeId: string | null) => {
    const next = await act('worker', () =>
      props.service.setStepWorker(props.workspaceId, worktreeId)
    )
    if (next) setWorker(next)
  }

  const edit = (automation?: Automation) => {
    setShowProblems(false)
    setRunForm(undefined)
    setEditing(
      automation
        ? { automation, draft: draftFromSpec(automation.spec, localTimeZone()) }
        : { draft: emptyDraft(localTimeZone()) }
    )
  }
  const update = (change: (draft: AutomationDraft) => AutomationDraft) =>
    setEditing((current) => (current ? { ...current, draft: change(current.draft) } : current))
  const problems = createMemo(() => {
    const current = editing()
    return current ? draftProblems(current.draft) : []
  })
  const problem = (field: string) =>
    showProblems() ? problems().find((entry) => entry.field === field)?.message : undefined

  // The editor takes the list's place, and a form, a setup or a run's button goes once it was used:
  // the keyboard stays with the automation it was on.
  let root: HTMLDivElement | undefined
  let near: string | undefined
  createEffect(available, (shown) =>
    shown && root
      ? keepFocus(root, () => {
          const row = [...(root?.querySelectorAll<HTMLElement>('[data-automation-id]') ?? [])].find(
            (entry) => entry.dataset.automationId === near
          )
          return (
            row?.querySelector<HTMLElement>('[data-automation-edit]') ??
            root?.querySelector<HTMLElement>('[data-automation-new]')
          )
        })
      : undefined
  )

  const save = async () => {
    const current = editing()
    if (!current) return
    if (problems().length > 0) return void setShowProblems(true)
    const saved = await act('save', () =>
      props.service.save(
        props.workspaceId,
        specFromDraft(current.draft),
        current.automation
          ? {
              automationId: current.automation.automationId,
              expectedVersion: current.automation.version,
            }
          : undefined
      )
    )
    if (!saved) return
    near = saved.automationId
    replace(saved)
    setEditing(undefined)
  }

  return (
    <Show when={available()}>
      <AutomationPayerDialog
        request={payerGate()?.request}
        onAnswer={(ok) => payerGate()?.answer(ok)}
      />
      <AutomationDeleteDialog
        automation={deleting()?.automation}
        onAnswer={(ok) => void answerDelete(ok)}
      />
      <div
        ref={(element) => (root = element)}
        class="contents"
        onFocusIn={(event) => {
          const row = event.target.closest<HTMLElement>('[data-automation-id]')
          if (row) near = row.dataset.automationId
        }}
      >
        <SettingsSection
          title="Automations"
          help="Steps you write once and run on this computer’s agent host. A schedule runs on its own only after you approve that version."
        >
          <Show
            when={editing()}
            fallback={
              <Show
                when={automations()}
                fallback={
                  <div class="p-4">
                    <Show
                      when={unread()}
                      fallback={<LoadingSkeleton label="Loading automations" count={2} />}
                    >
                      {(reason) => (
                        <div class="flex flex-col items-start gap-2">
                          <p class="text-sm text-pretty text-muted-foreground">
                            Your automations could not be loaded. {reason()}
                          </p>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setUnread(undefined)
                              void refresh()
                            }}
                          >
                            Try again
                          </Button>
                        </div>
                      )}
                    </Show>
                  </div>
                }
              >
                {(list) => (
                  <>
                    <Show when={props.agent}>
                      {(agent) => (
                        <div class="p-4">
                          <BackgroundWorkCard
                            service={props.service}
                            workspaceId={props.workspaceId}
                            agent={agent()}
                            sources={backgroundWorkSources(list())}
                            next={backgroundWorkNext(list())}
                          />
                        </div>
                      )}
                    </Show>
                    <StepWorkerRow
                      worker={worker()}
                      checkouts={checkouts()}
                      busy={busy() !== undefined}
                      formatTime={when}
                      onChoose={(worktreeId) => void chooseCheckout(worktreeId)}
                    />
                    <Show
                      when={list().length > 0}
                      fallback={
                        <p class="p-4 text-sm text-muted-foreground">
                          No automations yet. Write one to run the same steps whenever you need
                          them.
                        </p>
                      }
                    >
                      <ul class="divide-y divide-border" aria-label="Automations">
                        <For each={list()} keyed={(entry) => entry.automationId}>
                          {(automation) => (
                            <li
                              data-slot="automation-row"
                              data-automation-id={automation().automationId}
                              class="flex flex-col gap-3 p-4"
                            >
                              <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                                <div class="flex min-w-0 flex-auto flex-col gap-1">
                                  <span
                                    class="flex min-w-0 text-sm font-medium"
                                    title={automation().spec.name}
                                  >
                                    <span class="min-w-0 truncate">{automation().spec.name}</span>
                                    <span class="shrink-0 whitespace-pre text-muted-foreground">
                                      {` · v${automation().version}`}
                                    </span>
                                  </span>
                                  <span class="text-sm text-pretty text-muted-foreground contain-inline-size">
                                    {[
                                      stepCount(automation().spec.steps.length),
                                      automation().spec.schedule
                                        ? `${automation().spec.schedule!.cron} (${automation().spec.schedule!.timeZone})`
                                        : 'Run by hand',
                                      ...(automation().nextRunAt
                                        ? [`next ${when(automation().nextRunAt!)}`]
                                        : []),
                                    ].join(' · ')}
                                  </span>
                                </div>
                                <div class="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                                  <Show when={automationTrust(automation()) === 'approved'}>
                                    <Badge variant="success">Approved</Badge>
                                  </Show>
                                  <Show when={automationTrust(automation()) === 'needs-approval'}>
                                    <Badge variant="warning">Needs approval</Badge>
                                  </Show>
                                  <Show when={automation().webhook}>
                                    <Badge variant="outline">Webhook</Badge>
                                  </Show>
                                  <Button
                                    aria-label={`Run now: ${automation().spec.name}`}
                                    size="sm"
                                    disabled={busy() !== undefined}
                                    onClick={() => runNow(automation())}
                                  >
                                    <Show when={busy() === `run:${automation().automationId}`}>
                                      <Spinner size="inline" label={false} />
                                    </Show>
                                    Run now
                                  </Button>
                                  <Show when={automationTrust(automation()) === 'needs-approval'}>
                                    <Button
                                      aria-label={`${approveLabel(automation())}: ${automation().spec.name}`}
                                      size="sm"
                                      variant="outline"
                                      disabled={busy() !== undefined}
                                      onClick={() =>
                                        void act(`approve:${automation().automationId}`, () =>
                                          props.service.approve(
                                            props.workspaceId,
                                            automation().automationId,
                                            automation().version,
                                            'unattended'
                                          )
                                        ).then((approved) => approved && replace(approved))
                                      }
                                    >
                                      {approveLabel(automation())}
                                    </Button>
                                  </Show>
                                  <Show when={automationTrust(automation()) === 'approved'}>
                                    <Button
                                      aria-label={`Revoke approval: ${automation().spec.name}`}
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy() !== undefined}
                                      onClick={() =>
                                        void act(`approve:${automation().automationId}`, () =>
                                          props.service.approve(
                                            props.workspaceId,
                                            automation().automationId,
                                            automation().version,
                                            'revoked'
                                          )
                                        ).then((revoked) => revoked && replace(revoked))
                                      }
                                    >
                                      Revoke approval
                                    </Button>
                                  </Show>
                                  <Show
                                    when={automation().webhook}
                                    fallback={
                                      <Button
                                        aria-label={`Set up webhook: ${automation().spec.name}`}
                                        size="sm"
                                        variant="outline"
                                        disabled={busy() !== undefined}
                                        onClick={() => void enableWebhook(automation())}
                                      >
                                        Set up webhook
                                      </Button>
                                    }
                                  >
                                    <Button
                                      aria-label={`Rotate secret: ${automation().spec.name}`}
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy() !== undefined}
                                      onClick={() => void enableWebhook(automation())}
                                    >
                                      Rotate secret
                                    </Button>
                                    <Button
                                      aria-label={`Turn off webhook: ${automation().spec.name}`}
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy() !== undefined}
                                      onClick={() => void disableWebhook(automation())}
                                    >
                                      Turn off webhook
                                    </Button>
                                  </Show>
                                  <Button
                                    aria-label={`Edit ${automation().spec.name}`}
                                    data-automation-edit=""
                                    size="sm"
                                    variant="outline"
                                    disabled={busy() !== undefined}
                                    onClick={() => edit(automation())}
                                  >
                                    Edit
                                  </Button>
                                  <Button
                                    aria-label={`History: ${automation().spec.name}`}
                                    size="sm"
                                    variant="ghost"
                                    aria-expanded={
                                      historyFor() === automation().automationId ? 'true' : 'false'
                                    }
                                    onClick={() =>
                                      historyFor() === automation().automationId
                                        ? setHistoryFor(undefined)
                                        : void loadHistory(automation().automationId)
                                    }
                                  >
                                    History
                                  </Button>
                                  <Show when={canDeleteAutomation(props.service, automation())}>
                                    <Button
                                      aria-label={`Delete ${automation().spec.name}`}
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy() !== undefined}
                                      onClick={() =>
                                        setDeleting({
                                          automation: automation(),
                                          workspaceId: props.workspaceId,
                                          service: props.service,
                                        })
                                      }
                                    >
                                      <Show when={busy() === `delete:${automation().automationId}`}>
                                        <Spinner size="inline" label={false} />
                                      </Show>
                                      Delete
                                    </Button>
                                  </Show>
                                </div>
                              </div>
                              <Show
                                when={
                                  webhookSetup()?.automation.automationId ===
                                  automation().automationId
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
                              <Show
                                when={
                                  runForm()?.automation.automationId === automation().automationId
                                }
                              >
                                <form
                                  aria-label={`Run ${automation().spec.name}`}
                                  autocomplete="off"
                                  class="flex flex-col gap-2 rounded-lg border border-border p-3"
                                  onSubmit={(event) => {
                                    event.preventDefault()
                                    const form = runForm()
                                    if (!form) return
                                    const values = runValues(form)
                                    if (typeof values === 'string') return void setError(values)
                                    void startRun(form.automation, values)
                                  }}
                                >
                                  <For each={automation().spec.inputs}>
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
                                              inputmode={
                                                input.type === 'number' ? 'decimal' : 'text'
                                              }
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
                              <Show when={historyFor() === automation().automationId}>
                                <Show
                                  when={runs()}
                                  fallback={
                                    <LoadingSkeleton
                                      label={`Loading ${automation().spec.name} runs`}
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
                                        aria-label={`${automation().spec.name} runs`}
                                      >
                                        <For each={history()} keyed={(entry) => entry.runId}>
                                          {(run) => (
                                            <RunEntry
                                              run={run()}
                                              automation={automation()}
                                              busy={busy() !== undefined}
                                              formatTime={when}
                                              onCancel={() => void cancelRun(run())}
                                              onPause={() => void pauseRun(run())}
                                              onDecide={(step, decision, note) =>
                                                void decide(run(), step, decision, note)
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
                      <Button
                        size="sm"
                        variant="outline"
                        data-automation-new=""
                        onClick={() => edit()}
                      >
                        New automation
                      </Button>
                    </div>
                  </>
                )}
              </Show>
            }
          >
            {(current) => (
              <AutomationEditor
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
      </div>
    </Show>
  )
}

function StepWorkerRow(props: {
  worker: AutomationStepWorker | undefined
  checkouts: readonly AutomationCheckout[] | undefined
  busy: boolean
  formatTime: (iso: string) => string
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
          <div class="flex max-w-full min-w-0 flex-col items-end gap-1">
            <NativeSelect
              wrapperClass="max-w-full"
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
                      class="max-w-full text-end text-sm wrap-anywhere text-muted-foreground"
                      data-slot="automation-worker-last"
                    >
                      {`Last: ${last().title} · ${
                        last().outcome === 'succeeded'
                          ? 'Done'
                          : `Failed${last().failureCode ? ` (${failureText(last().failureCode!)})` : ''}`
                      } · ${props.formatTime(last().at)}`}
                    </span>
                  )}
                </Show>
              }
            >
              {(current) => (
                <span
                  class="flex max-w-full items-center gap-2 text-sm text-muted-foreground"
                  data-slot="automation-worker-current"
                >
                  <Spinner size="inline" label={false} />
                  <span class="min-w-0 truncate" title={current().title}>
                    {`Working on ${current().title}`}
                  </span>
                </span>
              )}
            </Show>
          </div>
        </SettingsRow>
      )}
    </Show>
  )
}

function WebhookSetupPanel(props: { setup: AutomationWebhookSetup; onDone: () => void }) {
  return (
    <section
      aria-label="Webhook setup"
      data-slot="automation-webhook-setup"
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
        complete
        language="json"
        size="sm"
        code={webhookExample(props.setup.automation.automationId, props.setup.endpoint.workspaceId)}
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
  run: AutomationRun
  automation: Automation
  busy: boolean
  formatTime: (iso: string) => string
  onCancel: () => void
  onPause: () => void
  onDecide: (step: AutomationStepRun, decision: 'approve' | 'reject', note: string) => void
}) {
  // The steps as this version declares them; an older run's version is the closest we have.
  const declaredSteps = createMemo(
    () => new Map(props.automation.spec.steps.map((step) => [step.id, step]))
  )
  const declared = (stepId: string) => declaredSteps().get(stepId)
  const title = (stepId: string) => declared(stepId)?.title ?? stepId
  const needsReason = (stepId: string) =>
    declared(stepId)?.reasonRequiredOn?.includes('reject') === true
  const summaryText = createMemo(() => runSummary(props.run, props.formatTime))
  return (
    <li
      data-slot="automation-run"
      data-run-id={props.run.runId}
      class="flex min-w-0 flex-col gap-2 text-sm wrap-anywhere"
    >
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span class="flex min-w-0 flex-auto items-center gap-2">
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
          <span class="truncate text-muted-foreground" title={summaryText()}>
            {summaryText()}
          </span>
        </span>
        <Show when={runIsActive(props.run)}>
          <span class="ms-auto flex shrink-0 items-center gap-1">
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
              ? `${title(failure().stepId!)}: ${runFailureText(props.run)}`
              : runFailureText(props.run)}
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
          <For each={props.run.steps ?? []} keyed={(step) => step.stepId}>
            {(step) => {
              const [reason, setReason] = createSignal('')
              return (
                <li
                  data-slot="automation-step-run"
                  data-step-id={step().stepId}
                  class="flex flex-col gap-1"
                >
                  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span class="flex min-w-0 flex-auto items-center gap-2">
                      <Badge variant={stepBadge(step().state)}>
                        {STEP_STATE_LABELS[step().state]}
                      </Badge>
                      <span class="truncate" title={title(step().stepId)}>
                        {title(step().stepId)}
                      </span>
                    </span>
                    <Show
                      when={
                        step().kind === 'approval' &&
                        step().state === 'waiting' &&
                        runIsActive(props.run)
                      }
                    >
                      <span class="ms-auto flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          disabled={props.busy}
                          onClick={() => props.onDecide(step(), 'approve', reason())}
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={props.busy || (needsReason(step().stepId) && !reason().trim())}
                          onClick={() => props.onDecide(step(), 'reject', reason())}
                        >
                          Reject
                        </Button>
                      </span>
                    </Show>
                  </div>
                  <Show
                    when={
                      step().kind === 'approval' &&
                      step().state === 'waiting' &&
                      runIsActive(props.run)
                    }
                  >
                    <Input
                      aria-label={`Reason for ${title(step().stepId)}`}
                      placeholder={
                        needsReason(step().stepId)
                          ? 'Reason (needed to reject)'
                          : 'Reason (optional)'
                      }
                      maxlength={2000}
                      value={reason()}
                      onInput={(event) => setReason(event.currentTarget.value)}
                    />
                  </Show>
                  <Show when={stepDetail(step(), props.formatTime)}>
                    {(detail) => <span class="text-muted-foreground">{detail()}</span>}
                  </Show>
                  <Show when={step().summary}>
                    {(summary) => <span class="text-pretty">{summary()}</span>}
                  </Show>
                  <For each={outputLines(step(), declared(step().stepId))}>
                    {(line) => <span class="font-mono text-xs break-words">{line}</span>}
                  </For>
                  <Show when={stepSessionId(step())}>
                    <span class="text-muted-foreground">
                      In Dev on this computer: {`Automation · ${title(step().stepId)}`}
                    </span>
                  </Show>
                </li>
              )
            }}
          </For>
        </ol>
      </Show>
    </li>
  )
}

function FieldProblem(props: { id: string; message: string | undefined }) {
  return (
    <Show when={props.message}>
      {(message) => (
        <span id={props.id} class="text-sm text-destructive">
          {message()}
        </span>
      )}
    </Show>
  )
}

/** A saved precheck whose output field no longer qualifies stays listed, so the select never reads blank. */
const stalePrecheck = (step: AutomationDraft['steps'][number]) =>
  step.continueIf && !precheckFields(step).includes(step.continueIf)
    ? [{ value: step.continueIf, label: `Pick again: ${step.continueIf} can’t be used` }]
    : []

/** The one automation editor, shared by Settings › Machines and Agent view › Automations. */
export function AutomationEditor(props: {
  editing: Editing
  busy: boolean
  problem: (field: string) => string | undefined
  update: (change: (draft: AutomationDraft) => AutomationDraft) => void
  onSave: () => void
  onCancel: () => void
}) {
  const draft = () => props.editing.draft
  // Rows follow positions, not objects, so typing in a step keeps its field focused.
  const stepIndexes = () => draft().steps.map((_, index) => index)
  const inputIndexes = () => draft().inputs.map((_, index) => index)
  const setStep = (index: number, change: Partial<AutomationDraft['steps'][number]>) =>
    props.update((current) => ({
      ...current,
      steps: current.steps.map((step, at) => (at === index ? { ...step, ...change } : step)),
    }))
  type OutputField = AutomationDraft['steps'][number]['outputs'][number]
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
  const formId = createUniqueId()
  const problemId = (field: string) => `${formId}-${field.replaceAll('.', '-')}`
  // What is wrong with a field is read with it, not only drawn under it.
  const invalid = (field: string) => (props.problem(field) ? 'true' : undefined)
  const why = (field: string) => (props.problem(field) ? problemId(field) : undefined)

  let form: HTMLFormElement | undefined
  /** A removed row's place is taken by the next row, or the one before: its first field. */
  const focusRow = (rows: string, index: number, add: string) =>
    queueMicrotask(() => {
      const left = [...(form?.querySelectorAll<HTMLElement>(rows) ?? [])]
      const row = left[Math.min(index, left.length - 1)]
      const target = row?.querySelector<HTMLElement>('input') ?? form?.querySelector(add)
      if (target instanceof HTMLElement) target.focus()
    })
  const setInput = (index: number, change: Partial<AutomationDraft['inputs'][number]>) =>
    props.update((current) => ({
      ...current,
      inputs: current.inputs.map((input, at) => (at === index ? { ...input, ...change } : input)),
    }))

  return (
    <form
      ref={(element) => (form = element)}
      aria-label={props.editing.automation ? 'Edit automation' : 'New automation'}
      autocomplete="off"
      class="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        props.onSave()
        // A refused save says why at the first field it is about.
        queueMicrotask(() => form?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
      }}
    >
      <Show when={props.editing.automation?.approval}>
        <p class="px-4 pt-4 text-sm text-muted-foreground">
          Saving makes a new version. Its schedule waits for a new approval.
        </p>
      </Show>
      <SettingsRow orientation="vertical" label="Name">
        <div class="flex flex-col gap-3">
          <Input
            aria-label="Automation name"
            ref={focusWithAttentionOnMount}
            aria-invalid={invalid('name')}
            aria-describedby={why('name')}
            maxlength={120}
            value={draft().name}
            onInput={(event) => {
              const name = event.currentTarget.value
              props.update((current) => ({ ...current, name }))
            }}
          />
          <FieldProblem id={problemId('name')} message={props.problem('name')} />
        </div>
      </SettingsRow>
      <SettingsRow orientation="vertical" label="Description">
        <Textarea
          aria-label="Automation description"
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
        <div class="flex flex-col gap-3">
          <ol class="flex flex-col gap-3" aria-label="Steps">
            <For each={stepIndexes()}>
              {(index) => (
                <li
                  data-slot="automation-step"
                  class="flex flex-col gap-2 rounded-lg border border-border p-3"
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <Input
                      class="min-w-40 flex-1"
                      aria-label={`Step ${index + 1} title`}
                      aria-invalid={invalid(`steps.${index}.title`)}
                      aria-describedby={why(`steps.${index}.title`)}
                      placeholder="Review the open pull requests"
                      maxlength={200}
                      value={draft().steps[index]?.title ?? ''}
                      onInput={(event) => setStep(index, { title: event.currentTarget.value })}
                    />
                    <NativeSelect
                      aria-label={`Step ${index + 1} kind`}
                      size="sm"
                      wrapperClass="max-w-full"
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
                      aria-label={`Remove step ${index + 1}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={draft().steps.length <= 1}
                      onClick={() => {
                        props.update((current) => ({
                          ...current,
                          steps: current.steps.filter((_, at) => at !== index),
                        }))
                        focusRow(
                          '[data-slot="automation-step"]',
                          index,
                          '[data-automation-add="step"]'
                        )
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                  <FieldProblem
                    id={problemId(`steps.${index}.title`)}
                    message={props.problem(`steps.${index}.title`)}
                  />
                  <Show when={draft().steps[index]?.kind === 'agent'}>
                    <Textarea
                      aria-label={`Step ${index + 1} prompt`}
                      aria-invalid={invalid(`steps.${index}.prompt`)}
                      aria-describedby={why(`steps.${index}.prompt`)}
                      placeholder="What should the agent do?"
                      rows={3}
                      maxlength={8000}
                      value={draft().steps[index]?.prompt ?? ''}
                      onInput={(event) => setStep(index, { prompt: event.currentTarget.value })}
                    />
                    <FieldProblem
                      id={problemId(`steps.${index}.prompt`)}
                      message={props.problem(`steps.${index}.prompt`)}
                    />
                    <ul
                      class="flex flex-col gap-2"
                      aria-label={`Step ${index + 1} output fields`}
                      data-automation-outputs={index}
                    >
                      <For each={(draft().steps[index]?.outputs ?? []).map((_, at) => at)}>
                        {(at) => (
                          <li class="flex flex-col gap-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <Input
                                class="min-w-40 flex-1"
                                aria-label={`Step ${index + 1} output ${at + 1} name`}
                                aria-invalid={invalid(`steps.${index}.outputs.${at}.name`)}
                                aria-describedby={why(`steps.${index}.outputs.${at}.name`)}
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
                                wrapperClass="max-w-full"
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
                                aria-label={`Remove step ${index + 1} output ${at + 1}`}
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setOutputs(index, (outputs) =>
                                    outputs.filter((_, position) => position !== at)
                                  )
                                  focusRow(
                                    `[data-automation-outputs="${index}"] > li`,
                                    at,
                                    `[data-automation-add="output-${index}"]`
                                  )
                                }}
                              >
                                Remove
                              </Button>
                            </div>
                            <FieldProblem
                              id={problemId(`steps.${index}.outputs.${at}.name`)}
                              message={props.problem(`steps.${index}.outputs.${at}.name`)}
                            />
                          </li>
                        )}
                      </For>
                    </ul>
                    <FieldProblem
                      id={problemId(`steps.${index}.outputs`)}
                      message={props.problem(`steps.${index}.outputs`)}
                    />
                    <div class="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-automation-add={`output-${index}`}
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
                        <span class="min-w-0 text-sm wrap-anywhere text-muted-foreground">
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
                          aria-invalid={invalid(`steps.${index}.continueIf`)}
                          aria-describedby={why(`steps.${index}.continueIf`)}
                          size="sm"
                          wrapperClass="max-w-full"
                          value={draft().steps[index]?.continueIf ?? ''}
                          options={[
                            { value: '', label: 'Always continue' },
                            ...precheckFields(draft().steps[index]!).map((name) => ({
                              value: name,
                              label: `Continue only if ${name} is true`,
                            })),
                            ...stalePrecheck(draft().steps[index]!),
                          ]}
                          onChange={(event) =>
                            setStep(index, { continueIf: event.currentTarget.value })
                          }
                        />
                        <span class="text-sm text-muted-foreground">
                          Otherwise the later steps are skipped.
                        </span>
                      </div>
                      <FieldProblem
                        id={problemId(`steps.${index}.continueIf`)}
                        message={props.problem(`steps.${index}.continueIf`)}
                      />
                    </Show>
                  </Show>
                  <Show when={draft().steps[index]?.kind === 'approval'}>
                    <div class="flex flex-wrap items-center gap-2">
                      <Input
                        class="w-32"
                        aria-label={`Step ${index + 1} decide within minutes`}
                        aria-invalid={invalid(`steps.${index}.timeout`)}
                        aria-describedby={why(`steps.${index}.timeout`)}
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
                        wrapperClass="max-w-full"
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
                    <FieldProblem
                      id={problemId(`steps.${index}.timeout`)}
                      message={props.problem(`steps.${index}.timeout`)}
                    />
                  </Show>
                </li>
              )}
            </For>
          </ol>
          <FieldProblem id={problemId('steps')} message={props.problem('steps')} />
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-automation-add="step"
              disabled={draft().steps.length >= MAX_STEPS}
              onClick={() =>
                props.update((current) => ({ ...current, steps: [...current.steps, newStep()] }))
              }
            >
              Add step
            </Button>
          </div>
        </div>
      </SettingsRow>
      <SettingsRow orientation="vertical" label="Inputs">
        <div class="flex flex-col gap-3">
          <Show
            when={draft().inputs.length > 0}
            fallback={
              <span class="text-sm text-muted-foreground">
                Values a person fills in on each manual run.
              </span>
            }
          >
            <ul class="flex flex-col gap-2" aria-label="Inputs" data-automation-inputs="">
              <For each={inputIndexes()}>
                {(index) => (
                  <li class="flex flex-col gap-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <Input
                        class="min-w-40 flex-1"
                        aria-label={`Input ${index + 1} name`}
                        aria-invalid={invalid(`inputs.${index}.name`)}
                        aria-describedby={why(`inputs.${index}.name`)}
                        placeholder="branch"
                        maxlength={64}
                        value={draft().inputs[index]?.name ?? ''}
                        onInput={(event) => setInput(index, { name: event.currentTarget.value })}
                      />
                      <NativeSelect
                        aria-label={`Input ${index + 1} type`}
                        size="sm"
                        wrapperClass="max-w-full"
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
                        aria-label={`Remove input ${index + 1}`}
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          props.update((current) => ({
                            ...current,
                            inputs: current.inputs.filter((_, at) => at !== index),
                          }))
                          focusRow(
                            '[data-automation-inputs] > li',
                            index,
                            '[data-automation-add="input"]'
                          )
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                    <FieldProblem
                      id={problemId(`inputs.${index}.name`)}
                      message={props.problem(`inputs.${index}.name`)}
                    />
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
              data-automation-add="input"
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
        </div>
      </SettingsRow>
      <SettingsRow
        orientation="vertical"
        label="Schedule"
        description="Runs on its own only once you approve this version."
      >
        <div class="flex flex-col gap-3">
          <Switch
            label="Run on a schedule"
            checked={draft().scheduled}
            onChange={(scheduled) => props.update((current) => ({ ...current, scheduled }))}
          />
          <Show when={draft().scheduled}>
            <div class="flex flex-wrap items-center gap-2">
              <Input
                class="min-w-40 flex-1"
                aria-label="Cron schedule"
                aria-invalid={invalid('schedule.cron')}
                aria-describedby={why('schedule.cron')}
                placeholder="0 9 * * 1-5"
                maxlength={120}
                value={draft().cron}
                onInput={(event) => {
                  const cron = event.currentTarget.value
                  props.update((current) => ({ ...current, cron }))
                }}
              />
              <Input
                class="min-w-40 flex-1"
                aria-label="Time zone"
                aria-invalid={invalid('schedule.timeZone')}
                aria-describedby={why('schedule.timeZone')}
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
                wrapperClass="max-w-full"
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
                aria-invalid={invalid('schedule.expireAfterMinutes')}
                aria-describedby={why('schedule.expireAfterMinutes')}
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
            <FieldProblem
              id={problemId('schedule.cron')}
              message={props.problem('schedule.cron')}
            />
            <FieldProblem
              id={problemId('schedule.timeZone')}
              message={props.problem('schedule.timeZone')}
            />
            <FieldProblem
              id={problemId('schedule.expireAfterMinutes')}
              message={props.problem('schedule.expireAfterMinutes')}
            />
            <FieldProblem id={problemId('schedule')} message={props.problem('schedule')} />
          </Show>
        </div>
      </SettingsRow>
      <div class="flex flex-wrap items-center gap-2 p-4">
        <Button type="submit" size="sm" disabled={props.busy}>
          <Show when={props.busy}>
            <Spinner size="inline" label={false} />
          </Show>
          {props.editing.automation ? 'Save new version' : 'Save automation'}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
