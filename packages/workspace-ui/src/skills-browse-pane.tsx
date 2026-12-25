// Discover: search the skills directory (skills.sh, the same index as the `skills` CLI's `find`)
// or name a source, preview exactly what it holds, then pick skills and harnesses for the plan.
// Popularity is shown as it is reported and never as trust; license, scripts and digest come from
// the preview, which pins the source.
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from '@adea-ai/ui/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { PathPicker } from '@adea-ai/dev-view/path-picker'
import type { SkillsClient } from '@adea-ai/dev-view/skills-client'
import type {
  SkillHarness,
  SkillPlanRequest,
  SkillPreview,
  SkillSearchHit,
} from '@adea-ai/types/dev-runtime'
import { ArrowLeft, ChevronRight, Search } from '@lucide/solid'
import { For, Show, createSignal, flush, onCleanup } from 'solid-js'

import {
  MANAGED_SKILL_HARNESSES,
  SKILL_HARNESS_LABELS,
  licenseLabel,
  popularityLabel,
  shortDigest,
  skillsErrorCopy,
} from './skills-model'
import type { SkillsPathSources, SkillsTarget } from './skills-pane'
import { createAsyncResource } from '@adea-ai/state/async-resource'

type Failure = { code?: string; retryAfterMs?: number }
const failureOf = (error: unknown): Failure =>
  typeof error === 'object' && error !== null ? (error as Failure) : {}

/** Search waits this long after the last keystroke. */
export const SKILL_SEARCH_DEBOUNCE_MS = 300
const MIN_QUERY = 2

/** Starting points shown before anything is typed. */
const SKILL_SEARCH_SUGGESTIONS = ['frontend', 'testing', 'docs', 'git', 'react'] as const

let operations = 0
const operationId = (kind: string) => `skills-${kind}-${Date.now()}-${(operations += 1)}`

const toggle = <T,>(list: T[], item: T) =>
  list.includes(item) ? list.filter((value) => value !== item) : [...list, item]

/** Whether asking again can help: not after the person cancelled, and not while the provider's
 *  cooldown after a 429 is still running (`cooling`). */
const retryable = (failure: Failure, cooling: boolean) =>
  failure.code !== 'cancelled' && !(failure.code === 'rate-limited' && cooling)

/** A search that failed: the results' own room says why, with Try again when it can help. */
const SearchFailure = (props: { failure: Failure; onRetry?: () => void }) => (
  <Empty role="status">
    <EmptyHeader>
      <EmptyDescription>
        {skillsErrorCopy(props.failure.code, props.failure.retryAfterMs)}
      </EmptyDescription>
    </EmptyHeader>
    <Show when={props.onRetry}>
      {(retry) => (
        <EmptyContent>
          <Button type="button" variant="outline" size="sm" onClick={() => retry()()}>
            Try again
          </Button>
        </EmptyContent>
      )}
    </Show>
  </Empty>
)

function HitCard(props: { hit: SkillSearchHit; disabled: boolean; onPreview: () => void }) {
  return (
    <li class="min-w-0" data-skill-hit={props.hit.name}>
      <Button
        type="button"
        variant="outline"
        size="lg"
        title={props.hit.source}
        class="h-auto! w-full min-w-0 justify-start whitespace-normal"
        // Not `disabled`: the pressed result keeps keyboard focus while its preview loads or fails.
        aria-disabled={props.disabled ? 'true' : undefined}
        onClick={() => {
          if (!props.disabled) props.onPreview()
        }}
      >
        <span class="my-2 flex min-w-0 flex-1 flex-col gap-1 text-left">
          <strong class="min-w-0 truncate">{props.hit.name}</strong>
          <span class="flex min-w-0 items-center gap-2 text-xs font-normal text-muted-foreground">
            <span class="min-w-0 flex-1 truncate">{props.hit.source}</span>
            <Show when={popularityLabel(props.hit)}>
              {(label) => <span class="shrink-0 tabular-nums">{label()}</span>}
            </Show>
          </span>
        </span>
        <ChevronRight aria-hidden="true" />
      </Button>
    </li>
  )
}

function PreviewView(props: {
  preview: SkillPreview
  picked?: string
  target?: SkillsTarget
  onBack: () => void
  onPlan: (request: SkillPlanRequest) => void
}) {
  const [skills, setSkills] = createSignal<string[]>(
    props.preview.skills.some((skill) => skill.name === props.picked)
      ? [props.picked!]
      : props.preview.skills.length === 1
        ? [props.preview.skills[0]!.name]
        : []
  )
  // No harness is chosen for the person.
  const [harnesses, setHarnesses] = createSignal<SkillHarness[]>([])
  const ready = () => skills().length > 0 && harnesses().length > 0 && !!props.target
  const source = () => props.preview.source
  return (
    <div class="flex min-w-0 flex-col gap-3" data-skill-preview={props.preview.previewId}>
      <div>
        <Button
          ref={(button) => queueMicrotask(() => button.focus())}
          variant="ghost"
          size="sm"
          onClick={() => props.onBack()}
        >
          <ArrowLeft data-icon="inline-start" aria-hidden="true" />
          Back to results
        </Button>
      </div>
      <div class="flex min-w-0 flex-col gap-1">
        <strong class="min-w-0 truncate" title={source().url}>
          {source().url}
        </strong>
        <span class="text-xs text-muted-foreground">
          {props.preview.commit
            ? `Commit ${props.preview.commit.slice(0, 12)}`
            : 'Local folder, pinned by digest'}
        </span>
      </div>
      <p class="text-sm text-muted-foreground">
        Not reviewed by ADEA. Read a skill before you install it.
      </p>
      <div role="group" aria-label="Skills" class="flex min-w-0 flex-col gap-2">
        <Show
          when={props.preview.skills.length > 0}
          fallback={<EmptyDescription role="status">No skills in this source.</EmptyDescription>}
        >
          <For each={props.preview.skills}>
            {(skill) => (
              <div
                class="flex min-w-0 flex-col gap-1 wrap-anywhere"
                data-preview-skill={skill.name}
              >
                <Checkbox
                  labelClass="min-w-0"
                  label={
                    <span class="block truncate" title={skill.name}>
                      {skill.name}
                    </span>
                  }
                  description={skill.description}
                  checked={skills().includes(skill.name)}
                  onChange={() => setSkills((current) => toggle(current, skill.name))}
                />
                <div class="flex flex-wrap gap-1.5">
                  <Badge
                    variant={skill.license.status === 'known' ? 'secondary' : 'warning'}
                    size="sm"
                  >
                    <span class="max-w-48 truncate" title={licenseLabel(skill.license)}>
                      {licenseLabel(skill.license)}
                    </span>
                  </Badge>
                  <Show when={skill.hasScripts}>
                    <Badge variant="warning" size="sm">
                      Scripts
                    </Badge>
                  </Show>
                  <Badge variant="secondary" size="sm" title={skill.digest}>
                    {shortDigest(skill.digest)}
                  </Badge>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>
      <Show when={props.preview.duplicates.length > 0 || props.preview.warnings.length > 0}>
        <ul aria-label="Warnings" class="flex flex-col gap-1 text-sm text-muted-foreground">
          <For each={props.preview.duplicates}>
            {(duplicate) => <li>{`${duplicate.name} appears more than once.`}</li>}
          </For>
          <For each={props.preview.warnings}>{(warning) => <li>{warning}</li>}</For>
        </ul>
      </Show>
      <div role="group" aria-label="Harnesses" class="flex flex-wrap gap-3">
        <For each={MANAGED_SKILL_HARNESSES}>
          {(harness) => (
            <Checkbox
              label={SKILL_HARNESS_LABELS[harness]}
              checked={harnesses().includes(harness)}
              onChange={() => setHarnesses((current) => toggle(current, harness))}
            />
          )}
        </For>
      </div>
      <Show when={!props.target}>
        <p class="text-sm text-muted-foreground">Choose a project folder.</p>
      </Show>
      <div>
        <Button
          type="button"
          disabled={!ready()}
          onClick={() =>
            props.onPlan({
              action: 'install',
              previewId: props.preview.previewId,
              skills: skills(),
              harnesses: harnesses(),
              skillScope: props.target!.scope,
              ...(props.target!.projectRoot ? { projectRoot: props.target!.projectRoot } : {}),
            })
          }
        >
          Review install
        </Button>
      </div>
    </div>
  )
}

export default function SkillsBrowsePane(props: {
  client: SkillsClient
  target?: SkillsTarget
  onPlan: (request: SkillPlanRequest) => void
  /** Folder typeahead and the native picker for a local source. */
  paths?: SkillsPathSources
}) {
  const [query, setQuery] = createSignal('')
  const [settled, setSettled] = createSignal('')
  let timer: ReturnType<typeof setTimeout> | undefined
  let searching: string | undefined
  const cancel = (id: string | undefined) => {
    if (id) void props.client.cancel(id).catch(() => {})
  }
  // Settling on the query already shown does not change the signal, so the read would not run
  // again: after a failed search (a 429, offline) the same query is sent again on purpose.
  const settle = (value: string) => {
    if (value === settled() && results.error) searchAgain()
    else setSettled(value)
  }
  const type = (value: string) => {
    setQuery(value)
    clearTimeout(timer)
    timer = setTimeout(() => settle(value.trim()), SKILL_SEARCH_DEBOUNCE_MS)
  }
  let searchInput: HTMLInputElement | undefined
  let resultList: HTMLUListElement | undefined
  let opened: string | undefined
  // A suggestion leaves with its row once it is searched, so focus goes to the field it filled in.
  const suggest = (value: string) => {
    searchInput?.focus()
    clearTimeout(timer)
    setQuery(value)
    settle(value)
  }
  // After a 429 the search waits out the provider's cooldown, then offers Try again.
  const [cooling, setCooling] = createSignal(false, { ownedWrite: true })
  let cooldown: ReturnType<typeof setTimeout> | undefined
  const coolDown = (ms: number) => {
    clearTimeout(cooldown)
    setCooling(true)
    cooldown = setTimeout(() => setCooling(false), ms)
  }
  const [results, { refetch: searchAgain }] = createAsyncResource(
    () => (settled().length >= MIN_QUERY ? settled() : undefined),
    async (text) => {
      cancel(searching)
      const id = operationId('search')
      searching = id
      try {
        return await props.client.search({ query: text, operationId: id })
      } catch (error) {
        const failure = failureOf(error)
        if (failure.code === 'rate-limited') coolDown(failure.retryAfterMs ?? 0)
        throw error
      } finally {
        if (searching === id) searching = undefined
      }
    }
  )

  const foundCopy = () => {
    if (settled().length < MIN_QUERY || results.error || results.loading) return ''
    const count = results()?.results.length ?? 0
    return count > 0 ? `${count} ${count === 1 ? 'skill' : 'skills'} found.` : ''
  }

  // Once the cooldown has passed, the countdown is over: the copy drops it and Try again shows.
  const searchFailure = (): Failure => {
    const failure = failureOf(results.error)
    return failure.code === 'rate-limited' && !cooling() ? { code: failure.code } : failure
  }

  const [source, setSource] = createSignal('')
  const [previewing, setPreviewing] = createSignal<string>()
  const [preview, setPreview] = createSignal<{ preview: SkillPreview; picked?: string }>()
  const [previewFailure, setPreviewFailure] = createSignal<Failure>()
  // A preview that failed or was cancelled is a toast; the search and its results stay put.
  createNoticeToast(
    () => {
      const failure = previewFailure()
      return failure && failure.code !== 'cancelled'
        ? skillsErrorCopy(failure.code, failure.retryAfterMs)
        : undefined
    },
    { key: 'skills-preview-error' }
  )
  createNoticeToast(
    () => (previewFailure()?.code === 'cancelled' ? skillsErrorCopy('cancelled') : undefined),
    { key: 'skills-preview-cancelled', tone: 'info' }
  )
  /** Back to the results, on the one that was opened, else on the search field. */
  const back = () => {
    setPreview(undefined)
    flush()
    const hit = opened
      ? resultList?.querySelector<HTMLElement>(`[data-skill-hit="${CSS.escape(opened)}"] button`)
      : undefined
    ;(hit ?? searchInput)?.focus()
  }
  const openPreview = async (input: string, picked?: string) => {
    opened = picked
    cancel(previewing())
    const id = operationId('preview')
    setPreviewing(id)
    setPreviewFailure(undefined)
    try {
      const loaded = await props.client.preview({ source: input, operationId: id })
      if (previewing() === id) setPreview({ preview: loaded, ...(picked ? { picked } : {}) })
    } catch (error) {
      if (previewing() === id) setPreviewFailure(failureOf(error))
    } finally {
      if (previewing() === id) setPreviewing(undefined)
    }
  }
  onCleanup(() => {
    clearTimeout(timer)
    clearTimeout(cooldown)
    cancel(searching)
    cancel(previewing())
  })

  return (
    <div class="@container flex min-w-0 flex-col gap-3" data-skills-browse>
      <Show
        when={preview()}
        fallback={
          <>
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <InputGroup class="min-w-0 flex-1 basis-64">
                <InputGroupAddon>
                  <Search aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  ref={(element: HTMLInputElement) => (searchInput = element)}
                  type="search"
                  aria-label="Search skills"
                  placeholder="Search skills"
                  value={query()}
                  onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) =>
                    type(event.currentTarget.value)
                  }
                />
              </InputGroup>
              <form
                class="flex min-w-0 flex-1 basis-64 gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (source().trim() && !previewing()) void openPreview(source().trim())
                }}
              >
                {/* The shared path field: a typed `/` or `~/` lists folders, Browse picks one;
                    owner/repo and URLs are typed as before. */}
                <PathPicker
                  class="flex-1"
                  aria-label="Source"
                  placeholder="owner/repo, URL or folder"
                  value={source()}
                  onValueChange={setSource}
                  // Enter, a picked folder or the native panel previews the source at once.
                  onCommit={(picked) => {
                    if (picked.trim() && !previewing()) void openPreview(picked.trim())
                  }}
                  {...(props.paths?.browse ? { browse: props.paths.browse } : {})}
                  {...(props.paths?.pickFolder ? { pick: props.paths.pickFolder } : {})}
                />
                <Button
                  type="submit"
                  variant="outline"
                  disabled={!source().trim()}
                  aria-disabled={previewing() ? 'true' : undefined}
                >
                  Preview
                </Button>
              </form>
            </div>
            <Show when={settled().length < MIN_QUERY}>
              <div
                role="group"
                aria-label="Suggested searches"
                class="flex min-w-0 flex-wrap items-center gap-1.5"
              >
                <For each={SKILL_SEARCH_SUGGESTIONS}>
                  {(suggestion) => (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => suggest(suggestion)}
                    >
                      {suggestion}
                    </Button>
                  )}
                </For>
              </div>
            </Show>
            <Show when={previewing()}>
              <div class="flex items-center gap-2">
                <Spinner size="inline" label="Reading source" />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    cancel(previewing())
                    setPreviewing(undefined)
                    setPreviewFailure({ code: 'cancelled' })
                  }}
                >
                  Cancel
                </Button>
              </div>
            </Show>
            {/* The list itself says nothing when it lands; an empty or failed search has its own line. */}
            <p class="sr-only" role="status">
              {foundCopy()}
            </p>
            <Show when={settled().length >= MIN_QUERY}>
              <Show
                when={!results.error}
                fallback={
                  <SearchFailure
                    failure={searchFailure()}
                    {...(retryable(searchFailure(), cooling()) ? { onRetry: searchAgain } : {})}
                  />
                }
              >
                <Show
                  when={!results.loading}
                  fallback={<LoadingSkeleton label="Searching" shape="cards" count={3} />}
                >
                  <Show
                    when={(results()?.results.length ?? 0) > 0}
                    fallback={<EmptyDescription role="status">No skills found.</EmptyDescription>}
                  >
                    <ul
                      ref={(element) => (resultList = element)}
                      aria-label="Results"
                      class="grid min-w-0 grid-cols-1 gap-2 @lg:grid-cols-2 @3xl:grid-cols-3"
                    >
                      <For each={results()!.results}>
                        {(hit) => (
                          <HitCard
                            hit={hit}
                            disabled={!!previewing()}
                            onPreview={() =>
                              void openPreview(
                                hit.sourceKind === 'github' ? hit.source : hit.url,
                                hit.name
                              )
                            }
                          />
                        )}
                      </For>
                    </ul>
                  </Show>
                </Show>
              </Show>
            </Show>
          </>
        }
      >
        {(current) => (
          <PreviewView
            preview={current().preview}
            {...(current().picked ? { picked: current().picked } : {})}
            {...(props.target ? { target: props.target } : {})}
            onBack={back}
            onPlan={props.onPlan}
          />
        )}
      </Show>
    </div>
  )
}
