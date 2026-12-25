import {
  anchorKey,
  ChangeCounts,
  DiffLines,
  parsePatch,
  type DiffAnchor,
} from '@adea-ai/dev-view/diff-view'
import { FileTypeIcon } from '@adea-ai/dev-view/file-icons'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamChangedFile,
  RoamChangedFiles,
  RoamReviewAnchor,
  RoamReviewComment,
  RoamReviewOps,
  RoamReviewPlace,
  RoamReviewRange,
  RoamStackRead,
} from '@adea-ai/types/roam/reviews'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { ChevronDown, ChevronRight, Folder, RefreshCw } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'

import { keepFocus } from './keep-place'
import { keptFields, roamTyped } from './left'
import { roamActionFailed, roamProblem } from './roam-problem'
import { ReviewComposer, ReviewThreadCard } from './review-thread'
import {
  anchorFor,
  createReadQueue,
  DIFF_ROWS_SHOWN,
  FILES_OPEN_MAX,
  groupBy,
  hunksOf,
  placeOf,
  rangeChoices,
  threadsOf,
  type RoamReviewThread,
} from './reviews-model'

type Roam = RoamConnection<RoamReviewOps>
type Read<T> =
  | Readonly<{ kind: 'reading' }>
  | Readonly<{ kind: 'ready'; value: T }>
  | Readonly<{ kind: 'failed'; error: unknown }>
const READING = { kind: 'reading' } as const
const NO_THREADS: readonly RoamReviewThread[] = []
const PATCH_READS = 4

/** Reads again when `key` changes, drops an answer that is no longer asked for, and keeps the last
 * value on screen while the next one is read. */
function createRead<K, T>(
  key: () => K | undefined,
  read: (key: K, signal: AbortSignal) => Promise<T>
): () => Read<T> {
  const [state, setState] = createSignal<Read<T>>(READING)
  createEffect(key, (current) => {
    if (current === undefined) return
    const aborted = new AbortController()
    untrack(() => read(current, aborted.signal)).then(
      (value) => {
        if (!aborted.signal.aborted) setState({ kind: 'ready', value })
      },
      (error: unknown) => {
        if (!aborted.signal.aborted) setState({ kind: 'failed', error })
      }
    )
    return () => aborted.abort()
  })
  return state
}

type Located = Readonly<{
  at: RoamReviewPlace
  range: RoamReviewRange
  /** Counts the refreshes, so the same range is read again. */
  turn: number
}>

function FileReview(props: {
  roam: Roam
  session: string
  file: RoamChangedFile
  located: Located
  threads: readonly RoamReviewThread[]
  startOpen: boolean
  queue: ReturnType<typeof createReadQueue>
}) {
  const [all, setAll] = createSignal(false)
  /** The comment being written, on its line as that was read. Its text outlives the diff's rows. */
  type Composing = { anchor: RoamReviewAnchor; text: string }
  const left = untrack(() =>
    roamTyped<Composing>(`comment:${props.session}:${props.file.path}`, (kept) => {
      const { anchor, text } = keptFields(kept)
      return typeof text === 'string' && Array.isArray(keptFields(anchor)['quote'])
        ? { anchor: anchor as RoamReviewAnchor, text }
        : undefined
    })
  )
  const [composing, setComposing] = createSignal(left.get())
  const writing = (now: Composing | undefined) => {
    left.set(now)
    setComposing(now)
  }
  const [open, setOpen] = createSignal(untrack(() => props.startOpen || left.get() !== undefined))
  const patch = createRead(
    () => (open() && !props.file.binary ? props.located : undefined),
    ({ at, range }, signal) =>
      props.queue(async () => {
        signal.throwIfAborted()
        const read = await props.roam.call(
          'reviews.patch',
          {
            session: props.session,
            at,
            range,
            path: props.file.path,
            ...(props.file.previous ? { previous: props.file.previous } : {}),
          },
          { signal }
        )
        return { ...read, at, range }
      })
  )
  const text = createMemo(() => {
    const read = patch()
    return read.kind === 'ready' ? read.value : undefined
  })
  // A refresh that finds the same changes keeps the rows, and with them a reply being written.
  const hunks = createMemo(() => hunksOf(text()?.text ?? ''))
  const rows = createMemo(() => parsePatch(hunks()))
  const count = createMemo(() =>
    props.threads.reduce((total, thread) => total + 1 + thread.replies.length, 0)
  )
  const shown = createMemo(() => {
    const first = rows().slice(0, DIFF_ROWS_SHOWN)
    // A comment further down opens the rest, or it would read as outdated.
    const further = () =>
      props.threads.some(
        ({ start }) => !placeOf(start.anchor, first) && placeOf(start.anchor, rows())
      )
    return all() || (rows().length > first.length && further()) ? rows() : first
  })
  const placed = createMemo(() => {
    const at = new Map<string, RoamReviewThread[]>()
    const outdated: RoamReviewThread[] = []
    for (const thread of props.threads) {
      const place = placeOf(thread.start.anchor, shown())
      if (!place) {
        outdated.push(thread)
        continue
      }
      const key = anchorKey(place)
      at.set(key, [...(at.get(key) ?? []), thread])
    }
    return { at, outdated }
  })
  const composingAt = createMemo(() => {
    const now = composing()
    const place = now && placeOf(now.anchor, shown())
    return place && anchorKey(place)
  })
  const compose = (at: DiffAnchor) => {
    const read = text()
    const anchor = read && anchorFor(props.file.path, at, rows(), read.range)
    if (anchor) writing({ anchor, text: '' })
  }
  const comment = async (anchor: RoamReviewAnchor, body: string): Promise<boolean> => {
    const { at } = text() ?? props.located
    try {
      await props.roam.call('reviews.comment', { session: props.session, at, anchor, body })
      writing(undefined)
      return true
    } catch (error) {
      notifyError(roamActionFailed(error, 'The comment was not added'), { key: 'roam-review' })
      return false
    }
  }
  const composer = (line: number) => (
    <Show when={composing()}>
      {(now) => (
        <ReviewComposer
          label={`Comment on ${props.file.path} line ${line}`}
          placeholder="What should the agent change?"
          action="Add comment"
          initial={untrack(now).text}
          resumed={untrack(now).text !== ''}
          onText={(written) => {
            now().text = written
            left.set(now())
          }}
          onCancel={() => writing(undefined)}
          onSave={(body) => comment(now().anchor, body)}
        />
      )}
    </Show>
  )
  const annotate = (anchor: DiffAnchor | undefined) => {
    if (!anchor) return null
    const key = anchorKey(anchor)
    const here = () => placed().at.get(key) ?? NO_THREADS
    return (
      <Show when={here().length > 0 || composingAt() === key}>
        <div class="dev-scm-diff__inline">
          <div class="flex flex-col gap-2">
            <For each={here()} keyed={(thread) => thread.id}>
              {(thread) => (
                <ReviewThreadCard roam={props.roam} session={props.session} thread={thread()} />
              )}
            </For>
            <Show when={composingAt() === key}>{composer(anchor.line)}</Show>
          </div>
        </div>
      </Show>
    )
  }
  const name = () =>
    props.file.previous ? `${props.file.previous} → ${props.file.path}` : props.file.path
  return (
    <article
      class="@container flex-none overflow-hidden rounded-lg border border-border"
      aria-label={props.file.path}
      data-roam-file={props.file.path}
    >
      <div class="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 bg-muted px-2 py-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          class="min-w-0 flex-1 basis-48 justify-start"
          aria-expanded={open() ? 'true' : 'false'}
          title={name()}
          onClick={() => setOpen(!open())}
        >
          <Show when={open()} fallback={<ChevronRight aria-hidden="true" />}>
            <ChevronDown aria-hidden="true" />
          </Show>
          <FileTypeIcon path={props.file.path} />
          <span class="min-w-0 truncate font-mono">{name()}</span>
        </Button>
        <Show when={props.threads.length > 0}>
          <Badge size="sm" variant="outline">
            {count() === 1 ? '1 comment' : `${count()} comments`}
          </Badge>
        </Show>
        <Show when={props.file.status === 'added' || props.file.status === 'deleted'}>
          <Badge size="sm" variant="secondary">
            {props.file.status === 'added' ? 'New' : 'Deleted'}
          </Badge>
        </Show>
        <ChangeCounts additions={props.file.additions} deletions={props.file.deletions} />
      </div>
      <Show when={open()}>
        <Show when={placed().outdated.length > 0 && (text() || props.file.binary)}>
          <div class="flex flex-col gap-2 border-b border-border p-3">
            <For each={placed().outdated} keyed={(thread) => thread.id}>
              {(thread) => (
                <ReviewThreadCard
                  roam={props.roam}
                  session={props.session}
                  thread={thread()}
                  detached
                />
              )}
            </For>
          </div>
        </Show>
        <Show when={text() && composing() && !composingAt()}>
          <div class="flex flex-col gap-2 border-b border-border p-3">
            <p class="text-sm text-muted-foreground">The line you are writing about has changed.</p>
            {composer(composing()!.anchor.line)}
          </div>
        </Show>
        <Switch>
          <Match when={props.file.binary}>
            <p class="p-3 text-sm text-muted-foreground">This file isn't text.</p>
          </Match>
          <Match when={patch().kind === 'failed'}>
            <p class="p-3 text-sm text-muted-foreground">
              This file's changes couldn't be read. Refresh to try again.
            </p>
          </Match>
          <Match when={patch().kind === 'reading'}>
            <div class="p-3">
              <LoadingSkeleton shape="lines" label={`Loading changes to ${props.file.path}`} />
            </div>
          </Match>
          <Match when={rows().length === 0}>
            <p class="p-3 text-sm text-muted-foreground">Its lines didn't change.</p>
          </Match>
          <Match when={rows().length > 0}>
            <DiffLines
              path={props.file.path}
              rows={shown()}
              layout="unified"
              commentable
              onComment={compose}
              annotate={annotate}
            />
            <Show when={rows().length > shown().length}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="w-full"
                onClick={() => setAll(true)}
              >
                {`Show all ${rows().length.toLocaleString()} lines`}
              </Button>
            </Show>
            <Show when={text()?.cut}>
              <p class="p-3 text-sm text-muted-foreground">
                This diff is too long to show whole. Open the file to see the rest.
              </p>
            </Show>
          </Match>
        </Switch>
      </Show>
    </article>
  )
}

/** The changes a Roam session made in its repository, with comments on their lines. */
export function RoamReviews(props: {
  roam: Roam
  session: string
  /** Read again each time this changes. */
  runs?: number
}) {
  const [turn, setTurn] = createSignal(0)
  createEffect(
    () => props.runs,
    (runs, before) => {
      if (before !== undefined && runs !== before) setTurn((now) => now + 1)
    }
  )
  const [choice, setChoice] = createSignal('all')
  const [comments, setComments] = createSignal<readonly RoamReviewComment[]>([])
  const [folders, setFolders] = createSignal<ReadonlySet<string>>(new Set())
  const [sending, setSending] = createSignal(false)
  // Kept until a send is answered: the same request again after a lost answer lands once.
  let request: string | undefined
  const queue = createReadQueue(PATCH_READS)

  createEffect(
    () => ({ roam: props.roam, session: props.session }),
    ({ roam, session }) =>
      roam.watch(
        'reviews.comments',
        { session },
        {
          onEvent: (event) => setComments(event.comments),
          onEnd: (error) => {
            if (error) {
              notifyError(roamProblem(error, 'Review comments').title, { key: 'roam-review' })
            }
          },
        }
      )
  )

  const stack = createRead(
    () => ({ session: props.session, turn: turn() }),
    async ({ session, turn: asked }, signal) => ({
      asked,
      read: (await props.roam.call('reviews.stack', { session }, { signal })) as RoamStackRead,
    })
  )
  const repository = createMemo(() => {
    const state = stack()
    if (state.kind !== 'ready' || state.value.read.kind !== 'repository') return undefined
    return { ...state.value.read, turn: state.value.asked }
  })
  const choices = createMemo(() => {
    const found = repository()
    return found ? rangeChoices(found.stack) : []
  })
  /** A commit that is gone since the last refresh gives way to all the changes. */
  const chosen = createMemo(() => choices().find((each) => each.value === choice()) ?? choices()[0])
  const located = createMemo((): Located | undefined => {
    const found = repository()
    const range = chosen()?.range
    return found && range ? { at: found.at, range, turn: found.turn } : undefined
  })
  const files = createRead(
    () => {
      const where = located()
      return where && { where, folders: [...folders()] }
    },
    async ({ where: { at, range }, folders: opened }, signal): Promise<RoamChangedFiles> => {
      const ask = (folder?: string) =>
        props.roam.call(
          'reviews.files',
          { session: props.session, at, range, ...(folder ? { folder } : {}) },
          { signal }
        )
      const first = await ask()
      const listed = first.folders.filter((folder) => opened.includes(folder.path))
      const more = await Promise.all(listed.map((folder) => ask(folder.path)))
      return {
        files: [...first.files, ...more.flatMap((each) => each.files)],
        folders: [
          ...first.folders.filter((folder) => !opened.includes(folder.path)),
          ...more.flatMap((each) => each.folders),
        ],
        cut: first.cut || more.some((each) => each.cut),
      }
    }
  )
  const changed = createMemo(() => {
    const state = files()
    return state.kind === 'ready' ? state.value : undefined
  })
  const threads = createMemo(() => threadsOf(comments()))
  const byPath = createMemo(() => groupBy(threads(), (thread) => thread.start.anchor.path))
  const elsewhere = createMemo(() => {
    const listed = new Set(changed()?.files.map((file) => file.path))
    return changed() ? threads().filter((thread) => !listed.has(thread.start.anchor.path)) : []
  })
  const drafts = createMemo(() => comments().filter((each) => each.mine && each.state === 'draft'))
  const totals = createMemo(() => {
    let additions = 0
    let deletions = 0
    for (const file of changed()?.files ?? []) {
      additions += file.additions
      deletions += file.deletions
    }
    return { additions, deletions }
  })
  const problem = createMemo(() => {
    const failed = [stack(), files()].find((state) => state.kind === 'failed')
    return failed?.kind === 'failed' ? roamProblem(failed.error, 'Reviews') : undefined
  })

  const send = async () => {
    setSending(true)
    request ??= crypto.randomUUID()
    try {
      const { sent } = await props.roam.call('reviews.send', {
        session: props.session,
        requestId: request,
      })
      request = undefined
      notifySuccess(sent === 1 ? '1 comment sent' : `${sent} comments sent`, {
        key: 'roam-review',
      })
    } catch (error) {
      const text = roamActionFailed(error, 'Your comments were not sent')
      notifyError(text, { key: 'roam-review' })
    } finally {
      setSending(false)
    }
  }
  const refresh = () => setTurn(turn() + 1)

  return (
    <section ref={keepFocus} class="flex h-full min-h-0 flex-col" aria-label="Review">
      <Switch>
        <Match when={problem()}>
          {(found) => (
            <EmptyState
              title={found().title}
              detail={found().detail}
              {...(found().retry ? { action: refresh, actionLabel: 'Try again' } : {})}
            />
          )}
        </Match>
        <Match when={stack().kind === 'reading'}>
          <LoadingBar label="Loading review" />
        </Match>
        <Match when={!repository()}>
          <EmptyState
            title="Nothing to review"
            detail="This chat doesn't work in a Git repository."
            action={refresh}
            actionLabel="Check again"
          />
        </Match>
        <Match when={choices().length === 0}>
          <EmptyState
            title="No changes yet"
            detail="Changes to the files in this chat's folder show here."
            action={refresh}
            actionLabel="Check again"
          />
        </Match>
        <Match when={repository()}>
          {(found) => (
            <>
              <div class="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
                <div class="min-w-48 flex-1 sm:max-w-80">
                  <NativeSelect
                    aria-label="Changes to show"
                    size="sm"
                    value={chosen()?.value ?? 'all'}
                    options={choices().map(({ value, label }) => ({ value, label }))}
                    onChange={(event) => setChoice(event.currentTarget.value)}
                  />
                </div>
                <ChangeCounts additions={totals().additions} deletions={totals().deletions} />
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  tooltip="Read the changes again"
                  aria-label="Refresh"
                  onClick={refresh}
                >
                  <RefreshCw aria-hidden="true" />
                </ActionButton>
                <span class="flex-1" />
                <Show when={drafts().length > 0}>
                  <ActionButton
                    type="button"
                    size="sm"
                    busy={sending()}
                    busyLabel="Sending"
                    disabled={sending()}
                    tooltip="Give your comments to the agent as one message"
                    onClick={() => void send()}
                  >
                    {drafts().length === 1 ? 'Send 1 comment' : `Send ${drafts().length} comments`}
                  </ActionButton>
                </Show>
              </div>
              <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
                <Show when={changed()} fallback={<LoadingSkeleton label="Loading changed files" />}>
                  {(listed) => (
                    <>
                      <Show when={listed().files.length + listed().folders.length === 0}>
                        <EmptyState title="No files changed" detail="Choose other changes above." />
                      </Show>
                      <For each={listed().files} keyed={(file) => file.path}>
                        {(file) => (
                          <FileReview
                            roam={props.roam}
                            session={props.session}
                            file={file()}
                            located={located()!}
                            threads={byPath().get(file().path) ?? NO_THREADS}
                            startOpen={untrack(listed).files.length <= FILES_OPEN_MAX}
                            queue={queue}
                          />
                        )}
                      </For>
                      <For each={listed().folders} keyed={(folder) => folder.path}>
                        {(folder) => (
                          <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border px-3 py-2">
                            <Folder class="size-4 shrink-0" aria-hidden="true" />
                            <span
                              class="min-w-0 flex-1 basis-40 truncate font-mono text-sm"
                              title={folder().path}
                            >
                              {folder().path}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setFolders(new Set([...folders(), folder().path]))}
                            >
                              {`Show ${folder().files.toLocaleString()} new files`}
                            </Button>
                          </div>
                        )}
                      </For>
                      <Show when={listed().cut}>
                        <p class="text-sm text-muted-foreground">
                          Too many files changed to list them all. Choose one commit to see less.
                        </p>
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={elsewhere().length > 0}>
                  <h3 class="flex-none truncate text-sm font-medium">Comments on other changes</h3>
                  <For each={elsewhere()} keyed={(thread) => thread.id}>
                    {(thread) => (
                      <div class="flex flex-col gap-1">
                        <span
                          class="truncate font-mono text-xs text-muted-foreground"
                          title={thread().start.anchor.path}
                        >
                          {thread().start.anchor.path}
                        </span>
                        <ReviewThreadCard
                          roam={props.roam}
                          session={props.session}
                          thread={thread()}
                          detached
                        />
                      </div>
                    )}
                  </For>
                </Show>
              </div>
              <Show when={found().stack.cut}>
                <p class="border-t border-border px-3 py-1 text-xs text-muted-foreground">
                  Older commits of this branch are not listed.
                </p>
              </Show>
            </>
          )}
        </Match>
      </Switch>
    </section>
  )
}
