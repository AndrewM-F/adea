/*
 * Cookie import surface (#646): sources → domains → preview → confirm over
 * `dev.browser.cookieSources`, `dev.browser.cookieSourceDomains`,
 * `dev.browser.cookieImportPlan` and `dev.browser.cookieImportCommit`. Each
 * browser profile is its own source; its domains are listed with counts only
 * (never a cookie name or value), and the person picks them or types one. The panel owns no authority: the pane
 * supplies the lane binding and runs the commands under the workspace scope,
 * and every value it renders comes from a value-free plan fact.
 */
import type { DevError, DevOperation, MutationPlan } from '@adea-ai/types/dev-runtime'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { createNoticeToast, notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'

import { createFocusKeeper, focusStart } from '../focus-return'
import { createShownResource } from '../shown-resource'
import {
  canCommit,
  COOKIE_IMPORT_MAX_DOMAINS,
  cookieCountLabel,
  cookieSourceLabel,
  cookieSourceState,
  filterCookieDomains,
  importOutcomeMessage,
  previewFromPlan,
  previewSummary,
  typedCookieDomain,
  type CookieImportPreview,
  type CookieSource,
  type CookieSourceDomain,
} from './cookie-import-model'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { isDevUtilityContextChanged } from '../utility-context'

export type CookieImportPanelProps = Readonly<{
  laneId: string
  generation: number
  run: (
    operation: DevOperation,
    body: Record<string, unknown>,
    resource?: { kind: string; id: string; generation: number }
  ) => Promise<unknown>
  onClose(): void
}>

type CookieImportResult = Readonly<{
  imported: number
  skipped: number
  rolledBack: boolean
}>

function errorMessage(error: unknown): string {
  const typed = (error as { error?: DevError })?.error
  if (typed) return typed.message
  return error instanceof Error ? error.message : 'the import failed'
}

export function CookieImportPanel(props: CookieImportPanelProps) {
  const lane = () => ({
    generation: props.generation,
    id: props.laneId,
    kind: 'browser_lane',
  })
  const [preview, setPreview] = createSignal<CookieImportPreview | undefined>(undefined)
  const [failure, setFailure] = createSignal<string | undefined>(undefined)
  const [busy, setBusy] = createSignal(false)

  const [sources, { refetch }] = createShownResource(
    async () => {
      // The read is caught here, not left to the resource: a rejected fetcher
      // makes every JSX read of the resource re-throw, which tears the panel
      // down before its typed error can render. A failed read is surface state.
      try {
        const page = (await props.run('dev.browser.cookieSources', {})) as {
          items: readonly CookieSource[]
        }
        return { items: page.items, failure: undefined }
      } catch (error) {
        return {
          items: [] as readonly CookieSource[],
          failure: errorMessage(error),
        }
      }
    },
    { suspend: false }
  )

  // The source whose domains are being chosen, and the choice.
  const [chosen, setChosen] = createSignal<CookieSource | undefined>(undefined)
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set())
  const [query, setQuery] = createSignal('')
  const [typed, setTyped] = createSignal('')
  const [typedInvalid, setTypedInvalid] = createSignal(false)
  // Typed domains the source does not list (no cookies yet, or past the listing).
  const [extra, setExtra] = createSignal<readonly string[]>([])

  const [domains] = createShownResource(
    () => chosen()?.id,
    async (sourceProfileId) => {
      try {
        const items: CookieSourceDomain[] = []
        let cursor: string | undefined
        // The host lists the busiest domains first, at most a few thousand: ten pages.
        for (let page = 0; page < 10; page += 1) {
          const reply = (await props.run('dev.browser.cookieSourceDomains', {
            sourceProfileId,
            limit: 500,
            ...(cursor === undefined ? {} : { cursor }),
          })) as { items: readonly CookieSourceDomain[]; nextCursor?: string }
          items.push(...reply.items)
          if (!reply.nextCursor) break
          cursor = reply.nextCursor
        }
        return { sourceProfileId, items, failure: undefined }
      } catch (error) {
        return {
          sourceProfileId,
          items: [] as readonly CookieSourceDomain[],
          failure: errorMessage(error),
        }
      }
    },
    { suspend: false }
  )
  const listed = () => (domains()?.sourceProfileId === chosen()?.id ? (domains()?.items ?? []) : [])
  const shown = () => filterCookieDomains(listed(), query())

  // Every step replaces the one before it, with the button that was pressed. The preview starts at
  // what it says, not on Import, so a second press of Enter does not import unread.
  let panel: HTMLElement | undefined
  const focusKeeper = createFocusKeeper(() => {
    if (preview()) focusStart(panel?.querySelector<HTMLElement>('[data-cookie-preview]'))
    else panel?.querySelector<HTMLElement>('[data-cookie-step] button:not(:disabled)')?.focus()
  })
  createEffect(
    () => [busy(), chosen(), preview()] as const,
    ([working]) => focusKeeper.settle(working),
    { defer: true }
  )

  createNoticeToast(failure, { key: 'cookie-import-error' })
  createNoticeToast(() => (typedInvalid() ? 'Enter a domain, such as example.com.' : undefined), {
    key: 'cookie-import-typed',
  })
  createNoticeToast(() => (chosen() ? undefined : sources()?.failure), {
    key: 'cookie-import-sources-error',
  })
  createNoticeToast(
    () =>
      chosen() && domains()?.sourceProfileId === chosen()?.id ? domains()?.failure : undefined,
    { key: 'cookie-import-domains-error' }
  )

  function choose(source: CookieSource): void {
    setChosen(source)
    setSelected(new Set<string>())
    setExtra([])
    setQuery('')
    setTyped('')
    setTypedInvalid(false)
    setFailure(undefined)
  }

  function toggle(domain: string, on: boolean): void {
    const next = new Set(selected())
    if (on && next.size < COOKIE_IMPORT_MAX_DOMAINS) next.add(domain)
    else next.delete(domain)
    setSelected(next)
  }

  function addTyped(): void {
    const domain = typedCookieDomain(typed())
    if (!domain) {
      setTypedInvalid(true)
      return
    }
    setTypedInvalid(false)
    setTyped('')
    if (!listed().some((entry) => entry.domain === domain) && !extra().includes(domain))
      setExtra([...extra(), domain])
    toggle(domain, true)
  }

  async function planFor(source: CookieSource, chosenDomains: readonly string[]): Promise<void> {
    setBusy(true)
    setFailure(undefined)
    try {
      const plan = (await props.run(
        'dev.browser.cookieImportPlan',
        {
          browserLaneId: props.laneId,
          domains: [...chosenDomains],
          expectedGeneration: props.generation,
          sourceProfileId: source.id,
        },
        lane()
      )) as MutationPlan
      setPreview(previewFromPlan(plan))
    } catch (error) {
      if (isDevUtilityContextChanged(error)) return
      setPreview(undefined)
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function commit(): Promise<void> {
    const current = preview()
    if (!current) return
    setBusy(true)
    setFailure(undefined)
    try {
      const result = (await props.run(
        'dev.browser.cookieImportCommit',
        { planDigest: current.planDigest, planId: current.planId },
        lane()
      )) as CookieImportResult
      setPreview(undefined)
      const message = importOutcomeMessage(result)
      if (result.rolledBack) notifyError(message, { key: 'cookie-import-outcome' })
      else notifySuccess(message, { key: 'cookie-import-outcome' })
    } catch (error) {
      if (isDevUtilityContextChanged(error)) return
      // A refused commit (expired digest, moved generation) leaves the plan on
      // screen so the reader can preview it again rather than guess what moved.
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      class="dev-browser__cookies"
      ref={(element) => {
        panel = element
        focusKeeper.watch(element)
      }}
    >
      <div class="dev-browser__row">
        <Text variant="overline" class="mt-1.5 mx-2 block">
          Import cookies
        </Text>
        <div class="dev-browser__actions">
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
            Reload sources
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => props.onClose()}>
            Close
          </Button>
        </div>
      </div>

      <Show
        when={!preview()}
        fallback={
          <Preview
            preview={preview()!}
            busy={busy()}
            onCommit={commit}
            onDiscard={() => setPreview(undefined)}
          />
        }
      >
        <Show when={chosen()}>
          {(source) => (
            <div class="dev-browser__cookies-domains" data-cookie-step="">
              <div class="dev-browser__row">
                <span>{cookieSourceLabel(source())}</span>
                <div class="dev-browser__actions">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setChosen(undefined)}
                  >
                    Back
                  </Button>
                </div>
              </div>
              <Input
                type="search"
                aria-label="Search domains"
                placeholder="Search domains"
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
              <Show when={domains.loading}>
                <Spinner size="inline" label="Reading domains" />
              </Show>
              <div class="dev-browser__cookies-domain-list" aria-label="Domains">
                <For each={extra()}>
                  {(domain) => (
                    <div class="dev-browser__cookies-domain-option">
                      <Checkbox
                        checked={selected().has(domain)}
                        onChange={(on) => toggle(domain, on)}
                        label={domain}
                        description="Typed"
                      />
                    </div>
                  )}
                </For>
                <For each={shown()}>
                  {(entry) => (
                    <div class="dev-browser__cookies-domain-option">
                      <Checkbox
                        checked={selected().has(entry.domain)}
                        disabled={entry.importable === false}
                        onChange={(on) => toggle(entry.domain, on)}
                        label={entry.domain}
                        description={
                          entry.importable === false
                            ? `${cookieCountLabel(entry.cookies)}, not importable`
                            : cookieCountLabel(entry.cookies)
                        }
                      />
                    </div>
                  )}
                </For>
                <Show
                  when={
                    !domains.loading &&
                    !domains()?.failure &&
                    shown().length === 0 &&
                    extra().length === 0
                  }
                >
                  <span class="dev-terminal-muted">
                    {query().trim() ? 'No domain matches.' : 'This profile has no cookies.'}
                  </span>
                </Show>
              </div>
              <form
                class="dev-browser__actions"
                onSubmit={(event) => {
                  event.preventDefault()
                  addTyped()
                }}
              >
                <Input
                  aria-label="Add a domain"
                  placeholder="example.com"
                  value={typed()}
                  aria-invalid={typedInvalid() ? 'true' : undefined}
                  onInput={(event) => {
                    setTyped(event.currentTarget.value)
                    setTypedInvalid(false)
                  }}
                />
                <Button type="submit" variant="outline" size="sm" disabled={!typed().trim()}>
                  Add
                </Button>
              </form>
              <div class="dev-browser__actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={selected().size === 0 || busy()}
                  onClick={() => void planFor(source(), [...selected()])}
                >
                  {selected().size === 0 ? 'Preview import' : `Preview import (${selected().size})`}
                </Button>
              </div>
            </div>
          )}
        </Show>
        <Show when={!chosen()}>
          <Show when={sources.loading && !sources.latest}>
            <LoadingSkeleton label="Reading browser profiles" count={2} />
          </Show>
          <For each={sources()?.items ?? []}>
            {(source) => {
              const state = () => cookieSourceState(source)
              return (
                <div class="dev-browser__diagnostic" data-cookie-step="">
                  <span>{cookieSourceLabel(source)}</span>
                  <Show when={state().note}>
                    {(note) => <span class="dev-browser__row-meta">{note()}</span>}
                  </Show>
                  <div class="dev-browser__actions">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!state().selectable || busy()}
                      aria-label={`Preview import from ${cookieSourceLabel(source)}`}
                      onClick={() => void planFor(source, [])}
                    >
                      Preview import
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!state().selectable || busy()}
                      aria-label={`Choose domains from ${cookieSourceLabel(source)}`}
                      onClick={() => choose(source)}
                    >
                      Choose domains
                    </Button>
                  </div>
                </div>
              )
            }}
          </For>
          <Show
            when={!sources.loading && !sources()?.failure && (sources()?.items?.length ?? 0) === 0}
          >
            <span class="dev-terminal-muted">No browser profiles found.</span>
          </Show>
        </Show>
      </Show>
    </div>
  )
}

function Preview(props: {
  preview: CookieImportPreview
  busy: boolean
  onCommit(): void
  onDiscard(): void
}) {
  return (
    <div class="dev-browser__cookies-preview">
      <p data-cookie-preview="">{previewSummary(props.preview)}</p>
      <p class="dev-browser__row-meta">{props.preview.domains.join(', ')}</p>
      <For each={props.preview.blockers}>
        {(blocker) => <p class="dev-browser__row">{blocker}</p>}
      </For>
      <div class="dev-browser__actions">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={props.busy || !canCommit(props.preview, new Date().toISOString())}
          onClick={() => props.onCommit()}
        >
          Import to this lane
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={props.busy}
          onClick={props.onDiscard}
        >
          Discard
        </Button>
      </div>
    </div>
  )
}
