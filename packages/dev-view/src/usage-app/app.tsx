/*
 * The Usage app: tokens and estimated cost from every coding agent on this machine, read from
 * their local transcripts by the bundled ccusage. Nothing is read until the user turns Usage on
 * here (the consent card names the folders), every figure is labelled an estimate, and the footer
 * credits ccusage. Scans are slow on a busy machine (tens of seconds), so the view shows a real
 * scanning state and the host caches results.
 */
import type { UsageAppState, UsageReport } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Stat } from '@adea-ai/ui/components/composites/stat'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Callout, CalloutTitle } from '@adea-ai/ui/components/ui/callout'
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
  SlidersHorizontal,
} from 'lucide-solid'
import {
  For,
  Match,
  Show,
  Switch as Branch,
  createMemo,
  createResource,
  createSignal,
} from 'solid-js'

import type { DevRuntimeService } from '../platform'
import { CcusageMark } from './ccusage-mark'
import { StackedBars } from './stacked-bars'
import { createUsageClient, UsageClientError, type UsageClient } from './client'
import {
  USAGE_PERIODS,
  USAGE_RANGES,
  PERIOD_GRANULARITY,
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
  share,
  todayTotals,
  type UsagePeriod,
  type UsageRangeDays,
} from './model'
import './usage-app.css'

const CCUSAGE_URL = 'https://github.com/ccusage/ccusage'
const PREFERENCES_KEY = 'adea.usage.preferences.v1'

type Preferences = { showCost: boolean; onlinePrices: boolean; rangeDays: UsageRangeDays }
const DEFAULT_PREFERENCES: Preferences = { showCost: true, onlinePrices: false, rangeDays: 14 }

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
  return (
    <Show
      when={ready()}
      fallback={
        <div class="dev-usage dev-usage--center">
          <EmptyState
            busy
            title="Connecting to Adea"
            detail="Usage appears once this Mac's runtime is ready."
          />
        </div>
      }
    >
      <UsageAppReady {...props} client={createUsageClient(props.runtime, scope)} />
    </Show>
  )
}

function UsageAppReady(props: UsageAppProps & { client: UsageClient }) {
  const storage =
    props.storage ??
    (typeof localStorage === 'undefined' ? undefined : (localStorage as UsageStorage))
  const now = () => props.now?.() ?? new Date()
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
  const [period, setPeriod] = createSignal<UsagePeriod>('day')
  const [measure, setMeasure] = createSignal<'cost' | 'tokens'>('cost')
  const [refreshToken, setRefreshToken] = createSignal(0)
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const [enabling, setEnabling] = createSignal(false)
  const [statusError, setStatusError] = createSignal<string>()

  const [status, { mutate: setStatus, refetch: refetchStatus }] = createResource(async () => {
    setStatusError(undefined)
    try {
      return await props.client.status()
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : 'Usage is unavailable.')
      return undefined
    }
  })

  const query = createMemo(() => {
    if (!status()?.enabled) return undefined
    const range = rangeFor(preferences().rangeDays, now())
    return {
      granularity: PERIOD_GRANULARITY[period()],
      ...range,
      onlinePrices: preferences().onlinePrices,
      token: refreshToken(),
    }
  })
  // Only the request a Refresh click starts asks the host to rescan; the rest use its cache.
  const fetcher = () => {
    let seen = 0
    return async ({ token, ...request }: NonNullable<ReturnType<typeof query>>) => {
      const refresh = token !== seen
      seen = token
      return props.client.report({ ...request, refresh })
    }
  }
  const [report] = createResource(query, fetcher())
  // The tiles and table always read the daily report, so switching period keeps them steady.
  const [daily] = createResource(() => {
    const current = query()
    return current ? { ...current, granularity: 'daily' as const } : undefined
  }, fetcher())
  // A resource read throws once it has failed, so the view reads these instead: the value only
  // when it loaded and still answers the current query (a new period or range shows the scanning
  // state rather than the previous report under the new labels).
  const shown = (resource: typeof report, granularity?: 'daily') => {
    if (resource.state !== 'ready' && resource.state !== 'refreshing') return undefined
    const current = query()
    const value = resource()
    if (!current || !value) return undefined
    return reportMatches(value, { ...current, granularity: granularity ?? current.granularity })
      ? value
      : undefined
  }
  const shownReport = createMemo(() => shown(report))
  const shownDaily = createMemo(() => shown(daily, 'daily'))
  const reportError = () => report.error ?? daily.error

  const [enableError, setEnableError] = createSignal<string>()
  async function turnOn() {
    setEnabling(true)
    setEnableError(undefined)
    try {
      setStatus(await props.client.setEnabled(true))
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
    } finally {
      props.onTurnedOff?.()
    }
  }

  const open = (url: string) =>
    props.openExternal ? props.openExternal(url) : window.open(url, '_blank', 'noopener,noreferrer')

  return (
    <main class="dev-usage" aria-labelledby="usage-title">
      <Branch>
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
              <h1 id="usage-title" class="dev-usage__title">
                Usage
              </h1>
              <p class="dev-usage__subtitle">
                Tokens and estimated cost from every agent on this Mac. Estimates from local
                transcripts, not your bill.
              </p>
            </div>
            <div class="dev-usage__controls">
              <ToggleGroup
                aria-label="Group by"
                value={period()}
                onChange={(value: string | null) => value && setPeriod(value as UsagePeriod)}
              >
                <For each={USAGE_PERIODS}>
                  {(entry) => (
                    <ToggleGroupItem value={entry.id} aria-label={entry.label}>
                      {entry.label}
                    </ToggleGroupItem>
                  )}
                </For>
              </ToggleGroup>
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
                aria-label="Refresh usage"
                disabled={report.loading}
                onClick={() => setRefreshToken((token) => token + 1)}
              >
                <RefreshCw aria-hidden="true" />
                <Show when={!report.loading} fallback="Reading transcripts…">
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

          <Branch>
            <Match when={reportError()}>
              <ReportError
                error={reportError()}
                onRetry={() => setRefreshToken((token) => token + 1)}
              />
            </Match>
            <Match when={!shownReport() || !shownDaily()}>
              <Callout variant="info" size="sm" role="status">
                <CalloutTitle>Reading transcripts from your agents</CalloutTitle>
                The first scan can take up to a minute on a busy machine. Later refreshes are
                quicker.
              </Callout>
            </Match>
            <Match when={shownDaily()?.agents.length === 0}>
              <div class="dev-usage--center">
                <EmptyState
                  icon={<ChartColumn aria-hidden="true" />}
                  title="No agent transcripts on this Mac yet"
                  detail="Usage shows numbers once Claude Code, Codex, Pi or another supported agent has run here. Start a session, then refresh."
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
                today={localDay(now())}
                rangeLabel={
                  USAGE_RANGES.find((range) => range.days === preferences().rangeDays)?.label ?? ''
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
                Open-source usage reports by ryoppippi and contributors, MIT licence. Adea installs
                it in its own folder, runs it on this Mac, and your transcripts never leave it.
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
    return "A downloaded ccusage package didn't match the checksum Adea pins, so nothing was installed."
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

function ConsentCard(props: {
  state: UsageAppState
  busy: boolean
  error?: string
  onTurnOn(): void
  onCancel(): void
  openCredit(): void
}) {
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
      <p>
        Usage reads the transcripts your coding agents keep on this Mac to estimate tokens and cost.
        It reads these folders and never changes them:
      </p>
      <ul class="dev-usage__folders">
        <For each={props.state.sources}>{(source) => <li>{source}</li>}</For>
      </ul>
      <p class="dev-usage__muted dev-usage__small">
        Turning it on downloads ccusage {props.state.engine.version} (about 5 MB) from npm once,
        checked against the version Adea pins. Your transcripts are never sent anywhere, and prices
        come from ccusage's own list unless you turn on online prices in Usage settings.
      </p>
      <Show when={props.error}>
        <Callout variant="destructive" size="sm" role="alert">
          <CalloutTitle>Usage couldn't be turned on</CalloutTitle>
          {props.error}
        </Callout>
      </Show>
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
        <Button onClick={props.onTurnOn} disabled={props.busy}>
          <Show when={!props.busy} fallback="Downloading…">
            {props.error ? 'Try again' : 'Turn on'}
          </Show>
        </Button>
      </div>
    </section>
  )
}

function ReportError(props: { error: unknown; onRetry(): void }) {
  const code = () => (props.error instanceof UsageClientError ? props.error.code : 'unavailable')
  const message = () =>
    String((props.error as Error)?.message).includes('digest')
      ? "ccusage didn't match the copy Adea verified, so Adea didn't run it. Turn Usage off and on again to reinstall it."
      : code() === 'timeout'
        ? 'Reading transcripts took too long. Try a shorter date range.'
        : ((props.error as Error)?.message ?? 'Usage could not run.')
  return (
    <div class="dev-usage--center">
      <EmptyState
        announceAs="alert"
        title="Usage couldn't run"
        detail={message()}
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
  rangeLabel: string
}) {
  const totals = () => props.daily.totals
  const today = createMemo(() => todayTotals(props.daily, props.today))
  const series = createMemo(() => chartSeries(props.report, props.measure))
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
                ? `${props.daily.unpricedModels.length} unpriced models not counted`
                : 'All models priced'
            }
            deltaTone="neutral"
          />
        </Show>
        <Stat
          label="Agents"
          value={String(props.daily.agents.length)}
          delta={props.daily.agents.map(agentName).join(', ')}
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

      <Show when={props.daily.unpricedModels.length > 0 && props.showCost}>
        <Callout variant="info" size="sm">
          <CalloutTitle>
            {props.daily.unpricedModels.length} models have no bundled price
          </CalloutTitle>
          They count in tokens but not in cost. Turn on online prices in Usage settings to look them
          up.
        </Callout>
      </Show>

      <Branch>
        <Match when={props.period === 'session'}>
          <SessionTable report={props.report} showCost={props.showCost} />
        </Match>
        <Match when={props.period === 'blocks'}>
          <BlocksList report={props.report} showCost={props.showCost} />
        </Match>
        <Match when={true}>
          <div class="dev-usage__grid">
            <section class="dev-usage__card dev-usage__chart" aria-labelledby="usage-chart-title">
              <div class="dev-usage__card-head">
                <h2 id="usage-chart-title" class="dev-usage__card-title">
                  {props.measure === 'cost' ? 'Estimated cost' : 'Tokens (millions)'} by agent
                </h2>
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
              </div>
              <StackedBars
                labels={series().labels}
                series={series().series}
                format={(value) =>
                  props.measure === 'cost'
                    ? formatCost(String(Math.round(value * 1_000_000)))
                    : `${Math.round(value)}M`
                }
                summary={
                  props.measure === 'cost'
                    ? 'Estimated cost per period, stacked by agent'
                    : 'Tokens per period in millions, stacked by agent'
                }
              />
            </section>
            <SourcesCard daily={props.daily} />
          </div>
          <AgentTable daily={props.daily} showCost={props.showCost} rangeLabel={props.rangeLabel} />
        </Match>
      </Branch>
    </>
  )
}

function SourcesCard(props: { daily: UsageReport }) {
  return (
    <section class="dev-usage__card" aria-labelledby="usage-sources-title">
      <h2 id="usage-sources-title" class="dev-usage__card-title">
        Sources
      </h2>
      <ul class="dev-usage__sources">
        <For each={props.daily.agents}>
          {(agent) => (
            <li>
              <span>{agentName(agent)}</span>
              <StatusChip tone="success" label="Read" />
            </li>
          )}
        </For>
      </ul>
      <p class="dev-usage__muted dev-usage__small">
        Agents with no transcripts on this Mac aren't listed.
      </p>
    </section>
  )
}

function AgentTable(props: { daily: UsageReport; showCost: boolean; rangeLabel: string }) {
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
                        aria-expanded={open() === row.agent}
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
                        <AgentDot color={agentColor(row.agent, order())} />
                        {agentName(row.agent)}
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
                        <Show
                          when={row.costMicros !== '0'}
                          fallback={<span class="dev-usage__muted">No price</span>}
                        >
                          {formatCost(row.costMicros)}
                        </Show>
                      </TableNumericCell>
                      <TableCell>
                        <Bar
                          class="dev-usage__share"
                          percent={row.share}
                          color={agentColor(row.agent, order())}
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
                            <span class="font-mono text-xs text-muted-foreground">
                              {model.model}
                            </span>
                          </TableCell>
                          <TableNumericCell>{formatTokens(model.inputTokens)}</TableNumericCell>
                          <TableNumericCell>{formatTokens(model.outputTokens)}</TableNumericCell>
                          <TableNumericCell>{formatTokens(model.cacheReadTokens)}</TableNumericCell>
                          <TableNumericCell>{formatTokens(model.totalTokens)}</TableNumericCell>
                          <Show when={props.showCost}>
                            <TableNumericCell>{formatCost(model.costMicros)}</TableNumericCell>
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
                      {agentName(row.agents[0]?.agent ?? 'unknown')}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span class="text-muted-foreground">
                      {row.agents[0]?.models.map((model) => model.model).join(', ')}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span class="text-muted-foreground">
                      {row.lastActivity ? new Date(row.lastActivity).toLocaleString() : '—'}
                    </span>
                  </TableCell>
                  <TableNumericCell>{formatTokens(row.totalTokens)}</TableNumericCell>
                  <Show when={props.showCost}>
                    <TableNumericCell>{formatCost(row.costMicros)}</TableNumericCell>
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

function BlocksList(props: { report: UsageReport; showCost: boolean }) {
  const blocks = createMemo(() =>
    (props.report.blocks ?? []).filter((block) => !block.gap).toReversed()
  )
  const active = () => blocks().find((block) => block.active)
  return (
    <>
      <Show when={active()}>
        {(block) => {
          const elapsed = () =>
            Math.min(
              100,
              Math.round(
                ((Date.now() - Date.parse(block().startTime)) /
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
                {props.showCost
                  ? formatCost(block().costMicros)
                  : formatTokens(block().totalTokens)}
                <Show when={block().projection && props.showCost}>
                  <span class="dev-usage__muted dev-usage__small">
                    {' '}
                    so far, projected {formatCost(block().projection!.costMicros)}
                  </span>
                </Show>
              </p>
              <div
                role="meter"
                aria-label="Time used in this window"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={elapsed()}
              >
                <Bar class="dev-usage__meter" percent={elapsed()} color="var(--chart-1)" />
              </div>
              <Show when={block().projection}>
                <p class="dev-usage__muted dev-usage__small">
                  {block().projection!.remainingMinutes} min left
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
                      <TableCell>{new Date(block.startTime).toLocaleString()}</TableCell>
                      <TableCell>
                        <span class="text-muted-foreground">{block.models.join(', ')}</span>
                      </TableCell>
                      <TableNumericCell>{formatTokens(block.totalTokens)}</TableNumericCell>
                      <Show when={props.showCost}>
                        <TableNumericCell>{formatCost(block.costMicros)}</TableNumericCell>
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
          <DialogDescription>Saved on this Mac.</DialogDescription>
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
            description="Fetches the public price list. Your usage is never sent."
          />
          <div class="dev-usage__setting-row">
            <span>Time zone</span>
            <span class="dev-usage__muted">{props.timezone} (this Mac)</span>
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
