/*
 * The Usage app: tokens and estimated cost from every coding agent on this machine, read from
 * their local transcripts by the bundled ccusage. Nothing is read until the user turns Usage on
 * here (the consent card names the folders), every figure is labelled an estimate, and the footer
 * credits ccusage. Scans are slow on a busy machine (tens of seconds), so the view shows a real
 * scanning state and the host caches results.
 */
import { browserStorage } from '@adea-ai/state/persisted-storage'
import type { UsageAppState, UsageReport } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Stat } from '@adea-ai/ui/components/composites/stat'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Meter } from '@adea-ai/ui/components/ui/meter'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { toast } from '@adea-ai/ui/components/ui/toast'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableNumericCell,
  TableRow,
} from '@adea-ai/ui/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import {
  ChartColumn,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Table as TableIcon,
} from '@lucide/solid'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import {
  For,
  Match,
  Show,
  Switch as Branch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from 'solid-js'

import type { DevRuntimeService } from '../platform'
import { createRuntimeAnswered, runtimeStoppedText } from '../runtime-answered'
import { createShownResource } from '../shown-resource'
import { CcusageMark } from './ccusage-mark'
import { StackedBars, type StackedSeries } from './stacked-bars'
import { createUsageClient, UsageClientError, type UsageClient } from './client'
import {
  USAGE_PERIODS,
  USAGE_RANGES,
  PERIOD_GRANULARITY,
  periodForRange,
  periodsForRange,
  agentColor,
  agentName,
  agentOrder,
  agentTotals,
  cacheReadShare,
  chartSeries,
  formatCost,
  formatTokens,
  localDay,
  rangeFor,
  reportMatches,
  reportStale,
  share,
  todayTotals,
  type UsagePeriod,
  type UsageRangeDays,
} from './model'
import './usage-app.css'

const CCUSAGE_URL = 'https://github.com/ccusage/ccusage'
const RESCAN_NOTICE = 'usage-rescan'
const PREFERENCES_KEY = 'adea.usage.preferences.v1'

type Preferences = {
  showCost: boolean
  onlinePrices: boolean
  rangeDays: UsageRangeDays
  /** Agents switched off in Sources: left out of the chart. */
  hiddenAgents: readonly string[]
  /** The unpriced-models note was closed: it stays closed (the Cost tile still counts them). */
  unpricedNoteDismissed: boolean
}
const DEFAULT_PREFERENCES: Preferences = {
  showCost: true,
  onlinePrices: false,
  rangeDays: 14,
  hiddenAgents: [],
  unpricedNoteDismissed: false,
}

type UsageStorage = Pick<Storage, 'getItem' | 'setItem'>

function readPreferences(storage: UsageStorage | undefined): Preferences {
  try {
    const raw = storage?.getItem(PREFERENCES_KEY)
    if (!raw) return DEFAULT_PREFERENCES
    const parsed = JSON.parse(raw) as Partial<Preferences>
    return {
      showCost: parsed.showCost !== false,
      onlinePrices: parsed.onlinePrices === true,
      rangeDays: USAGE_RANGES.some((range) => range.days === parsed.rangeDays)
        ? (parsed.rangeDays as UsageRangeDays)
        : DEFAULT_PREFERENCES.rangeDays,
      hiddenAgents: Array.isArray(parsed.hiddenAgents)
        ? parsed.hiddenAgents.filter((agent): agent is string => typeof agent === 'string')
        : [],
      unpricedNoteDismissed: parsed.unpricedNoteDismissed === true,
    }
  } catch {
    return DEFAULT_PREFERENCES
  }
}

export type UsageAppProps = Readonly<{
  runtime: DevRuntimeService
  /** Defaults to the browser's local storage when available. */
  storage?: UsageStorage
  /** Remove Usage from the rail (after the user turns it off here). */
  onTurnedOff?: () => void
  /** Open an external link (the ccusage credit). Defaults to a new window. */
  openExternal?: (url: string) => void
  /** The clock, for tests. */
  now?: () => Date
}>

export function UsageApp(props: UsageAppProps) {
  const scope = () => props.runtime.preferenceScope?.()
  const ready = () => props.runtime.state().status === 'ready' && scope() !== undefined
  const answered = createRuntimeAnswered(untrack(() => props.runtime))
  return (
    <Show
      when={ready()}
      fallback={
        // The whole view is not ready yet: the window's loading bar and nothing else.
        <main
          class="dev-usage relative"
          aria-busy={answered() ? undefined : 'true'}
          aria-label="Usage"
        >
          <Show when={answered()} fallback={<LoadingBar label="Loading usage" />}>
            <EmptyState
              icon={<ChartColumn aria-hidden="true" />}
              title="Usage isn’t available"
              detail={runtimeStoppedText(props.runtime) ?? 'Open ADEA Desktop to see it.'}
            />
          </Show>
        </main>
      }
    >
      <UsageAppReady {...props} client={createUsageClient(props.runtime, scope)} />
    </Show>
  )
}

function UsageAppReady(props: UsageAppProps & { client: UsageClient }) {
  const storage = props.storage ?? browserStorage()
  // A view left open moves on with the clock: "Updated" ages, and midnight starts a new day.
  const [tick, setTick] = createSignal(0)
  const now = () => {
    tick()
    return props.now?.() ?? new Date()
  }
  const ticker = setInterval(() => setTick((count) => count + 1), 30_000)
  onCleanup(() => clearInterval(ticker))
  const today = createMemo(() => localDay(now()))
  const [preferences, setPreferencesSignal] = createSignal(readPreferences(storage))
  const setPreferences = (next: Partial<Preferences>) => {
    const merged = { ...preferences(), ...next }
    setPreferencesSignal(merged)
    try {
      storage?.setItem(PREFERENCES_KEY, JSON.stringify(merged))
    } catch {
      // Preferences are a convenience; a blocked store keeps the defaults.
    }
  }
  const [chosenPeriod, setPeriod] = createSignal<UsagePeriod>('day')
  // Only the groupings the range holds more than one of are offered (7 days: no Week or Month).
  // A choice the new range does not offer falls back to Day, and comes back with a longer range.
  const periods = createMemo(() => periodsForRange(preferences().rangeDays))
  const period = createMemo(() => periodForRange(chosenPeriod(), preferences().rangeDays))
  const [measure, setMeasure] = createSignal<'cost' | 'tokens'>('cost')
  const [refreshToken, setRefreshToken] = createSignal(0)
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const [enabling, setEnabling] = createSignal(false)
  const [statusError, setStatusError] = createSignal<string>()

  // The page draws its own skeleton until the status lands, so the read never waits on the
  // boundary around the view.
  const [status, { mutate: setStatus, refetch: refetchStatus }] = createShownResource(
    async () => {
      setStatusError(undefined)
      try {
        return await props.client.status()
      } catch (error) {
        setStatusError(error instanceof Error ? error.message : 'Usage is unavailable.')
        return undefined
      }
    },
    { suspend: false }
  )

  const query = createMemo(() => {
    if (!status()?.enabled) return undefined
    today()
    const range = rangeFor(preferences().rangeDays, untrack(now))
    return {
      granularity: PERIOD_GRANULARITY[period()],
      ...range,
      onlinePrices: preferences().onlinePrices,
      token: refreshToken(),
    }
  })
  // Every report the view has read, by request and refresh round, so switching period or range
  // back and forth answers at once and identical requests (the daily tiles and the Day chart) share
  // one call. A Refresh (or a stale scan) starts a new round: only requests sent while that round's
  // rescan runs ask the host to rescan, and they all join the one scan it runs.
  type ReportRequest = NonNullable<ReturnType<typeof query>>
  const reports = new Map<string, Promise<UsageReport>>()
  let rescannedRound = 0
  const requestKey = ({ token, ...request }: ReportRequest) => JSON.stringify([token, request])
  /** The last round whose failed rescan was told; a report on screen stays, so a toast says it. */
  let toldRound = 0
  const rescanFailed = (round: number, error: unknown) => {
    // Later requests take the host's saved scan again; Refresh asks for another rescan.
    rescannedRound = Math.max(rescannedRound, round)
    if (toldRound >= round || !shownReport() || !shownDaily()) return
    toldRound = round
    notifyError("Usage couldn't be updated", {
      key: RESCAN_NOTICE,
      ...(error instanceof Error ? { description: error.message } : {}),
    })
  }
  const loadReport = (request: ReportRequest): Promise<UsageReport> => {
    const key = requestKey(request)
    const known = reports.get(key)
    if (known) return known
    const { token, ...body } = request
    // A new round is never asked for an older round's reports again.
    for (const old of reports.keys()) if (!old.startsWith(`[${token},`)) reports.delete(old)
    const refresh = token > rescannedRound
    const load = props.client.report({ ...body, refresh })
    reports.set(key, load)
    load.then(
      () => {
        if (!refresh) return
        rescannedRound = Math.max(rescannedRound, token)
        dismissNotice(RESCAN_NOTICE)
      },
      (error: unknown) => {
        if (reports.get(key) === load) reports.delete(key)
        if (refresh) rescanFailed(token, error)
      }
    )
    return load
  }
  // Any report stays shown while the next loads, so a Refresh or a new period never suspends the
  // view; `shown` below drops one that no longer answers the current query.
  const [report] = createShownResource(query, loadReport, { identity: 'any' })
  // The tiles and table always read the daily report, so switching period keeps them steady: its
  // source only changes when the daily request itself does, never with the period.
  const dailyQuery = createMemo(
    () => {
      const current = query()
      return current ? { ...current, granularity: 'daily' as const } : undefined
    },
    { equals: (a, b) => (a && b ? requestKey(a) === requestKey(b) : a === b) }
  )
  const [daily] = createShownResource(dailyQuery, loadReport, { identity: 'any' })
  // The value only when it still answers the current query (a new period or range shows the
  // scanning state rather than the previous report under the new labels). A scan that failed keeps
  // the report from before it, which says how old it is.
  const shown = (resource: typeof report, granularity?: 'daily') => {
    const current = query()
    const value = resource.latest
    if (!current || !value) return undefined
    return reportMatches(value, { ...current, granularity: granularity ?? current.granularity })
      ? value
      : undefined
  }
  const shownReport = createMemo(() => shown(report))
  const shownDaily = createMemo(() => shown(daily, 'daily'))
  // Once the daily report is in, the other periods are read behind it (the host answers them from
  // the same scan), so a Week or Month click shows its chart at once.
  createEffect(
    () => {
      const current = dailyQuery()
      return current && shownDaily() ? current : undefined
    },
    (current) => {
      if (!current) return
      for (const offered of periods())
        if (offered === 'week' || offered === 'month')
          void loadReport({ ...current, granularity: PERIOD_GRANULARITY[offered] }).catch(
            () => undefined
          )
    }
  )
  const rangeLabel = () =>
    USAGE_RANGES.find((range) => range.days === preferences().rangeDays)?.label ?? ''
  // An error takes the page only when there is no report to keep.
  const reportError = () =>
    shownReport() && shownDaily() ? undefined : (report.error ?? daily.error)
  // The host answers from its saved scan at once, even an old one; an old one is shown while one
  // fresh scan runs behind it (once per saved scan, so a failing scan is not retried in a loop).
  // The daily report and the 5-hour blocks come from two scans, so the shown one is checked too.
  const refreshedFor = new Set<string>()
  createEffect(
    () => {
      const reads = [shownDaily(), shownReport()]
      if (!reads[0] || report.loading || daily.loading) return undefined
      return reads.find(
        (read) => read && reportStale(read, untrack(now)) && !refreshedFor.has(read.generatedAt)
      )
    },
    (current) => {
      if (!current) return
      refreshedFor.add(current.generatedAt)
      setRefreshToken((token) => token + 1)
    }
  )

  const [enableError, setEnableError] = createSignal<string>()
  let turnedOn = false
  async function turnOn() {
    setEnabling(true)
    setEnableError(undefined)
    try {
      const next = await props.client.setEnabled(true)
      turnedOn = next.enabled
      setStatus(next)
    } catch (error) {
      setEnableError(installErrorText(error))
    } finally {
      setEnabling(false)
    }
  }

  async function turnOff() {
    setSettingsOpen(false)
    try {
      setStatus(await props.client.setEnabled(false))
    } catch (error) {
      notifyError("Usage couldn't be turned off", {
        key: 'usage-turn-off',
        ...(error instanceof Error ? { description: error.message } : {}),
      })
      return
    }
    dismissNotice('usage-turn-off')
    props.onTurnedOff?.()
  }

  const open = (url: string) =>
    props.openExternal ? props.openExternal(url) : window.open(url, '_blank', 'noopener,noreferrer')

  return (
    <main
      class={cn('dev-usage relative', { 'dev-usage--three': !preferences().showCost })}
      aria-labelledby="usage-title"
      aria-busy={
        !status() || (status()?.enabled && (!shownReport() || !shownDaily())) ? 'true' : 'false'
      }
    >
      <Branch>
        <Match when={!status() && !statusError()}>
          <LoadingBar label="Loading usage" />
        </Match>
        <Match when={statusError() && !status()}>
          <div class="dev-usage--center">
            <EmptyState
              announceAs="alert"
              title="Usage is unavailable"
              detail={statusError() ?? ''}
              action={() => void refetchStatus()}
              actionLabel="Try again"
            />
          </div>
        </Match>
        <Match when={status() && !status()!.enabled}>
          <ConsentCard
            state={status()!}
            busy={enabling()}
            error={enableError()}
            onTurnOn={() => void turnOn()}
            onCancel={() => props.onTurnedOff?.()}
            openCredit={() => open(CCUSAGE_URL)}
          />
        </Match>
        <Match when={status()?.enabled}>
          <header class="dev-usage__header">
            <div>
              <h1
                id="usage-title"
                class="dev-usage__title"
                // Turning Usage on takes its card, and the button pressed, off the page.
                tabindex={-1}
                ref={(element) => {
                  if (turnedOn) queueMicrotask(() => element.focus())
                  turnedOn = false
                }}
              >
                Usage
              </h1>
              <p class="dev-usage__subtitle">
                Estimated tokens and cost for agents on this computer.
              </p>
            </div>
            <div class="dev-usage__controls">
              <Show when={periods().length > 1}>
                <ToggleGroup
                  class="max-w-full flex-wrap"
                  aria-label="Group by"
                  value={period()}
                  onChange={(value: string | null) => value && setPeriod(value as UsagePeriod)}
                >
                  <For each={USAGE_PERIODS.filter((entry) => periods().includes(entry.id))}>
                    {(entry) => (
                      <ToggleGroupItem value={entry.id} aria-label={entry.label}>
                        {entry.label}
                      </ToggleGroupItem>
                    )}
                  </For>
                </ToggleGroup>
              </Show>
              <NativeSelect
                aria-label="Date range"
                value={String(preferences().rangeDays)}
                onChange={(event) =>
                  setPreferences({ rangeDays: Number(event.currentTarget.value) as UsageRangeDays })
                }
                options={USAGE_RANGES.map((range) => ({
                  value: String(range.days),
                  label: range.label,
                }))}
              />
              <Button
                variant="ghost"
                size="sm"
                // Not `disabled`: that drops the focus of the button just pressed.
                aria-disabled={report.loading ? 'true' : undefined}
                onClick={() => {
                  if (!report.loading) setRefreshToken((token) => token + 1)
                }}
              >
                <RefreshCw aria-hidden="true" />
                {/* The name keeps the visible status text, so a spoken "Updated…" still finds it. */}
                <span class="sr-only">Refresh usage. </span>
                <Show
                  when={!report.loading}
                  fallback={<Spinner size="inline" label="Reading transcripts" />}
                >
                  <Show when={shownReport()} fallback="Refresh">
                    {(current) => <>Updated {relative(current().generatedAt, now())}</>}
                  </Show>
                </Show>
              </Button>
              <ActionButton
                variant="ghost"
                size="sm"
                aria-label="Usage settings"
                tooltip="Cost, prices, time zone, and turning Usage off"
                onClick={() => setSettingsOpen(true)}
              >
                <SlidersHorizontal aria-hidden="true" />
              </ActionButton>
            </div>
          </header>

          <span class="sr-only" role="status">
            {!reportError() && !report.loading && shownReport() && shownDaily()
              ? 'Usage is up to date'
              : ''}
          </span>
          <Branch>
            <Match when={reportError() && !(shownReport() && shownDaily())}>
              <ReportError
                error={reportError()}
                onRetry={() => setRefreshToken((token) => token + 1)}
              />
            </Match>
            <Match when={!shownReport() || !shownDaily()}>
              <UsageLoading />
            </Match>
            <Match when={shownDaily()?.agents.length === 0}>
              <div class="dev-usage--center">
                <EmptyState
                  icon={<ChartColumn aria-hidden="true" />}
                  title={`No usage in the ${rangeLabel().toLowerCase()}`}
                  detail="Run an agent session, then refresh."
                  action={() => setRefreshToken((token) => token + 1)}
                  actionLabel="Refresh"
                />
              </div>
            </Match>
            <Match when={shownReport() && shownDaily()}>
              <UsageBody
                report={shownReport()!}
                daily={shownDaily()!}
                period={period()}
                measure={props_measure(preferences().showCost, measure())}
                setMeasure={setMeasure}
                showCost={preferences().showCost}
                today={today()}
                now={now()}
                rangeLabel={rangeLabel()}
                onlinePrices={preferences().onlinePrices}
                onOnlinePrices={() => setPreferences({ onlinePrices: true })}
                unpricedNoteDismissed={preferences().unpricedNoteDismissed}
                onDismissUnpricedNote={() => setPreferences({ unpricedNoteDismissed: true })}
                hiddenAgents={preferences().hiddenAgents}
                onToggleAgent={(agent, visible) =>
                  setPreferences({
                    hiddenAgents: visible
                      ? preferences().hiddenAgents.filter((hidden) => hidden !== agent)
                      : [...new Set([...preferences().hiddenAgents, agent])],
                  })
                }
              />
            </Match>
          </Branch>

          <footer class="dev-usage__credit" data-slot="tool-status-row">
            <CcusageMark size={28} />
            <div class="dev-usage__credit-text">
              <div class="dev-usage__credit-line">
                <span class="dev-usage__strong">
                  Powered by{' '}
                  <a
                    href={CCUSAGE_URL}
                    onClick={(event) => {
                      event.preventDefault()
                      open(CCUSAGE_URL)
                    }}
                  >
                    ccusage
                  </a>
                </span>
                <span class="dev-usage__version">{status()!.engine.version}</span>
                <StatusChip
                  tone={status()!.engine.state === 'digest_mismatch' ? 'danger' : 'success'}
                  label={
                    status()!.engine.state === 'digest_mismatch'
                      ? 'Not verified'
                      : 'Pinned, verified'
                  }
                />
                <StatusChip
                  tone="neutral"
                  label={
                    preferences().onlinePrices
                      ? 'Prices looked up online'
                      : 'Prices from bundled list'
                  }
                />
              </div>
              <p class="dev-usage__muted dev-usage__small">
                Open-source (MIT) by ryoppippi. Runs locally.
              </p>
            </div>
            <Button variant="outline" size="xs" onClick={() => open(CCUSAGE_URL)}>
              GitHub
              <ExternalLink aria-hidden="true" />
            </Button>
          </footer>

          <SettingsDialog
            open={settingsOpen()}
            onOpenChange={setSettingsOpen}
            preferences={preferences()}
            setPreferences={setPreferences}
            timezone={Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'}
            onTurnOff={() => void turnOff()}
          />
        </Match>
      </Branch>
    </main>
  )
}

const unpricedTitle = (count: number, list: 'bundled' | 'public') =>
  `${count} ${count === 1 ? 'model has' : 'models have'} no ${list} price`

/** The first few agents by name and how many more there are: Sources lists every one. */
function agentNames(agents: readonly string[]): string {
  const names = agents.slice(0, 4).map(agentName).join(', ')
  return agents.length > 4 ? `${names} +${agents.length - 4}` : names
}

/** With cost hidden the chart shows tokens. */
function props_measure(showCost: boolean, measure: 'cost' | 'tokens'): 'cost' | 'tokens' {
  return showCost ? measure : 'tokens'
}

function relative(at: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  return `${Math.round(minutes / 60)} h ago`
}

function installErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('ccusage_digest_mismatch'))
    return 'ccusage failed its checksum. Nothing installed.'
  return 'ccusage could not be downloaded. Check your connection and try again.'
}

/** A coloured key square for an agent: SVG geometry, so no inline style is needed. */
function AgentDot(props: { color: string }) {
  return (
    <svg class="dev-usage__dot" viewBox="0 0 8 8" aria-hidden="true">
      <rect width="8" height="8" rx="2" fill={props.color} />
    </svg>
  )
}

/** A horizontal track with a filled share, drawn in viewBox units (0–100). */
function Bar(props: { percent: number; color: string; class: string }) {
  const width = () => Math.max(0, Math.min(100, props.percent))
  return (
    <svg class={props.class} viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
      <rect class="dev-usage__track" width="100" height="8" rx="3" />
      <rect width={width()} height="8" rx="3" fill={props.color} />
    </svg>
  )
}

/** An estimated cost; tokens that no price list covers cost an unknown amount, not $0.00. */
function Cost(props: { micros: string }) {
  return (
    <Show when={props.micros !== '0'} fallback={<span class="dev-usage__muted">No price</span>}>
      {formatCost(props.micros)}
    </Show>
  )
}

const CONSENT_NOTICE = 'usage-turn-on'

function ConsentCard(props: {
  state: UsageAppState
  busy: boolean
  error?: string
  onTurnOn(): void
  onCancel(): void
  openCredit(): void
}) {
  createEffect(
    () => props.error,
    (error) => {
      if (error)
        notifyError("Usage couldn't be turned on", { key: CONSENT_NOTICE, description: error })
      else dismissNotice(CONSENT_NOTICE)
    }
  )
  return (
    <section class="dev-usage__consent" aria-labelledby="usage-consent-title">
      <div class="dev-usage__consent-head">
        <span class="dev-usage__consent-icon" aria-hidden="true">
          <ChartColumn />
        </span>
        <div>
          <h1 id="usage-consent-title" class="dev-usage__card-title">
            Turn on Usage?
          </h1>
          <p class="dev-usage__muted dev-usage__small">Adds Usage to the sidebar.</p>
        </div>
      </div>
      <p>Reads these transcript folders (read-only):</p>
      <ul class="dev-usage__folders">
        <For each={props.state.sources}>{(source) => <li>{source}</li>}</For>
      </ul>
      <p class="dev-usage__private">
        <ShieldCheck aria-hidden="true" />
        Usage stays on this device. ADEA never collects or sends it.
      </p>
      <p class="dev-usage__muted dev-usage__small">
        Turning it on downloads ccusage {props.state.engine.version} (about 5 MB) from npm once,
        checked against the version ADEA pins. Prices come from ccusage's own list unless you turn
        on online prices in Usage settings.
      </p>
      <div class="dev-usage__consent-actions">
        <CcusageMark size={20} decorative />
        <span class="dev-usage__muted dev-usage__small">
          Powered by{' '}
          <a
            href={CCUSAGE_URL}
            onClick={(event) => {
              event.preventDefault()
              props.openCredit()
            }}
          >
            ccusage
          </a>{' '}
          (MIT)
        </span>
        <span class="dev-usage__spacer" />
        <Button variant="outline" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          onClick={() => {
            if (!props.busy) props.onTurnOn()
          }}
          aria-disabled={props.busy ? 'true' : undefined}
        >
          <Show when={props.busy}>
            <Spinner size="inline" label={false} />
          </Show>
          {props.error ? 'Try again' : 'Turn on'}
        </Button>
      </div>
    </section>
  )
}

const reportErrorText = (error: unknown) =>
  String((error as Error)?.message).includes('digest')
    ? 'ccusage failed verification. Toggle Usage to reinstall.'
    : error instanceof UsageClientError && error.code === 'timeout'
      ? 'Timed out. Try again.'
      : ((error as Error)?.message ?? 'Usage could not run.')

function ReportError(props: { error: unknown; onRetry(): void }) {
  return (
    <div class="dev-usage--center">
      <EmptyState
        announceAs="alert"
        title="Usage couldn't run"
        detail={reportErrorText(props.error)}
        action={props.onRetry}
        actionLabel="Try again"
      />
    </div>
  )
}

function UsageBody(props: {
  report: UsageReport
  daily: UsageReport
  period: UsagePeriod
  measure: 'cost' | 'tokens'
  setMeasure(measure: 'cost' | 'tokens'): void
  showCost: boolean
  today: string
  now: Date
  rangeLabel: string
  onlinePrices: boolean
  onOnlinePrices(): void
  unpricedNoteDismissed: boolean
  onDismissUnpricedNote(): void
  hiddenAgents: readonly string[]
  onToggleAgent(agent: string, shown: boolean): void
}) {
  const totals = () => props.daily.totals
  const today = createMemo(() => todayTotals(props.daily, props.today))
  const hidden = createMemo(() => new Set(props.hiddenAgents))
  const series = createMemo(() => chartSeries(props.report, props.measure, hidden()))
  // The bars' values as a table: what a keyboard or a screen reader reads the chart by.
  const [asTable, setAsTable] = createSignal(false)
  const formatValue = (value: number) => {
    const scaled = String(Math.round(value * 1_000_000))
    return props.measure === 'cost' ? formatCost(scaled) : formatTokens(scaled)
  }
  const colorOrder = createMemo(() => agentOrder(props.report, props.measure))
  // Models without a price are a toast, so the report never moves under it. Its buttons are
  // conveniences: online prices are also in Usage settings, and the Cost tile keeps the count.
  const unpricedNote = createMemo(() => {
    const models = props.daily.unpricedModels
    if (models.length === 0 || !props.showCost || props.unpricedNoteDismissed) return undefined
    return `${props.onlinePrices ? 'public' : 'bundled'}|${models.join(', ')}`
  })
  let unpricedToast: number | undefined
  const takeUnpricedToast = () => {
    if (unpricedToast !== undefined) toast.dismiss(unpricedToast)
    unpricedToast = undefined
  }
  createEffect(unpricedNote, (note) => {
    takeUnpricedToast()
    if (!note) return
    const models = untrack(() => props.daily.unpricedModels)
    const online = untrack(() => props.onlinePrices)
    unpricedToast = toast.show({
      title: unpricedTitle(models.length, online ? 'public' : 'bundled'),
      description: online
        ? `${models.slice(0, 6).join(', ')}${models.length > 6 ? '…' : ''}`
        : models.length === 1
          ? "Its tokens count; its cost doesn't."
          : "Their tokens count; their cost doesn't.",
      tone: 'info',
      persistent: true,
      action: () => (
        <>
          <Show when={!online}>
            <Button variant="outline" size="sm" onClick={() => props.onOnlinePrices()}>
              Look up prices
            </Button>
          </Show>
          <Button variant="ghost" size="sm" onClick={() => props.onDismissUnpricedNote()}>
            Don’t show again
          </Button>
        </>
      ),
    })
  })
  onCleanup(takeUnpricedToast)
  return (
    <>
      <div class="dev-usage__kpis">
        <Stat
          label="Tokens"
          value={formatTokens(totals().totalTokens)}
          delta={`${cacheReadShare(totals())}% cache reads`}
          deltaTone="neutral"
        />
        <Show when={props.showCost}>
          <Stat
            label="Estimated cost"
            value={formatCost(totals().costMicros)}
            delta={
              props.daily.unpricedModels.length > 0
                ? `${props.daily.unpricedModels.length} unpriced ${props.daily.unpricedModels.length === 1 ? 'model' : 'models'} not counted`
                : 'All models priced'
            }
            deltaTone="neutral"
          />
        </Show>
        <Stat
          label="Agents"
          value={String(props.daily.agents.length)}
          delta={agentNames(props.daily.agents)}
          deltaTone="neutral"
        />
        <Stat
          label="Today"
          value={
            today()
              ? props.showCost
                ? formatCost(today()!.costMicros)
                : formatTokens(today()!.totalTokens)
              : '—'
          }
          delta={
            today() ? `${formatTokens(today()!.totalTokens)} tokens so far` : 'No use yet today'
          }
          deltaTone="neutral"
        />
      </div>

      <Branch>
        <Match when={props.period === 'session'}>
          <SessionTable report={props.report} showCost={props.showCost} />
        </Match>
        <Match when={props.period === 'blocks'}>
          <BlocksList report={props.report} showCost={props.showCost} now={props.now} />
        </Match>
        <Match when={true}>
          <div class="dev-usage__grid">
            <section class="dev-usage__card dev-usage__chart" aria-labelledby="usage-chart-title">
              <div class="dev-usage__card-head">
                <h2 id="usage-chart-title" class="dev-usage__card-title">
                  {props.measure === 'cost' ? 'Estimated cost' : 'Tokens'} by agent
                </h2>
                <div class="dev-usage__controls">
                  <Show when={props.showCost}>
                    <ToggleGroup
                      aria-label="Measure"
                      value={props.measure}
                      onChange={(value: string | null) =>
                        value && props.setMeasure(value as 'cost' | 'tokens')
                      }
                    >
                      <ToggleGroupItem value="cost">Cost</ToggleGroupItem>
                      <ToggleGroupItem value="tokens">Tokens</ToggleGroupItem>
                    </ToggleGroup>
                  </Show>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Show values"
                    aria-pressed={asTable() ? 'true' : 'false'}
                    tooltip={asTable() ? 'Show the chart' : 'Show the values as a table'}
                    onClick={() => setAsTable(!asTable())}
                  >
                    <TableIcon aria-hidden="true" />
                  </ActionButton>
                </div>
              </div>
              <Show
                when={!asTable()}
                fallback={
                  <ChartValues
                    labels={series().labels}
                    series={series().series}
                    format={formatValue}
                  />
                }
              >
                <StackedBars
                  labels={series().labels}
                  series={series().series}
                  format={formatValue}
                  summary={
                    props.measure === 'cost'
                      ? 'Estimated cost per period, stacked by agent'
                      : 'Tokens per period, stacked by agent'
                  }
                />
              </Show>
            </section>
            <SourcesCard
              daily={props.daily}
              order={colorOrder()}
              hidden={hidden()}
              onToggle={props.onToggleAgent}
            />
          </div>
          <AgentTable
            daily={props.daily}
            colors={colorOrder()}
            showCost={props.showCost}
            rangeLabel={props.rangeLabel}
          />
        </Match>
      </Branch>
    </>
  )
}

/** The chart's numbers, one row per period, newest first. */
function ChartValues(props: {
  labels: readonly string[]
  series: readonly StackedSeries[]
  format: (value: number) => string
}) {
  const rows = createMemo(() =>
    props.labels
      .map((label, index) => {
        const values = props.series.map((entry) => entry.data[index] ?? 0)
        return { label, values, total: values.reduce((sum, value) => sum + value, 0) }
      })
      .toReversed()
  )
  return (
    <div class="dev-usage__table-scroll">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Period</TableHead>
            <For each={props.series}>
              {(entry) => <TableHead class="text-end">{entry.label}</TableHead>}
            </For>
            <TableHead class="text-end">Total</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <For each={rows()}>
            {(row) => (
              <TableRow>
                <TableCell>
                  <span class="dev-usage__period">{row.label}</span>
                </TableCell>
                <For each={row.values}>
                  {(value) => <TableNumericCell>{props.format(value)}</TableNumericCell>}
                </For>
                <TableNumericCell>{props.format(row.total)}</TableNumericCell>
              </TableRow>
            )}
          </For>
        </TableBody>
      </Table>
    </div>
  )
}

function SourcesCard(props: {
  daily: UsageReport
  order: readonly string[]
  hidden: ReadonlySet<string>
  onToggle(agent: string, shown: boolean): void
}) {
  return (
    <section class="dev-usage__card dev-usage__side" aria-labelledby="usage-sources-title">
      <h2 id="usage-sources-title" class="dev-usage__card-title">
        Sources
      </h2>
      <ul class="dev-usage__sources">
        <For each={props.daily.agents}>
          {(agent) => (
            <li>
              <span
                class={cn('dev-usage__source-name', {
                  'dev-usage__source-name--off': props.hidden.has(agent),
                })}
              >
                <AgentDot color={agentColor(agent, [...props.order])} />
                <span class="min-w-0 truncate" title={agentName(agent)}>
                  {agentName(agent)}
                </span>
              </span>
              <Switch
                aria-label={`Show ${agentName(agent)} on the chart`}
                checked={!props.hidden.has(agent)}
                onChange={(checked: boolean) => props.onToggle(agent, checked)}
              />
            </li>
          )}
        </For>
      </ul>
      <p class="dev-usage__muted dev-usage__small">
        Agents with no use in this range aren't listed.
      </p>
    </section>
  )
}

function AgentTable(props: {
  daily: UsageReport
  /** The chart's agent order, so a row's dot has its bar's colour. */
  colors: readonly string[]
  showCost: boolean
  rangeLabel: string
}) {
  const [open, setOpen] = createSignal<string>()
  // Totals and order are worked out once per report, not again for every row.
  const order = createMemo(() => agentOrder(props.daily, props.showCost ? 'cost' : 'tokens'))
  const rows = createMemo(() =>
    agentTotals(props.daily)
      .toSorted((a, b) => order().indexOf(a.agent) - order().indexOf(b.agent))
      .map((row) => ({ ...row, share: share(row.costMicros, props.daily.totals.costMicros) }))
  )
  return (
    <section class="dev-usage__card" aria-labelledby="usage-agents-title">
      <div class="dev-usage__card-head">
        <h2 id="usage-agents-title" class="dev-usage__card-title">
          By agent
        </h2>
        <span class="dev-usage__muted dev-usage__small">{props.rangeLabel}</span>
      </div>
      <div class="dev-usage__table-scroll">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <span class="sr-only">Models</span>
              </TableHead>
              <TableHead>Agent</TableHead>
              <TableHead class="text-end">Input</TableHead>
              <TableHead class="text-end">Output</TableHead>
              <TableHead class="text-end">Cache read</TableHead>
              <TableHead class="text-end">Total</TableHead>
              <Show when={props.showCost}>
                <TableHead class="text-end">Est. cost</TableHead>
                <TableHead>Share of cost</TableHead>
              </Show>
            </TableRow>
          </TableHeader>
          <TableBody>
            <For each={rows()}>
              {(row) => (
                <>
                  <TableRow>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="2xs"
                        aria-expanded={open() === row.agent ? 'true' : 'false'}
                        aria-label={`${open() === row.agent ? 'Hide' : 'Show'} ${agentName(row.agent)} models`}
                        onClick={() => setOpen(open() === row.agent ? undefined : row.agent)}
                      >
                        <Show
                          when={open() === row.agent}
                          fallback={<ChevronRight aria-hidden="true" />}
                        >
                          <ChevronDown aria-hidden="true" />
                        </Show>
                      </Button>
                    </TableCell>
                    <TableCell>
                      <span class="dev-usage__agent">
                        <AgentDot color={agentColor(row.agent, props.colors)} />
                        <span class="max-w-80 truncate" title={agentName(row.agent)}>
                          {agentName(row.agent)}
                        </span>
                      </span>
                    </TableCell>
                    <TableNumericCell>{formatTokens(row.inputTokens)}</TableNumericCell>
                    <TableNumericCell>{formatTokens(row.outputTokens)}</TableNumericCell>
                    <TableNumericCell>{formatTokens(row.cacheReadTokens)}</TableNumericCell>
                    <TableNumericCell>
                      <strong>{formatTokens(row.totalTokens)}</strong>
                    </TableNumericCell>
                    <Show when={props.showCost}>
                      <TableNumericCell>
                        <Cost micros={row.costMicros} />
                      </TableNumericCell>
                      <TableCell>
                        <Bar
                          class="dev-usage__share"
                          percent={row.share}
                          color={agentColor(row.agent, props.colors)}
                        />
                        <span class="dev-usage__muted dev-usage__small">{row.share}%</span>
                      </TableCell>
                    </Show>
                  </TableRow>
                  <Show when={open() === row.agent}>
                    <For each={row.models}>
                      {(model) => (
                        <TableRow>
                          <TableCell />
                          <TableCell>
                            <span
                              class="block max-w-80 truncate font-mono text-xs text-muted-foreground"
                              title={model.model}
                            >
                              {model.model}
                            </span>
                          </TableCell>
                          <TableNumericCell>{formatTokens(model.inputTokens)}</TableNumericCell>
                          <TableNumericCell>{formatTokens(model.outputTokens)}</TableNumericCell>
                          <TableNumericCell>{formatTokens(model.cacheReadTokens)}</TableNumericCell>
                          <TableNumericCell>{formatTokens(model.totalTokens)}</TableNumericCell>
                          <Show when={props.showCost}>
                            <TableNumericCell>
                              <Cost micros={model.costMicros} />
                            </TableNumericCell>
                            <TableCell />
                          </Show>
                        </TableRow>
                      )}
                    </For>
                  </Show>
                </>
              )}
            </For>
          </TableBody>
        </Table>
      </div>
    </section>
  )
}

function SessionTable(props: { report: UsageReport; showCost: boolean }) {
  const order = createMemo(() => agentOrder(props.report, 'tokens'))
  const rows = createMemo(() => props.report.rows.toReversed())
  return (
    <section class="dev-usage__card" aria-labelledby="usage-sessions-title">
      <div class="dev-usage__card-head">
        <h2 id="usage-sessions-title" class="dev-usage__card-title">
          Sessions
        </h2>
        <Show when={props.report.omittedRows > 0}>
          <span class="dev-usage__muted dev-usage__small">
            Newest {props.report.rows.length} of{' '}
            {props.report.rows.length + props.report.omittedRows}
          </span>
        </Show>
      </div>
      <div class="dev-usage__table-scroll">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead>Models</TableHead>
              <TableHead>Last active</TableHead>
              <TableHead class="text-end">Tokens</TableHead>
              <Show when={props.showCost}>
                <TableHead class="text-end">Est. cost</TableHead>
              </Show>
            </TableRow>
          </TableHeader>
          <TableBody>
            <For each={rows()}>
              {(row) => (
                <TableRow>
                  <TableCell>
                    <span class="dev-usage__agent">
                      <AgentDot color={agentColor(row.agents[0]?.agent ?? '', order())} />
                      <span class="max-w-80 truncate">
                        {agentName(row.agents[0]?.agent ?? 'unknown')}
                      </span>
                    </span>
                  </TableCell>
                  {/* The column that gives way, so that the cost stays in view. */}
                  <TableCell class="w-full max-w-0 min-w-32">
                    <span
                      class="block truncate text-muted-foreground"
                      title={row.agents[0]?.models.map((model) => model.model).join(', ')}
                    >
                      {row.agents[0]?.models.map((model) => model.model).join(', ')}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span class="whitespace-nowrap text-muted-foreground">
                      {row.lastActivity ? new Date(row.lastActivity).toLocaleString() : '—'}
                    </span>
                  </TableCell>
                  <TableNumericCell>{formatTokens(row.totalTokens)}</TableNumericCell>
                  <Show when={props.showCost}>
                    <TableNumericCell>
                      <Cost micros={row.costMicros} />
                    </TableNumericCell>
                  </Show>
                </TableRow>
              )}
            </For>
          </TableBody>
        </Table>
      </div>
    </section>
  )
}

function BlocksList(props: { report: UsageReport; showCost: boolean; now: Date }) {
  const blocks = createMemo(() =>
    (props.report.blocks ?? []).filter((block) => !block.gap).toReversed()
  )
  // A saved scan can be hours old: a window that has ended since is not the active one.
  const active = () =>
    blocks().find((block) => block.active && Date.parse(block.endTime) > props.now.getTime())
  return (
    <>
      <Show when={active()}>
        {(block) => {
          const elapsed = () =>
            Math.min(
              100,
              Math.round(
                ((props.now.getTime() - Date.parse(block().startTime)) /
                  (Date.parse(block().endTime) - Date.parse(block().startTime))) *
                  100
              )
            )
          return (
            <section class="dev-usage__card" aria-labelledby="usage-block-title">
              <div class="dev-usage__card-head">
                <h2 id="usage-block-title" class="dev-usage__card-title">
                  Claude 5-hour window
                </h2>
                <StatusChip tone="info" label="Active" />
              </div>
              <p class="dev-usage__big">
                <Show when={props.showCost} fallback={formatTokens(block().totalTokens)}>
                  <Cost micros={block().costMicros} />
                </Show>
                <Show when={block().projection && props.showCost}>
                  <span class="dev-usage__muted dev-usage__small">
                    {' '}
                    so far, projected {formatCost(block().projection!.costMicros)}
                  </span>
                </Show>
              </p>
              <Meter value={elapsed()} aria-label="Time used in this window" hideValue />
              <Show when={block().projection}>
                <p class="dev-usage__muted dev-usage__small">
                  {Math.ceil((Date.parse(block().endTime) - props.now.getTime()) / 60_000)} min left
                  <Show when={block().burnRateCostMicrosPerHour && props.showCost}>
                    {' '}
                    · {formatCost(block().burnRateCostMicrosPerHour!)} an hour
                  </Show>
                </p>
              </Show>
            </section>
          )
        }}
      </Show>
      <section class="dev-usage__card" aria-labelledby="usage-blocks-title">
        <h2 id="usage-blocks-title" class="dev-usage__card-title">
          Claude Code 5-hour blocks
        </h2>
        <Show
          when={blocks().length > 0}
          fallback={<p class="dev-usage__muted">No Claude Code blocks in this range.</p>}
        >
          <div class="dev-usage__table-scroll">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Started</TableHead>
                  <TableHead>Models</TableHead>
                  <TableHead class="text-end">Tokens</TableHead>
                  <Show when={props.showCost}>
                    <TableHead class="text-end">Est. cost</TableHead>
                  </Show>
                </TableRow>
              </TableHeader>
              <TableBody>
                <For each={blocks()}>
                  {(block) => (
                    <TableRow>
                      <TableCell>
                        <span class="whitespace-nowrap">
                          {new Date(block.startTime).toLocaleString()}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span
                          class="block max-w-80 truncate text-muted-foreground"
                          title={block.models.join(', ')}
                        >
                          {block.models.join(', ')}
                        </span>
                      </TableCell>
                      <TableNumericCell>{formatTokens(block.totalTokens)}</TableNumericCell>
                      <Show when={props.showCost}>
                        <TableNumericCell>
                          <Cost micros={block.costMicros} />
                        </TableNumericCell>
                      </Show>
                    </TableRow>
                  )}
                </For>
              </TableBody>
            </Table>
          </div>
        </Show>
      </section>
    </>
  )
}

function SettingsDialog(props: {
  open: boolean
  onOpenChange(open: boolean): void
  preferences: Preferences
  setPreferences(next: Partial<Preferences>): void
  timezone: string
  onTurnOff(): void
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Usage settings</DialogTitle>
          <DialogDescription>Saved on this computer.</DialogDescription>
        </DialogHeader>
        <div class="dev-usage__settings">
          <Switch
            checked={props.preferences.showCost}
            onChange={(checked: boolean) => props.setPreferences({ showCost: checked })}
            label="Show estimated cost"
            description="Hide it to see tokens only."
          />
          <Switch
            checked={props.preferences.onlinePrices}
            onChange={(checked: boolean) => props.setPreferences({ onlinePrices: checked })}
            label="Look up model prices online"
            description="Fetches public prices. Usage stays local."
          />
          <div class="dev-usage__setting-row">
            <span>Time zone</span>
            <span class="dev-usage__muted">{props.timezone} (this computer)</span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="destructive" onClick={props.onTurnOff}>
            Turn off Usage
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The report's shape under the header while a scan runs (tiles, the chart with Sources, and the
 * table) with the notice that a scan is slow. It mirrors the page's own layout, so it keeps its
 * bespoke skeleton rather than the generic LoadingSkeleton. Before the header can show at all the
 * page takes the window's LoadingBar instead.
 */
function UsageLoading() {
  return (
    <div
      class="dev-usage__skeleton"
      // A runtime phase, not a style: it lines this sweep up with the one it replaces.
      ref={(element) => element.style.setProperty('--usage-shimmer-phase', shimmerPhase())}
    >
      <p class="dev-usage__muted dev-usage__small">
        Reading transcripts from your agents. This can take up to a minute.
      </p>
      <UsageSkeleton />
    </div>
  )
}

/**
 * Every skeleton here shimmers in step with the page clock, so one that replaces another (the
 * runtime connecting, then the report loading) carries on the same sweep instead of restarting it.
 */
/** The sweep's period; usage-app.css sets the same animation-duration. */
const SHIMMER_MS = 2000
function shimmerPhase(): string {
  const at = typeof performance === 'undefined' ? 0 : performance.now()
  return `${-Math.round(at % SHIMMER_MS)}ms`
}

function UsageSkeleton() {
  return (
    <>
      <div class="dev-usage__kpis" aria-hidden="true">
        <For each={[0, 1, 2, 3]}>
          {() => (
            <div class="dev-usage__skeleton-tile">
              <Skeleton class="h-3 w-20" />
              <Skeleton class="h-7 w-24" />
              <Skeleton class="h-3 w-32" />
            </div>
          )}
        </For>
      </div>
      <div class="dev-usage__grid" aria-hidden="true">
        <div class="dev-usage__card dev-usage__chart">
          <Skeleton class="h-4 w-40" />
          <Skeleton class="h-60 w-full" />
        </div>
        <div class="dev-usage__card dev-usage__side">
          <Skeleton class="h-4 w-16" />
          <div class="dev-usage__skeleton-rows">
            <For each={[0, 1, 2, 3, 4]}>{() => <Skeleton class="h-5 w-full" />}</For>
          </div>
        </div>
      </div>
      <div class="dev-usage__card" aria-hidden="true">
        <Skeleton class="h-4 w-24" />
        <div class="dev-usage__skeleton-rows">
          <For each={[0, 1, 2, 3]}>{() => <Skeleton class="h-6 w-full" />}</For>
        </div>
      </div>
    </>
  )
}
