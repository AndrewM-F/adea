/*
 * Settings › Providers › Usage limits: the subscriptions whose plan usage Home's Usage left shows,
 * and where a person signs in to Claude Code, Codex, Antigravity or Grok Build with the tool's own
 * browser flow. The desktop shell finds each provider's own sign-in on this machine. Those of Codex,
 * Claude Code (from its file) and Grok Build are used with no click; the macOS Keychain, Antigravity
 * and OpenCode wait for a row's Connect. A row then turns its provider on or off, and OpenCode takes
 * a pasted key when no sign-in is found. No credential reaches this pane.
 *
 * Discovery may know a tool is signed in when this host has nothing to read, such as a sign-in an
 * isolated profile may not read. Such a row says Connected, with no limits, never "Not signed in".
 */
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack } from 'solid-js'

import { mergeMachineUsage, type MergedMachineUsage } from './machine-usage'
import {
  connectedOnly,
  machineUsageSummary,
  reconcileUsageAccounts,
  reconcileUsageView,
  sameUsageProviderSet,
  usageConnectedElsewhere,
  usageLimitRowKey,
  usageRowProjection,
  type UsageLimitsView,
} from './usage-limits-model'
import {
  type MachineUsage,
  type UsageLimitAccount,
  type UsageLimitProvider,
  type UsageLimitsService,
  type WorkspaceConnectionsService,
} from './platform'
import { focusWithAttentionOnMount } from './focus-attention'
import { ProviderMark } from './provider-mark'
import { createTickingClock } from './ticking-clock'

export {
  machineUsageSummary,
  usageConnectedElsewhere,
  usageLimitDetail,
  usageLimitOtherModels,
  usageLimitReached,
  usageLimitSummary,
} from './usage-limits-model'

const MARKS: Record<UsageLimitProvider, string> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'antigravity',
  grok: 'grok',
  opencode: 'opencode',
  minimax: 'minimax',
  deepseek: 'deepseek',
  openrouter: 'openrouter',
  moonshot: 'moonshot',
  kilo: 'kilo',
}

const KEY_LABELS: Partial<Record<UsageLimitProvider, string>> = {
  opencode: 'OpenCode API key',
  minimax: 'MiniMax API key',
  deepseek: 'DeepSeek API key',
  openrouter: 'OpenRouter API key',
  moonshot: 'Moonshot API key',
  kilo: 'Kilo API key',
}

/** A row's mark, name, summary, detail and bar: the same for this machine's rows and others'. */
function UsageRowSummary(props: {
  account: UsageLimitAccount
  connectedElsewhere?: ReadonlySet<UsageLimitProvider>
  /** The clock its ages and resets are read against, in milliseconds. */
  now: number
}) {
  const model = createMemo(() =>
    usageRowProjection(props.account, props.connectedElsewhere, props.now)
  )
  return (
    <div class="flex min-w-0 flex-auto items-center gap-3">
      <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
        <ProviderMark
          providerId={MARKS[props.account.provider]}
          name={props.account.label}
          class="size-4"
        />
      </span>
      <div class="flex min-w-0 flex-auto flex-col gap-1">
        <span class="truncate text-sm font-medium" title={model().title}>
          {props.account.label}
          <Show when={props.account.profileLabel}>
            {(name) => <span class="text-muted-foreground"> · {name()}</span>}
          </Show>
        </span>
        <span
          class="text-sm text-pretty text-muted-foreground contain-inline-size"
          title={model().fetchedTitle}
        >
          {model().summary}
        </span>
        <Show when={model().otherModels}>
          {(others) => (
            <span
              class="text-sm text-pretty text-muted-foreground contain-inline-size"
              data-slot="usage-limit-other-models"
            >
              {others()}
            </span>
          )}
        </Show>
        <Show when={model().detail}>
          {(detail) => (
            <span
              class="text-xs text-muted-foreground contain-inline-size"
              data-slot="usage-limit-detail"
            >
              {detail()}
            </span>
          )}
        </Show>
        <Show when={model().barWindow}>
          {(window) => (
            <Progress
              class="max-w-56"
              aria-label={`${props.account.label} ${window().label} left`}
              hideValue
              value={100 - window().usedPercent}
            />
          )}
        </Show>
      </div>
    </div>
  )
}

/** Another machine's name and status, then its rows: read only, nothing here changes them. */
function MachineUsageRows(props: { machine: MergedMachineUsage; now: number }) {
  return (
    <>
      <div
        data-slot="usage-limit-machine"
        data-machine-id={props.machine.machineId}
        data-status={props.machine.status}
        class="flex min-w-0 flex-col gap-1 p-4"
      >
        <span class="truncate text-sm font-medium">On {props.machine.name}</span>
        <span class="text-sm text-pretty text-muted-foreground contain-inline-size">
          {machineUsageSummary(props.machine, props.now)}
        </span>
      </div>
      <For each={props.machine.accounts}>
        {(account) => (
          <div
            data-slot="usage-limit-row"
            data-provider={account.provider}
            data-machine-id={props.machine.machineId}
            class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
          >
            <UsageRowSummary account={account} now={props.now} />
          </div>
        )}
      </For>
    </>
  )
}

/** Usage limits with what discovery knows of each tool's sign-in; a browser has neither. */
export default function UsageLimitsSection(props: {
  connections?: WorkspaceConnectionsService
  usageLimits?: UsageLimitsService
}) {
  const [harnesses, setHarnesses] = createSignal<readonly ConnectableHarness[]>()
  const read = () =>
    void props.connections?.load().then(
      (snapshot) => setHarnesses(snapshot.connections.availableHarnesses),
      () => undefined
    )
  onSettled(() => {
    read()
    // One may be installed, or signed in to, in a terminal while this page is open.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  })
  const connectedElsewhere = createMemo((previous: ReadonlySet<UsageLimitProvider> | undefined) => {
    const next = usageConnectedElsewhere(harnesses())
    return previous && sameUsageProviderSet(previous, next) ? previous : next
  })
  return (
    <Show
      when={props.usageLimits}
      fallback={
        <SettingsSection title="Usage limits">
          <EmptyDescription role="status" class="m-4">
            Manage providers in ADEA Desktop.
          </EmptyDescription>
        </SettingsSection>
      }
    >
      {(service) => (
        <UsageLimitsPane service={service()} connectedElsewhere={connectedElsewhere()} />
      )}
    </Show>
  )
}

export function UsageLimitsPane(props: {
  service: UsageLimitsService
  /** Providers whose tool is signed in (see `usageConnectedElsewhere`). */
  connectedElsewhere?: ReadonlySet<UsageLimitProvider>
}) {
  const [accounts, setAccounts] = createSignal<readonly UsageLimitAccount[]>()
  // Rows that did not change keep their objects, so what they say of time ("Read 2 h ago", a limit
  // that has since reset) moves with this clock and not with a new answer.
  const now = createTickingClock()
  /** The rows whose change is being saved. */
  const [busy, setBusy] = createSignal<readonly string[]>([])
  const [error, setError] = createSignal<string>()
  // A sign-in or change that failed is a toast; the rows keep their place.
  createNoticeToast(error, { key: 'usage-limits-error' })
  // A list that could not be read: the section says so in place of the rows.
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [keyFor, setKeyFor] = createSignal<UsageLimitProvider>()
  const [key, setKey] = createSignal('')
  /** The form takes its focused control with it, so the keys go back to the button that opened it. */
  const closeKeyForm = (provider: UsageLimitProvider) => {
    // Another account's form, opened while this one saved, keeps its text.
    if (keyFor() !== provider) return
    setKey('')
    setKeyFor(undefined)
    document.querySelector<HTMLElement>(`[data-usage-key="${provider}"]`)?.focus()
  }

  // The person's other machines (adea#403), read once while the pane is open. A machine that
  // cannot be read is listed as such; the whole list failing leaves this machine's rows alone.
  const [machines, setMachines] = createSignal<readonly MachineUsage[]>([])

  /**
   * Keeps the row objects whose values did not change, so an unchanged refresh does not redraw
   * every row or replace the focused control.
   */
  const commitAccounts = (rows: readonly UsageLimitAccount[]) => {
    const current = accounts()
    if (current === rows) return
    const next = current ? reconcileUsageAccounts(current, rows) : rows
    if (next !== current) setAccounts(next)
  }

  /** Changes begun and finished here: a refresh that began before one never replaces its answer. */
  let changes = 0
  onSettled(() => {
    void props.service
      .read()
      .then((rows) => {
        commitAccounts(rows)
        // Rows due for a read answer from their last one; the refresh waits for the new figures.
        const before = changes
        void props.service
          .read({ refresh: true })
          .then((fresh) => changes === before && commitAccounts(fresh))
          .catch(() => undefined)
      })
      .catch(() => setLoadFailed(true))
    void props.service
      .machines?.()
      .then(setMachines)
      .catch(() => undefined)
    // A tool may be installed, or signed in to, in a terminal while this page is open.
    const reread = () => {
      const before = changes
      void props.service
        .read()
        .then((rows) => {
          if (changes !== before) return
          commitAccounts(rows)
          setLoadFailed(false)
        })
        .catch(() => undefined)
    }
    window.addEventListener('focus', reread)
    return () => window.removeEventListener('focus', reread)
  })

  // Each verified account once: this machine's row, else the first machine that shows it.
  const view = createMemo((previous: UsageLimitsView | undefined) =>
    reconcileUsageView(previous, mergeMachineUsage(accounts() ?? [], machines()))
  )

  // Every answer lists all the rows as the shell read them, so one that overlapped another change
  // may miss it: the rows are then read again once it is in.
  const apply = async (run: () => Promise<readonly UsageLimitAccount[]>) => {
    const started = ++changes
    try {
      const next = await run()
      if (changes === started) commitAccounts(next)
    } finally {
      const alone = changes === started
      const ended = ++changes
      if (!alone)
        void props.service
          .read()
          .then((next) => changes === ended && commitAccounts(next))
          .catch(() => undefined)
    }
  }

  const [renewing, setRenewing] = createSignal<UsageLimitProvider>()
  // Connect and Sign in go once they worked: the keys that pressed them go on to what took their
  // place in the row.
  let pressed: string | undefined
  createEffect(
    () => ({ accounts: accounts(), waiting: busy().length > 0 || renewing() !== undefined }),
    ({ waiting }) => {
      if (waiting || !pressed) return
      const active = document.activeElement
      if (!active || active === document.body) {
        document
          .querySelector<HTMLElement>(`[data-usage-row="${pressed}"] :is(button, input)`)
          ?.focus()
      }
      pressed = undefined
    }
  )
  const renew = async (account: UsageLimitAccount) => {
    const run = props.service.renew
    if (!run || renewing()) return
    pressed = usageLimitRowKey(account)
    setRenewing(account.provider)
    setError(undefined)
    try {
      await apply(() => run(account.provider))
    } catch {
      setError(`Signing in to ${account.label} did not finish. Try again.`)
    } finally {
      setRenewing(undefined)
    }
  }

  const change = async (
    provider: UsageLimitProvider,
    connected: boolean,
    pasted?: string | null,
    profileId?: string
  ) => {
    const row = profileId ? `${provider}:${profileId}` : provider
    if (busy().includes(row)) return false
    pressed = row
    setBusy((rows) => [...rows, row])
    setError(undefined)
    try {
      await apply(() =>
        profileId
          ? props.service.connect(provider, connected, undefined, profileId)
          : props.service.connect(provider, connected, pasted)
      )
      return true
    } catch {
      setError('That change could not be saved.')
      return false
    } finally {
      setBusy((rows) => rows.filter((entry) => entry !== row))
    }
  }

  return (
    <SettingsSection
      title="Usage limits"
      help="Plan usage left on Home, read from each tool's own sign-in on this computer and on your other machines. An account signed in on more than one machine counts once."
    >
      <Show
        when={accounts()}
        fallback={
          <Show
            when={!loadFailed()}
            fallback={
              <EmptyDescription class="m-4">Usage limits are unavailable.</EmptyDescription>
            }
          >
            <div class="p-4">
              <LoadingSkeleton label="Loading usage limits" count={4} />
            </div>
          </Show>
        }
      >
        {/* Keyed: every answer lists fresh rows, and a switch keeps its focus through one. */}
        <For each={view().accounts} keyed={usageLimitRowKey}>
          {(account) => {
            // The keyed row's key is its provider and profile id, so they stay fixed for its life.
            const current = untrack(account)
            const rowId = usageLimitRowKey(current)
            const rowProvider = current.provider
            const rowProfileId = current.profileId
            return (
              <>
                <div
                  data-slot="usage-limit-row"
                  data-usage-row={rowId}
                  data-provider={rowProvider}
                  data-profile-id={rowProfileId}
                  class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
                >
                  <UsageRowSummary
                    account={account()}
                    now={now()}
                    {...(props.connectedElsewhere
                      ? { connectedElsewhere: props.connectedElsewhere }
                      : {})}
                  />
                  <div class="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
                    <Show
                      when={
                        props.service.renew &&
                        !rowProfileId &&
                        !connectedOnly(account(), props.connectedElsewhere) &&
                        account().renew
                      }
                    >
                      {(kind) => {
                        const cancels = () =>
                          renewing() === rowProvider && props.service.cancelRenew !== undefined
                        const action = () =>
                          cancels()
                            ? 'Cancel sign-in'
                            : kind() === 'renew'
                              ? 'Renew sign-in'
                              : 'Sign in'
                        return (
                          <Button
                            size="sm"
                            variant="outline"
                            data-usage-renew={rowProvider}
                            aria-disabled={
                              renewing() !== undefined && !cancels() ? 'true' : undefined
                            }
                            aria-label={`${action()}: ${account().label}`}
                            title={
                              cancels()
                                ? undefined
                                : kind() === 'renew'
                                  ? `${account().label} renews its sign-in by itself`
                                  : `Opens the ${account().label} sign-in in your browser`
                            }
                            onClick={() => {
                              if (!cancels()) return void renew(account())
                              void props.service
                                .cancelRenew?.(rowProvider)
                                .catch(() => setError("The sign-in couldn't be cancelled."))
                            }}
                          >
                            <Show when={renewing() === rowProvider}>
                              <Spinner size="inline" label={false} />
                            </Show>
                            {action()}
                          </Button>
                        )
                      }}
                    </Show>
                    <Show
                      when={
                        account().acceptsKey &&
                        (!account().detected ||
                          account().hasKey ||
                          account().state === 'expired' ||
                          account().state === 'error')
                      }
                    >
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`${account().hasKey ? 'Change key' : 'Add key'}: ${account().label}`}
                        aria-expanded={keyFor() === rowProvider ? 'true' : 'false'}
                        data-usage-key={rowProvider}
                        onClick={() => {
                          setKey('')
                          setKeyFor(keyFor() === rowProvider ? undefined : rowProvider)
                        }}
                      >
                        {account().hasKey ? 'Change key' : 'Add key'}
                      </Button>
                    </Show>
                    <Show
                      when={account().detected}
                      fallback={
                        <Show
                          when={connectedOnly(account(), props.connectedElsewhere)}
                          fallback={
                            <Show when={!account().acceptsKey && !account().renew}>
                              <Show
                                when={account().installUrl}
                                fallback={
                                  <span class="text-sm text-muted-foreground">Not signed in</span>
                                }
                              >
                                {(url) => (
                                  <Button
                                    as="a"
                                    href={url()}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    size="sm"
                                    variant="outline"
                                    aria-label={`Install ${account().label}`}
                                    title={`Opens the ${account().label} download page in your browser`}
                                  >
                                    Install
                                  </Button>
                                )}
                              </Show>
                            </Show>
                          }
                        >
                          <Badge variant="success" data-usage-connected={rowProvider}>
                            Connected
                          </Badge>
                        </Show>
                      }
                    >
                      <Show
                        when={!account().needsConsent || account().connected}
                        fallback={
                          <Button
                            size="sm"
                            aria-disabled={busy().includes(rowId) ? 'true' : undefined}
                            aria-label={`Connect: ${account().label}${account().profileLabel ? ` (${account().profileLabel})` : ''}`}
                            onClick={() => void change(rowProvider, true, undefined, rowProfileId)}
                          >
                            Connect
                          </Button>
                        }
                      >
                        <Switch
                          aria-label={`Show ${account().label}${account().profileLabel ? ` (${account().profileLabel})` : ''} on Home`}
                          checked={account().connected}
                          readOnly={busy().includes(rowId)}
                          onChange={(checked: boolean) =>
                            void change(rowProvider, checked, undefined, rowProfileId)
                          }
                        />
                      </Show>
                    </Show>
                  </div>
                </div>
                <Show when={keyFor() === rowProvider}>
                  <form
                    aria-label={`${account().label} key`}
                    autocomplete="off"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void change(rowProvider, true, key()).then((done) => {
                        if (done) closeKeyForm(rowProvider)
                      })
                    }}
                  >
                    <SettingsRow orientation="vertical" label={KEY_LABELS[rowProvider] ?? 'Key'}>
                      <div class="flex flex-wrap items-center gap-2">
                        <Input
                          ref={focusWithAttentionOnMount}
                          class="min-w-48 flex-1"
                          type="password"
                          aria-label={KEY_LABELS[rowProvider] ?? 'Key'}
                          autocomplete="new-password"
                          spellcheck={false}
                          maxlength={8192}
                          value={key()}
                          onInput={(event) => setKey(event.currentTarget.value)}
                        />
                        <Button
                          type="submit"
                          disabled={!key().trim() || busy().includes(rowProvider)}
                        >
                          Save
                        </Button>
                        <Show when={account().hasKey}>
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() =>
                              void change(rowProvider, account().connected, null).then(
                                (done) => done && closeKeyForm(rowProvider)
                              )
                            }
                          >
                            Remove
                          </Button>
                        </Show>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => closeKeyForm(rowProvider)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </SettingsRow>
                  </form>
                </Show>
              </>
            )
          }}
        </For>
        <For each={view().machines}>
          {(machine) => <MachineUsageRows machine={machine} now={now()} />}
        </For>
      </Show>
    </SettingsSection>
  )
}
