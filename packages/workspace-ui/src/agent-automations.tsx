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
import { ArrowLeft, ArrowUp, ChevronDown, ChevronRight, Pencil, Play } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal } from 'solid-js'

import {
  automationsScopeKey,
  automationSwitch,
  groupAutomations,
  isProposal,
  lastRunText,
  latestRuns,
  missedText,
  nextOccurrences,
  runLink,
  runOutcome,
  scheduleText,
  zonedTime,
  type AutomationsAgent,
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
import { visibleInterval } from './visible-interval'

/** How often the list and last outcomes are read again while the panel shows. */
const LIST_POLL_MS = 30_000
/** How often an open automation's runs are read again while one is still going. */
const LIVE_RUNS_MS = 5_000
/** Runs an open automation shows. */
const RECENT_RUNS = 10
const OPEN_STORAGE_PREFIX = 'adea:agent-automations-open:v1:'

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
/** `8:00 AM` today, `Dec 12` before. */
function shortWhen(iso: string, now = new Date()): string {
  const at = new Date(iso)
  return at.toDateString() === now.toDateString()
    ? at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

const RUN_TONES: Readonly<Record<RunTone, StatusTone>> = {
  success: 'success',
  quiet: 'neutral',
  failed: 'danger',
  active: 'info',
  stopped: 'unknown',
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
  const [showProblems, setShowProblems] = createSignal(false)
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  const [described, setDescribed] = createSignal('')
  const [inputs, setInputs] = createSignal<Record<string, string | boolean>>()
  const [builtInOpen, setBuiltInOpen] = createSignal(true)
  const [yoursOpen, setYoursOpen] = createSignal(true)
  createNoticeToast(error, { key: 'agent-automation-error' })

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
      setAutomations(list)
      setAllRuns(every)
      const open = openId()
      if (open && !list.some((entry) => entry.automationId === open)) show(undefined)
    } catch (failure) {
      if (!current(asked, askedScope)) return
      setAutomations((shown) => shown ?? [])
      setError(automationErrorMessage(failure))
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
        setRuns(answer.slice(0, RECENT_RUNS))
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
      setAllRuns([])
      setRuns(undefined)
      setEditing(undefined)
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

  const live = createMemo(() => (runs() ?? []).some((run) => runOutcome(run).tone === 'active'))
  createEffect(live, (on) => {
    if (!on) return
    return visibleInterval(() => {
      const open = openId()
      if (open) void readRuns(open)
    }, LIVE_RUNS_MS)
  })

  function show(automationId: string | undefined) {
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
  const openAutomation = createMemo(() =>
    automations()?.find((entry) => entry.automationId === openId())
  )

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
  /** The row's switch: a proposal opens its preview first; nothing is enabled unseen. */
  const flip = (automation: Automation, on: boolean) => {
    if (on && isProposal(automation) && openId() !== automation.automationId)
      return show(automation.automationId)
    void setEnabled(automation, on)
  }

  const startRun = async (automation: Automation, values: AutomationInputValues) => {
    const workspaceId = props.workspaceId
    if (!workspaceId) return
    const run = await act(`run:${automation.automationId}`, () =>
      props.service.run(workspaceId, automation.automationId, automation.version, values)
    )
    if (!run) return
    setInputs(undefined)
    await readRuns(automation.automationId)
  }
  const runNow = (automation: Automation) => {
    if (automation.spec.inputs.length === 0) return void startRun(automation, {})
    const values: Record<string, string | boolean> = {}
    for (const input of automation.spec.inputs)
      values[input.name] = input.type === 'boolean' ? false : ''
    setInputs(values)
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
          fallback={<LoadingSkeleton label="Loading automations" count={3} />}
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
        <h3 class="m-0 min-w-0 flex-1 truncate text-sm font-medium">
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
      onInput={(name, value) => setInputs((typed) => ({ ...typed, [name]: value }))}
      onSubmitInputs={() => submitInputs(automation())}
      onCancelInputs={() => setInputs(undefined)}
      onEnable={(on) => void setEnabled(automation(), on)}
      onEdit={() => edit(automation())}
      onNotNow={() => show(undefined)}
    />
  )
