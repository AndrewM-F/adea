/*
 * Agent view › Automations (adea#441): the selected agent's recurring automations, beside its
 * conversation. The same automations, host and editor as Settings › Machines › Octy › Automations
 * (automations-pane.tsx); nothing here keeps a copy of its own.
 *
 * The list groups Built in (the host marks them) and Yours, each row with its switch, its next run
 * in the schedule's time zone and its last outcome. Opening one shows its schedule, steps and
 * recent runs with their real state; a run links to its Task, or to the session a step ran in,
 * only when the host reported one. A saved version nobody has enabled is a proposal: off, never
 * started by Save, and enabled only from its preview. Run now is its own action and goes through
 * the host's own gate.
 *
 * Only the workspace's lead (Octy) has automations on this computer's agent host: another agent
 * shows none, and switching agents or workspaces drops whatever was shown or still on its way.
 */
import type { JSX } from '@solidjs/web'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { statusDotVariants, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { cn } from '@adea-ai/ui/lib/utils'
import { ArrowLeft, ArrowUp, ChevronDown, ChevronRight, Pencil, Play, Trash2 } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from 'solid-js'

import {
  AutomationDeleteDialog,
  canDeleteAutomation,
  deleteAutomation,
} from './automation-delete-dialog'
import { AutomationPayerDialog } from './automation-payer-dialog'
import { askPayer, showRunToast, type PayerGate } from './automation-run-toast'
import { runAutomationNow } from './automation-run-now'
import {
  automationChecks,
  automationsScopeKey,
  CHECK_VERDICT_TEXT,
  automationSwitch,
  groupAutomations,
  isProposal,
  lastRunText,
  latestRuns,
  missedText,
  nextOccurrences,
  reconcileRecords,
  runLink,
  runOutcome,
  scheduleText,
  zonedTime,
  type AutomationsAgent,
  type CheckVerdict,
  type RunLink,
  type RunTone,
} from './agent-automations-model'
import {
  automationErrorMessage,
  draftFromSpec,
  draftProblems,
  emptyDraft,
  newStep,
  specFromDraft,
  type AutomationDraft,
} from './automations-model'
import { AutomationEditor, type Editing } from './automations-pane'
import type {
  Automation,
  AutomationCheckout,
  AutomationInputValues,
  AutomationRun,
  AutomationStepWorker,
  AutomationsService,
} from './platform'
import { keepFocus } from './keep-focus'
import { createTickingClock } from './ticking-clock'
import { visibleInterval } from './visible-interval'

/** How often the list and last outcomes are read again while the panel shows. */
const LIST_POLL_MS = 30_000
/** How often an open automation's runs are read again while one is still going. */
const LIVE_RUNS_MS = 5_000
/** Runs an open automation shows. */
const RECENT_RUNS = 10
const OPEN_STORAGE_PREFIX = 'adea:agent-automations-open:v1:'

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
/** The day and time zone that short times are written for. */
type ShownDay = Readonly<{ day: string; zone: string }>
/**
 * Today, here. An unchanged list keeps its records and so its rows: what they say of a time moves
 * with this, past midnight and into another time zone, not with a new answer.
 */
function createShownDay(clock: () => number) {
  return createMemo(
    (): ShownDay => ({ day: new Date(clock()).toDateString(), zone: localTimeZone() }),
    { equals: (left, right) => left.day === right.day && left.zone === right.zone }
  )
}
let shortFormats:
  | Readonly<{ zone: string; time: Intl.DateTimeFormat; date: Intl.DateTimeFormat }>
  | undefined
/** `8:00 AM` today, `Dec 12` before. */
function shortWhen(iso: string, { day, zone }: ShownDay): string {
  const at = new Date(iso)
  const sameDay = at.toDateString() === day
  try {
    // Kept for the zone they were made in: a formatter goes on in that one after a move.
    if (shortFormats?.zone !== zone)
      shortFormats = {
        zone,
        time: new Intl.DateTimeFormat('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          timeZone: zone,
        }),
        date: new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: zone }),
      }
    return (sameDay ? shortFormats.time : shortFormats.date).format(at)
  } catch {
    return sameDay
      ? at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
      : at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }
}

const RUN_TONES: Readonly<Record<RunTone, StatusTone>> = {
  success: 'success',
  quiet: 'neutral',
  failed: 'danger',
  active: 'info',
  stopped: 'unknown',
}

const VERDICT_TONES: Readonly<Record<CheckVerdict, StatusTone>> = {
  quiet: 'neutral',
  actionable: 'info',
  failure: 'danger',
}

function readOpen(scope: string): string | undefined {
  try {
    return window.localStorage.getItem(OPEN_STORAGE_PREFIX + scope) ?? undefined
  } catch {
    return undefined
  }
}
function writeOpen(scope: string, automationId: string | undefined): void {
  try {
    if (automationId) window.localStorage.setItem(OPEN_STORAGE_PREFIX + scope, automationId)
    else window.localStorage.removeItem(OPEN_STORAGE_PREFIX + scope)
  } catch {
    // Storage refused: the open automation lasts for this window only.
  }
}

/** A described automation as a draft: the words become its name and its one agent step. */
function describedDraft(text: string): AutomationDraft {
  const words = text.trim().replaceAll(/\s+/g, ' ')
  const name = words.length > 120 ? `${words.slice(0, 119)}…` : words
  return {
    ...emptyDraft(localTimeZone()),
    name,
    steps: [{ ...newStep(), title: name, prompt: text.trim() }],
  }
}

export function AgentAutomations(props: {
  service: AutomationsService
  workspaceId: string | undefined
  /** The agent Agent view shows; none while no conversation is open. */
  agent: AutomationsAgent | undefined
  /**
   * Sits above the list: the "Background work" pause card (adea#442) goes here. Shown whenever the
   * agent has automations on this computer.
   */
  header?: JSX.Element
  /** `split` shows the list and the open automation side by side (the full-size sidebar). */
  layout?: 'stack' | 'split'
  /** Opens a Task a run reported; without it a task reference is not a link. */
  onOpenTask?: (taskId: string) => void
  /** Opens the session a run's step ran in; without it a session reference is not a link. */
  onOpenSession?: (runtimeSessionId: string) => void
  /** The automations after each read (undefined while none are known), e.g. for the header. */
  onAutomations?: (automations: readonly Automation[] | undefined) => void
}) {
  const scope = createMemo(() => automationsScopeKey(props.workspaceId, props.agent))
  const [available, setAvailable] = createSignal<boolean>()
  const [automations, setAutomations] = createSignal<readonly Automation[]>()
  const [allRuns, setAllRuns] = createSignal<readonly AutomationRun[]>([])
  const [worker, setWorker] = createSignal<AutomationStepWorker>()
  const [checkouts, setCheckouts] = createSignal<readonly AutomationCheckout[]>([])
  const [openId, setOpenId] = createSignal<string>()
  const [runs, setRuns] = createSignal<readonly AutomationRun[]>()
  const [editing, setEditing] = createSignal<Editing>()
  const [deleting, setDeleting] = createSignal<Automation>()
  const [showProblems, setShowProblems] = createSignal(false)
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  /** Why the first read failed, while there is no list to show. */
  const [unread, setUnread] = createSignal<string>()
  const [described, setDescribed] = createSignal('')
  const [inputs, setInputs] = createSignal<Record<string, string | boolean>>()
  const [builtInOpen, setBuiltInOpen] = createSignal(true)
  const [yoursOpen, setYoursOpen] = createSignal(true)
  createNoticeToast(error, { key: 'agent-automation-error' })
  const clock = createTickingClock()
  const today = createShownDay(clock)

  // Every answer is for the scope it was asked in; one that arrives after a switch is dropped.
  let epoch = 0
  const current = (asked: number, askedScope: string) => asked === epoch && scope() === askedScope

  const readList = async (
    askedScope: string,
    workspaceId: string,
    service: AutomationsService = props.service
  ) => {
    const asked = epoch
    try {
      const [list, every] = await Promise.all([
        service.list(workspaceId),
        service.runs(workspaceId).catch(() => [] as readonly AutomationRun[]),
      ])
      if (!current(asked, askedScope)) return
      // Keep the records already shown when a poll returns the same values as fresh objects.
      setAutomations((shown) => reconcileRecords(shown, list, (entry) => entry.automationId))
      setUnread(undefined)
      setAllRuns((shown) => reconcileRecords(shown, every, (entry) => entry.runId))
      const open = openId()
      if (open && !list.some((entry) => entry.automationId === open)) show(undefined)
    } catch (failure) {
      if (!current(asked, askedScope)) return
      if (automations()) setError(automationErrorMessage(failure))
      else setUnread(automationErrorMessage(failure))
    }
  }
  const readRuns = async (automationId: string) => {
    const askedScope = scope()
    const workspaceId = props.workspaceId
    if (!askedScope || !workspaceId) return
    const asked = epoch
    try {
      const answer = await props.service.runs(workspaceId, automationId)
      if (current(asked, askedScope) && openId() === automationId)
        setRuns((shown) =>
          reconcileRecords(shown, answer.slice(0, RECENT_RUNS), (entry) => entry.runId)
        )
    } catch (failure) {
      if (current(asked, askedScope) && openId() === automationId) {
        setRuns((shown) => shown ?? [])
        setError(automationErrorMessage(failure))
      }
    }
  }

  // A new workspace or agent starts from nothing: no row, run or open automation carries over.
  createEffect(
    () => ({ askedScope: scope(), workspaceId: props.workspaceId, service: props.service }),
    ({ askedScope, workspaceId, service }) => {
      epoch += 1
      setAvailable(undefined)
      setAutomations(undefined)
      setUnread(undefined)
      setAllRuns([])
      setRuns(undefined)
      setEditing(undefined)
      setDeleting(undefined)
      setInputs(undefined)
      setWorker(undefined)
      setCheckouts([])
      setOpenId(undefined)
      if (!askedScope || !workspaceId) return
      const asked = epoch
      void service
        .available(workspaceId)
        .catch(() => false)
        .then((served) => {
          if (!current(asked, askedScope)) return
          setAvailable(served)
          if (!served) return
          // The automation open before a reload opens again once it is listed.
          const restored = readOpen(askedScope)
          void readList(askedScope, workspaceId, service).then(() => {
            if (
              restored &&
              current(asked, askedScope) &&
              automations()?.some((entry) => entry.automationId === restored)
            )
              show(restored)
          })
          void Promise.all([
            service.stepWorker(workspaceId).catch(() => undefined),
            service.checkouts(workspaceId).catch(() => [] as const),
          ]).then(([status, list]) => {
            if (!current(asked, askedScope)) return
            setWorker(status)
            setCheckouts(list)
          })
        })
      // Changes made in Settings show here on the next read: same records, no copies.
      return visibleInterval(() => {
        if (current(asked, askedScope) && available())
          void readList(askedScope, workspaceId, service)
      }, LIST_POLL_MS)
    }
  )

  createEffect(automations, (list) => {
    props.onAutomations?.(list)
  })

  const live = createMemo(() => (runs() ?? []).some((run) => runOutcome(run).tone === 'active'))
  createEffect(live, (on) => {
    if (!on) return
    return visibleInterval(() => {
      const open = openId()
      if (open) void readRuns(open)
    }, LIVE_RUNS_MS)
  })

  // In the sidebar an open automation, its editor and the list take each other's place, and a run
  // form or a button goes once it was used: the keyboard follows to what took its place.
  let root: HTMLDivElement | undefined
  let lastShown: string | undefined
  onSettled(() =>
    root
      ? keepFocus(root, () => {
          const rows = [...(root?.querySelectorAll<HTMLElement>('[data-automation-row]') ?? [])]
          return (
            root?.querySelector<HTMLElement>('[data-automation-heading]') ??
            rows.find((row) => row.dataset.automationRow === lastShown) ??
            rows[0] ??
            root?.querySelector<HTMLElement>('[data-agent-automations-add] input')
          )
        })
      : undefined
  )

  function show(automationId: string | undefined) {
    lastShown = automationId ?? lastShown
    setOpenId(automationId)
    setRuns(undefined)
    setInputs(undefined)
    setEditing(undefined)
    const askedScope = scope()
    if (askedScope) writeOpen(askedScope, automationId)
    if (automationId) void readRuns(automationId)
  }

  const grouped = createMemo(() => groupAutomations(automations() ?? []))
  const lastRuns = createMemo(() => latestRuns(allRuns()))
  const openAutomation = createMemo(() => {
    const id = openId()
    return id === undefined ? undefined : automations()?.find((entry) => entry.automationId === id)
  })

  // A change answered after a switch belongs to the agent or workspace it was made in: dropped.
  const act = async <T,>(key: string, change: () => Promise<T>): Promise<T | undefined> => {
    const asked = epoch
    setBusy(key)
    setError(undefined)
    try {
      const answer = await change()
      return asked === epoch ? answer : undefined
    } catch (failure) {
      if (asked === epoch) setError(automationErrorMessage(failure))
      return undefined
    } finally {
      setBusy(undefined)
    }
  }
  const replace = (automation: Automation) =>
    setAutomations((list) => {
      const shown = list ?? []
      return shown.some((entry) => entry.automationId === automation.automationId)
        ? shown.map((entry) =>
            entry.automationId === automation.automationId ? automation : entry
          )
        : [...shown, automation]
    })

  /** Turns a version on (it may then run on its own) or off; never starts a run. */
  const setEnabled = async (automation: Automation, on: boolean) => {
    const workspaceId = props.workspaceId
    if (!workspaceId) return
    const changed = await act(`switch:${automation.automationId}`, () =>
      props.service.approve(
        workspaceId,
        automation.automationId,
        automation.version,
        on ? 'unattended' : 'revoked'
      )
    )
    if (changed) replace(changed)
  }
  /** The dialog's answer; a refusal reads the list again, so it shows what the host has. */
  const answerDelete = async (confirmed: boolean) => {
    const automation = deleting()
    const workspaceId = props.workspaceId
    const askedScope = scope()
    setDeleting(undefined)
    if (!confirmed || !automation || !workspaceId || !askedScope) return
    const { automationId } = automation
    const gone = await act(`delete:${automationId}`, () =>
      deleteAutomation(props.service, workspaceId, automation)
    )
    if (scope() !== askedScope) return
    if (!gone) return void readList(askedScope, workspaceId)
    setAutomations((list) => list?.filter((entry) => entry.automationId !== automationId))
    if (openId() === automationId) show(undefined)
  }
  /** The row's switch: a proposal opens its preview first; nothing is enabled unseen. */
  const flip = (automation: Automation, on: boolean) => {
    if (on && isProposal(automation) && openId() !== automation.automationId)
      return show(automation.automationId)
    void setEnabled(automation, on)
  }

  // Run now passes the payer gate and is followed to its end (automation-run-now.ts).
  const [payerGate, setPayerGate] = createSignal<PayerGate>()
  // A run still followed when the view closes is left to the host; nothing more is read.
  let closed = false
  onCleanup(() => {
    closed = true
  })
  const startRun = async (automation: Automation, values: AutomationInputValues) => {
    const workspaceId = props.workspaceId
    if (!workspaceId) return
    const asked = epoch
    const key = `run:${automation.automationId}`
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
          if (asked !== epoch) return
          setInputs(undefined)
          if (busy() === key) setBusy(undefined)
          void readRuns(automation.automationId)
        },
        live: () => !closed && asked === epoch,
      })
      if (asked !== epoch) return
      showRunToast(automation.spec.name, outcome)
      if (outcome.kind === 'ended' || outcome.kind === 'stuck')
        await readRuns(automation.automationId)
    } catch (failure) {
      if (asked === epoch) setError(automationErrorMessage(failure))
    } finally {
      if (busy() === key) setBusy(undefined)
    }
  }
  const runNow = (automation: Automation) => {
    if (automation.spec.inputs.length === 0) return void startRun(automation, {})
    const values: Record<string, string | boolean> = {}
    for (const input of automation.spec.inputs)
      values[input.name] = input.type === 'boolean' ? false : ''
    setInputs(values)
    queueMicrotask(() =>
      root?.querySelector<HTMLElement>('[data-automation-run-inputs] input')?.focus()
    )
  }
  /** Ends a run: its agent, if one is working, is stopped, and no other starts. */
  const cancelRun = async (run: AutomationRun) => {
    const workspaceId = props.workspaceId
    if (!workspaceId) return
    await act(`cancel:${run.runId}`, () => props.service.cancel(workspaceId, run.runId))
    await readRuns(run.automationId)
  }
  const submitInputs = (automation: Automation) => {
    const typed = inputs() ?? {}
    const values: Record<string, string | number | boolean> = {}
    for (const input of automation.spec.inputs) {
      const value = typed[input.name]
      if (input.type === 'boolean') values[input.name] = value === true
      else if (typeof value === 'string' && value.trim()) {
        if (input.type === 'number') {
          const number = Number(value)
          if (!Number.isFinite(number)) return void setError(`${input.name} must be a number.`)
          values[input.name] = number
        } else values[input.name] = value
      } else if (input.required) return void setError(`${input.name} is required.`)
    }
    void startRun(automation, values)
  }

  // ---- The shared editor ----------------------------------------------------------------------
  const edit = (automation?: Automation, draft?: AutomationDraft) => {
    setShowProblems(false)
    setInputs(undefined)
    setEditing(
      automation
        ? { automation, draft: draftFromSpec(automation.spec, localTimeZone()) }
        : { draft: draft ?? emptyDraft(localTimeZone()) }
    )
  }
  const problems = createMemo(() => {
    const shown = editing()
    return shown ? draftProblems(shown.draft) : []
  })
  /** Saves a new version, which is off until enabled from its preview; Save never runs it. */
  const save = async () => {
    const shown = editing()
    const workspaceId = props.workspaceId
    if (!shown || !workspaceId) return
    if (problems().length > 0) return void setShowProblems(true)
    const saved = await act('save', () =>
      props.service.save(
        workspaceId,
        specFromDraft(shown.draft),
        shown.automation
          ? {
              automationId: shown.automation.automationId,
              expectedVersion: shown.automation.version,
            }
          : undefined
      )
    )
    if (!saved) return
    replace(saved)
    setEditing(undefined)
    show(saved.automationId)
  }

  const describe = () => {
    const text = described().trim()
    if (!text) return
    setDescribed('')
    show(undefined)
    edit(undefined, describedDraft(text))
  }

  // ---- Views ----------------------------------------------------------------------------------
  const list = () => (
    <div class="flex min-h-0 flex-1 flex-col" data-agent-automations-list="">
      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-3">
        {props.header}
        <Show
          when={automations()}
          fallback={
            <Show
              when={unread()}
              fallback={<LoadingSkeleton label="Loading automations" count={3} />}
            >
              {(reason) => (
                <div class="flex flex-col items-start gap-2" data-agent-automations-unread="">
                  <EmptyDescription>
                    Your automations could not be loaded. {reason()}
                  </EmptyDescription>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setUnread(undefined)
                      const askedScope = scope()
                      if (askedScope && props.workspaceId)
                        void readList(askedScope, props.workspaceId)
                    }}
                  >
                    Try again
                  </Button>
                </div>
              )}
            </Show>
          }
        >
          {(shown) => (
            <Show
              when={shown().length > 0}
              fallback={<EmptyDescription>No automations yet.</EmptyDescription>}
            >
              <Show when={grouped().builtIn.length > 0}>
                <AutomationGroup
                  label="Built in"
                  items={grouped().builtIn}
                  open={builtInOpen()}
                  today={today()}
                  onToggle={() => setBuiltInOpen((open) => !open)}
                  selectedId={openId()}
                  lastRuns={lastRuns()}
                  busy={busy()}
                  onOpen={(automation) => show(automation.automationId)}
                  onFlip={flip}
                />
              </Show>
              <Show when={grouped().yours.length > 0}>
                <AutomationGroup
                  label="Yours"
                  items={grouped().yours}
                  open={yoursOpen()}
                  today={today()}
                  onToggle={() => setYoursOpen((open) => !open)}
                  selectedId={openId()}
                  lastRuns={lastRuns()}
                  busy={busy()}
                  onOpen={(automation) => show(automation.automationId)}
                  onFlip={flip}
                />
              </Show>
            </Show>
          )}
        </Show>
      </div>
      <form
        class="mx-3 mb-3"
        data-agent-automations-add=""
        onSubmit={(event) => {
          event.preventDefault()
          describe()
        }}
      >
        <InputGroup>
          <InputGroupInput
            placeholder="Describe an automation…"
            aria-label="New automation"
            value={described()}
            onInput={(event) => setDescribed(event.currentTarget.value)}
          />
          <InputGroupAddon align="inline-end">
            <ActionButton
              type="submit"
              variant="default"
              size="icon-xs"
              tooltip="New automation"
              aria-label="New automation"
              disabled={!described().trim()}
            >
              <ArrowUp aria-hidden="true" />
            </ActionButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  )

  const back = () => (
    <Show when={props.layout !== 'split'}>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Back to automations"
        aria-label="Back to automations"
        onClick={() => (editing() && openId() ? setEditing(undefined) : show(undefined))}
      >
        <ArrowLeft aria-hidden="true" />
      </ActionButton>
    </Show>
  )

  const editor = (shown: () => Editing) => (
    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto" data-agent-automation-editor="">
      <div class="flex items-center gap-1 px-3 pt-1">
        {back()}
        <h3
          class="m-0 min-w-0 flex-1 truncate text-sm font-medium"
          title={shown().automation?.spec.name}
        >
          {shown().automation?.spec.name ?? 'New automation'}
        </h3>
      </div>
      <AutomationEditor
        editing={shown()}
        busy={busy() !== undefined}
        problem={(field) =>
          showProblems() ? problems().find((entry) => entry.field === field)?.message : undefined
        }
        update={(change) => setEditing((now) => (now ? { ...now, draft: change(now.draft) } : now))}
        onSave={() => void save()}
        onCancel={() => setEditing(undefined)}
      />
    </div>
  )

  const detail = (automation: () => Automation) => (
    <AutomationDetail
      automation={automation()}
      agentName={props.agent?.name ?? 'Octy'}
      runs={runs()}
      now={clock()}
      today={today()}
      busy={busy()}
      worker={worker()}
      checkouts={checkouts()}
      inputs={inputs()}
      back={back()}
      linkable={(link) =>
        link.kind === 'task' ? props.onOpenTask !== undefined : props.onOpenSession !== undefined
      }
      onOpenLink={(link) =>
        link.kind === 'task' ? props.onOpenTask?.(link.taskId) : props.onOpenSession?.(link.id)
      }
      onRunNow={() => runNow(automation())}
      onCancelRun={(run) => void cancelRun(run)}
      onInput={(name, value) => setInputs((typed) => ({ ...typed, [name]: value }))}
      onSubmitInputs={() => submitInputs(automation())}
      onCancelInputs={() => setInputs(undefined)}
      onEnable={(on) => void setEnabled(automation(), on)}
      onEdit={() => edit(automation())}
      {...(canDeleteAutomation(props.service, automation())
        ? { onDelete: () => setDeleting(automation()) }
        : {})}
      onNotNow={() => show(undefined)}
    />
  )

  const side = () => (
    <Show
      when={editing()}
      fallback={
        <Show
          when={openAutomation()}
          fallback={
            <Show when={props.layout === 'split'}>
              <div class="flex flex-1 items-center justify-center p-6">
                <EmptyDescription>Pick an automation to see its runs.</EmptyDescription>
              </div>
            </Show>
          }
        >
          {(automation) => detail(automation)}
        </Show>
      }
    >
      {(shown) => editor(shown)}
    </Show>
  )

  return (
    <div
      ref={(element) => (root = element)}
      class="flex min-h-0 flex-1 flex-col"
      data-agent-automations=""
      data-agent-automations-scope={props.agent?.id}
    >
      <AutomationPayerDialog
        request={payerGate()?.request}
        onAnswer={(ok) => payerGate()?.answer(ok)}
      />
      <AutomationDeleteDialog automation={deleting()} onAnswer={(ok) => void answerDelete(ok)} />
      <Show
        when={scope()}
        fallback={
          <div class="flex flex-col gap-3 px-3 pb-3">
            <EmptyDescription>
              {props.agent
                ? `${props.agent.name} has no automations on this computer.`
                : 'Open a conversation to see its agent’s automations.'}
            </EmptyDescription>
          </div>
        }
      >
        <Show
          when={available() !== undefined}
          fallback={
            <div class="px-3 pb-3">
              <LoadingSkeleton label="Loading automations" count={3} />
            </div>
          }
        >
          <Show
            when={available()}
            fallback={
              <div class="flex flex-col gap-3 px-3 pb-3">
                {props.header}
                <EmptyDescription>
                  The agent host on this computer does not run automations yet.
                </EmptyDescription>
              </div>
            }
          >
            <Show
              when={props.layout === 'split'}
              fallback={
                <Show when={editing() || openAutomation()} fallback={list()}>
                  {side()}
                </Show>
              }
            >
              <div class="flex min-h-0 flex-1">
                <div class="flex min-h-0 w-md max-w-1/2 shrink-0 flex-col border-e border-border">
                  {list()}
                </div>
                <div class="flex min-h-0 min-w-0 flex-1 flex-col">{side()}</div>
              </div>
            </Show>
          </Show>
        </Show>
      </Show>
    </div>
  )
}

function AutomationGroup(props: {
  label: string
  items: readonly Automation[]
  open: boolean
  onToggle: () => void
  selectedId: string | undefined
  lastRuns: ReadonlyMap<string, AutomationRun>
  today: ShownDay
  busy: string | undefined
  onOpen: (automation: Automation) => void
  onFlip: (automation: Automation, on: boolean) => void
}) {
  const id = () => `agent-automations-${props.label.toLowerCase().replaceAll(' ', '-')}`
  return (
    <section aria-labelledby={`${id()}-label`} data-automation-group={props.label}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        id={`${id()}-label`}
        aria-expanded={props.open ? 'true' : 'false'}
        aria-controls={id()}
        onClick={() => props.onToggle()}
      >
        <span class="text-muted-foreground">
          {props.label === 'Yours' ? `Yours · ${props.items.length}` : props.label}
        </span>
        <Show when={props.open} fallback={<ChevronRight aria-hidden="true" />}>
          <ChevronDown aria-hidden="true" />
        </Show>
      </Button>
      <Show when={props.open}>
        <ul id={id()} class="m-0 flex list-none flex-col p-0">
          <For each={props.items} keyed={(item) => item.automationId}>
            {(automation) => (
              <li class="flex min-w-0 items-center gap-2">
                <AutomationRow
                  automation={automation()}
                  last={props.lastRuns.get(automation().automationId)}
                  today={props.today}
                  selected={automation().automationId === props.selectedId}
                  onOpen={() => props.onOpen(automation())}
                />
                <Show when={automationSwitch(automation()) !== 'none'}>
                  <Switch
                    class="me-2 shrink-0"
                    aria-label={`${automation().spec.name} on`}
                    checked={automationSwitch(automation()) === 'on'}
                    disabled={props.busy !== undefined}
                    onChange={(on) => props.onFlip(automation(), on)}
                  />
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}

/** When it runs next, in its own time zone, or why it does not. */
function cadenceText(automation: Automation): string {
  const schedule = automation.spec.schedule
  const state = automationSwitch(automation)
  if (!schedule) return automation.webhook ? 'When a webhook arrives' : 'Run by hand'
  if (state === 'off') return `Off · ${scheduleText(schedule)} · ${schedule.timeZone}`
  return automation.nextRunAt
    ? `Next ${zonedTime(automation.nextRunAt, schedule.timeZone)} · ${scheduleText(schedule)}`
    : `${scheduleText(schedule)} · ${schedule.timeZone}`
}

function AutomationRow(props: {
  automation: Automation
  last: AutomationRun | undefined
  today: ShownDay
  selected: boolean
  onOpen: () => void
}) {
  const off = () => automationSwitch(props.automation) === 'off'
  return (
    <Button
      type="button"
      variant={props.selected ? 'secondary' : 'ghost'}
      class="h-auto min-w-0 flex-1 items-start justify-start"
      title={props.automation.spec.name}
      aria-current={props.selected ? 'true' : undefined}
      data-automation-row={props.automation.automationId}
      onClick={() => props.onOpen()}
    >
      <span class="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5 text-start font-normal">
        {/* The name keeps the line: in a narrow sidebar the badge goes under it. */}
        <span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span
            class={cn(
              'max-w-full min-w-0 flex-auto truncate text-sm font-medium',
              off() && 'text-muted-foreground'
            )}
          >
            {props.automation.spec.name}
          </span>
          <Show when={isProposal(props.automation) && !props.automation.approval}>
            <Badge variant="outline" class="shrink-0">
              Proposed
            </Badge>
          </Show>
        </span>
        <span class="min-w-0 truncate text-xs text-muted-foreground">
          {cadenceText(props.automation)}
        </span>
        <span class="min-w-0 truncate text-xs text-muted-foreground" data-automation-last="">
          {lastRunText(props.last, (iso) => shortWhen(iso, props.today))}
        </span>
      </span>
    </Button>
  )
}

/** One fact of the schedule: its term, and the value on one line unless it may wrap. */
function Fact(props: { term: string; wrap?: boolean; children: JSX.Element }) {
  return (
    <div class="flex min-w-0 gap-4">
      <dt class="min-w-20 shrink-0 whitespace-nowrap text-muted-foreground">{props.term}</dt>
      <dd
        class={cn('m-0 min-w-0 flex-1', props.wrap ? 'text-pretty' : 'truncate')}
        title={!props.wrap && typeof props.children === 'string' ? props.children : undefined}
      >
        {props.children}
      </dd>
    </div>
  )
}

function AutomationDetail(props: {
  automation: Automation
  agentName: string
  runs: readonly AutomationRun[] | undefined
  now: number
  today: ShownDay
  busy: string | undefined
  worker: AutomationStepWorker | undefined
  checkouts: readonly AutomationCheckout[]
  inputs: Record<string, string | boolean> | undefined
  back: JSX.Element
  linkable: (link: RunLink) => boolean
  onOpenLink: (link: RunLink) => void
  onRunNow: () => void
  onCancelRun: (run: AutomationRun) => void
  onInput: (name: string, value: string | boolean) => void
  onSubmitInputs: () => void
  onCancelInputs: () => void
  onEnable: (on: boolean) => void
  onEdit: () => void
  /** Only for the person's own automations, where the host can delete them. */
  onDelete?: () => void
  onNotNow: () => void
}) {
  const automation = () => props.automation
  const schedule = () => automation().spec.schedule
  const state = () => automationSwitch(automation())
  const proposal = () => isProposal(automation())
  const busy = () => props.busy !== undefined
  // The times it runs (or, while off, would run), as the host's own schedule reads them.
  const upcoming = createMemo(() => {
    const shown = schedule()
    if (!shown) return []
    return nextOccurrences(shown, new Date(props.now), 3).map((at) =>
      zonedTime(at, shown.timeZone, false)
    )
  })
  const starts = () =>
    [
      ...(schedule() ? ['On its schedule'] : []),
      ...(automation().webhook ? ['By webhook'] : []),
    ].join(' · ') || 'By hand only'
  const checkout = () => {
    const worktreeId = props.worker?.enabled ? props.worker.worktreeId : undefined
    if (!worktreeId) return 'No checkout chosen for agent steps'
    return props.checkouts.find((entry) => entry.worktreeId === worktreeId)?.label ?? worktreeId
  }
  const runTimeOf = (iso: string) =>
    schedule() ? zonedTime(iso, schedule()!.timeZone, false) : shortWhen(iso, props.today)
  const runTime = (run: AutomationRun) => runTimeOf(run.scheduledFor ?? run.createdAt)
  // Each check step and its last answer in the runs shown.
  const checks = createMemo(() => automationChecks(automation(), props.runs ?? []))

  return (
    <div
      class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-4"
      data-agent-automation-detail={automation().automationId}
    >
      {/* The name keeps its room: in a narrow sidebar its controls take the next row. */}
      <div class="flex min-w-0 flex-wrap items-center gap-1 pt-1">
        <div class="flex min-w-0 flex-1 basis-40 items-center gap-1">
          {props.back}
          <h3
            tabindex={-1}
            class="m-0 min-w-0 flex-1 truncate text-sm font-medium outline-none"
            title={automation().spec.name}
            data-automation-heading=""
          >
            {automation().spec.name}
          </h3>
        </div>
        <div class="ms-auto flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy()}
            data-automation-run-now=""
            onClick={() => props.onRunNow()}
          >
            <Show
              when={props.busy === `run:${automation().automationId}`}
              fallback={<Play aria-hidden="true" />}
            >
              <Spinner size="inline" label={false} />
            </Show>
            Run now
          </Button>
          <Show when={state() !== 'none'}>
            <Switch
              class="mx-1 shrink-0"
              aria-label={`${automation().spec.name} on`}
              checked={state() === 'on'}
              disabled={busy()}
              onChange={(on) => props.onEnable(on)}
            />
          </Show>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Edit automation"
            aria-label="Edit automation"
            disabled={busy()}
            onClick={() => props.onEdit()}
          >
            <Pencil aria-hidden="true" />
          </ActionButton>
          <Show when={props.onDelete}>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip="Delete automation"
              aria-label="Delete automation"
              disabled={busy()}
              onClick={() => props.onDelete?.()}
            >
              <Trash2 aria-hidden="true" />
            </ActionButton>
          </Show>
        </div>
      </div>

      <Show when={proposal()}>
        <section
          aria-label="Proposed automation"
          class="flex flex-col gap-2 rounded-lg border border-border p-3"
          data-automation-proposal=""
        >
          <p class="m-0 text-sm text-muted-foreground">
            {`Off until you enable it. Version ${automation().version}.`}
          </p>
          <div class="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy()}
              data-automation-enable=""
              onClick={() => props.onEnable(true)}
            >
              Enable
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy()}
              onClick={() => props.onEdit()}
            >
              Edit
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => props.onNotNow()}>
              Not now
            </Button>
          </div>
        </section>
      </Show>

      <Show when={props.inputs}>
        {(typed) => (
          <form
            aria-label={`Run ${automation().spec.name}`}
            data-automation-run-inputs=""
            autocomplete="off"
            class="flex flex-col gap-2 rounded-lg border border-border p-3"
            onSubmit={(event) => {
              event.preventDefault()
              props.onSubmitInputs()
            }}
          >
            <For each={automation().spec.inputs}>
              {(input) => (
                <SettingsRow
                  orientation="vertical"
                  label={input.required ? `${input.name} (required)` : input.name}
                >
                  <Show
                    when={input.type === 'boolean'}
                    fallback={
                      <Input
                        aria-label={input.name}
                        inputmode={input.type === 'number' ? 'decimal' : 'text'}
                        value={String(typed()[input.name] ?? '')}
                        onInput={(event) => props.onInput(input.name, event.currentTarget.value)}
                      />
                    }
                  >
                    <Switch
                      aria-label={input.name}
                      checked={typed()[input.name] === true}
                      onChange={(checked) => props.onInput(input.name, checked)}
                    />
                  </Show>
                </SettingsRow>
              )}
            </For>
            <div class="flex gap-2">
              <Button type="submit" size="sm" disabled={busy()}>
                Run
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => props.onCancelInputs()}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Show>

      <Show when={automation().spec.description}>
        {(description) => (
          <p class="m-0 text-sm text-pretty wrap-anywhere text-muted-foreground">{description()}</p>
        )}
      </Show>

      <section aria-label="Schedule" class="flex flex-col gap-2">
        <h4 class="m-0 text-sm font-medium">Schedule</h4>
        <dl class="m-0 flex flex-col gap-1.5 text-sm">
          <Fact term="Starts">{starts()}</Fact>
          <Show when={schedule()}>
            {(shown) => (
              <>
                <Fact term="Runs">{`${scheduleText(shown())}, ${shown().timeZone}`}</Fact>
                <Fact term={state() === 'on' ? 'Next' : 'Would run'} wrap>
                  <span data-automation-next="">
                    {upcoming().join(' · ') || 'Never within a year'}
                  </span>
                </Fact>
                <Fact term="If missed">{missedText(shown())}</Fact>
              </>
            )}
          </Show>
          <Fact term="Runs on">{`${props.agentName} · this computer`}</Fact>
          <Fact term="Works in">{checkout()}</Fact>
        </dl>
      </section>

      <section aria-label="Steps" class="flex flex-col gap-2">
        <h4 class="m-0 text-sm font-medium">Steps</h4>
        <ol class="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
          <For each={automation().spec.steps}>
            {(step) => (
              <li class="flex min-w-0 items-baseline gap-2">
                <span class="min-w-0 flex-1 truncate" title={step.title}>
                  {step.title}
                </span>
                <span class="shrink-0 text-xs text-muted-foreground">
                  {step.kind === 'approval'
                    ? 'Your approval'
                    : step.kind === 'check'
                      ? 'Check'
                      : 'Agent'}
                </span>
              </li>
            )}
          </For>
        </ol>
      </section>

      <Show when={checks().length > 0}>
        <section
          aria-label="Checks without a model"
          class="flex flex-col gap-2"
          data-automation-checks=""
        >
          <h4 class="m-0 truncate text-sm font-medium">Checks without a model</h4>
          <ul class="m-0 flex list-none flex-col gap-2 p-0">
            <For each={checks()} keyed={(check) => check.stepId}>
              {(check) => (
                <li
                  class="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 text-sm"
                  data-automation-check={check().stepId}
                  data-check-verdict={check().verdict ?? 'none'}
                >
                  <span class="flex min-w-0 flex-1 basis-40 flex-col gap-0.5">
                    <span class="truncate font-medium" title={check().title}>
                      {check().title}
                    </span>
                    <span class="truncate text-xs text-muted-foreground" title={check().watches}>
                      {check().watches}
                    </span>
                  </span>
                  <span class="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground">
                    <Show when={check().verdict} fallback="No answer yet">
                      {(verdict) => (
                        <>
                          <span
                            class={statusDotVariants({ tone: VERDICT_TONES[verdict()] })}
                            aria-hidden="true"
                          />
                          {check().at
                            ? `${CHECK_VERDICT_TEXT[verdict()]} · ${runTimeOf(check().at!)}`
                            : CHECK_VERDICT_TEXT[verdict()]}
                        </>
                      )}
                    </Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>

      <section aria-label="Recent runs" class="flex flex-col gap-2">
        <h4 class="m-0 text-sm font-medium">Recent runs</h4>
        <Show
          when={props.runs}
          fallback={<LoadingSkeleton label="Loading runs" shape="lines" count={2} />}
        >
          {(runs) => (
            <Show
              when={runs().length > 0}
              fallback={<EmptyDescription>No runs yet.</EmptyDescription>}
            >
              <ul class="m-0 flex list-none flex-col gap-1 p-0" aria-label="Recent runs">
                <For each={runs()} keyed={(run) => run.runId}>
                  {(run) => {
                    const outcome = () => runOutcome(run())
                    const link = () => {
                      const found = runLink(run())
                      return found && props.linkable(found) ? found : undefined
                    }
                    const line = () => (
                      <span class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-start font-normal">
                        <span class="w-36 max-w-full shrink-0 truncate text-xs text-muted-foreground tabular-nums">
                          {runTime(run())}
                        </span>
                        {/* The outcome keeps its words: in a narrow sidebar it goes under the time. */}
                        <span class="flex min-w-0 flex-1 basis-32 items-center gap-2">
                          <span
                            class={statusDotVariants({ tone: RUN_TONES[outcome().tone] })}
                            aria-hidden="true"
                          />
                          <span
                            class={cn(
                              'min-w-0 flex-1 truncate text-sm',
                              outcome().tone === 'quiet' && 'text-muted-foreground'
                            )}
                            title={outcome().text}
                          >
                            {outcome().text}
                          </span>
                        </span>
                      </span>
                    )
                    return (
                      <li
                        class="flex min-w-0 flex-wrap items-center gap-1"
                        data-run-id={run().runId}
                        data-run-tone={outcome().tone}
                      >
                        <Show
                          when={link()}
                          fallback={
                            <div class="flex min-w-0 flex-1 basis-40 items-center px-2 py-1.5">
                              {line()}
                            </div>
                          }
                        >
                          {(target) => (
                            <Button
                              type="button"
                              variant="ghost"
                              class="h-auto min-w-0 flex-1 basis-40 justify-start"
                              data-run-link={target().kind}
                              aria-label={`${runTime(run())} ${outcome().text}, ${target().kind === 'task' ? 'open task' : 'open in Dev'}`}
                              onClick={() => props.onOpenLink(target())}
                            >
                              {line()}
                              <ChevronRight aria-hidden="true" />
                            </Button>
                          )}
                        </Show>
                        <Show when={outcome().tone === 'active'}>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            class="ms-auto shrink-0"
                            disabled={busy()}
                            onClick={() => props.onCancelRun(run())}
                          >
                            Cancel run
                          </Button>
                        </Show>
                      </li>
                    )
                  }}
                </For>
              </ul>
            </Show>
          )}
        </Show>
      </section>
    </div>
  )
}
