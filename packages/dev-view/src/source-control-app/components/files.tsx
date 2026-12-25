/*
 * Files changed: a filterable file tree, every changed file's diff in
 * unified or split layout, viewed tracking per head, existing review threads
 * in place, and pending review comments that stay local (and survive a
 * reload) until Submit review sends them with one verdict.
 */
import { matchShortcut } from '../../shortcuts'
import type { GitHubChangedFile, GitHubTimelineItem } from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge, DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { CircleCheck, MessageSquarePlus, Trash2 } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { focusOnMount } from '../../focus-return'
import { errorText, type ScmClient } from '../client'
import {
  anchorKey,
  anchorOf,
  groupByDirectory,
  parsePatch,
  splitPath,
  type DiffAnchor,
} from '../model/diff'
import type { AppStorage, PendingComment, ReviewDraft } from '../model/persistence'
import { FileTypeIcon } from '../../file-icons/file-icon'
import { reviewCopy } from '../model/review'
import { viewerIsAuthor } from '../model/status'
import { hostNameOf, type PullRequestView } from '../model/types'
import { createUnsentText } from '../model/unsent'
import type { AppActions } from './actions'
import { ChangeCounts, LoadingRows, StateMessage } from './bits'
import { ThreadCard } from './conversation'
import { DiffLines } from './diff-lines'

type Thread = Extract<GitHubTimelineItem, { kind: 'thread' }>
type Composer = Readonly<{ path: string; anchor: DiffAnchor }>

const NONE: readonly never[] = []
const sameItems = <T,>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((item, index) => item === b[index])

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string | undefined) {
  const map = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    if (key === undefined) continue
    const group = map.get(key)
    if (group) group.push(item)
    else map.set(key, [item])
  }
  return map
}

let commentSequence = 0
const newCommentId = () => `c${Date.now().toString(36)}${(commentSequence += 1).toString(36)}`

function fileId(path: string): string {
  return `dev-scm-file-${encodeURIComponent(path)}`
}

/** The changed file's type as an icon; decorative, the path names it. */
function FileKindIcon(props: { path: string }): JSX.Element {
  return <FileTypeIcon path={props.path} />
}

/** A comment waiting for Submit review, with the way to drop it. */
function PendingNote(props: {
  comment: PendingComment
  label: string
  onRemove(id: string): void
}): JSX.Element {
  return (
    <div class="dev-scm-thread__comment">
      <Badge size="sm" variant="warning">
        {props.label}
      </Badge>
      <p class="dev-scm-text flex-1">{props.comment.body}</p>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-xs"
        tooltip="Remove this pending comment"
        aria-label={`Remove pending comment on ${props.comment.path} line ${props.comment.line}`}
        onClick={() => props.onRemove(props.comment.id)}
      >
        <Trash2 aria-hidden="true" />
      </ActionButton>
    </div>
  )
}

function InlineAnnotations(props: {
  pr: PullRequestView
  path: string
  anchor: DiffAnchor
  threads: readonly Thread[]
  pending: readonly PendingComment[]
  composing: boolean
  client: ScmClient
  storage: AppStorage
  now: number
  actions: AppActions
  onThread(thread: Thread): void
  onAdd(body: string): void
  onRemove(id: string): void
  onCancel(): void
}): JSX.Element {
  const text = createUnsentText(
    untrack(() => `review\n${props.pr.id}\n${props.path}\n${anchorKey(props.anchor)}`)
  )
  const add = () => {
    const body = text.text().trim()
    if (!body) return
    text.set('')
    props.onAdd(body)
  }
  return (
    <Show when={props.threads.length > 0 || props.pending.length > 0 || props.composing}>
      <div class="dev-scm-diff__inline">
        <div class="flex flex-col gap-2">
          <For each={props.threads}>
            {(thread) => (
              <ThreadCard
                thread={thread}
                pr={props.pr}
                client={props.client}
                storage={props.storage}
                now={props.now}
                actions={props.actions}
                onChanged={props.onThread}
              />
            )}
          </For>
          <For each={props.pending}>
            {(comment) => (
              <PendingNote comment={comment} label="Pending" onRemove={props.onRemove} />
            )}
          </For>
          <Show when={props.composing}>
            <div class="dev-scm-composer__field">
              <Textarea
                rows={3}
                class="w-full"
                ref={focusOnMount}
                placeholder="Add a review comment"
                aria-label={`Review comment on ${props.path} line ${props.anchor.line}`}
                value={text.text()}
                onInput={(event) => text.set(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !event.isComposing) props.onCancel()
                  if (matchShortcut(event, 'focus.submit') && text.text().trim()) {
                    event.preventDefault()
                    add()
                  }
                }}
              />
              <div class="flex gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => props.onCancel()}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={text.text().trim().length === 0}
                  onClick={add}
                >
                  Add to review
                </Button>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  )
}

function FileDiff(props: {
  file: GitHubChangedFile
  pr: PullRequestView
  layout: 'unified' | 'split'
  threads: readonly Thread[]
  pending: readonly PendingComment[]
  composer: Composer | undefined
  client: ScmClient
  storage: AppStorage
  now: number
  actions: AppActions
  onComment(anchor: DiffAnchor): void
  onThread(thread: Thread): void
  onAdd(anchor: DiffAnchor, body: string): void
  onRemove(id: string): void
  onCancel(): void
}): JSX.Element {
  const rows = createMemo(() => (props.file.patch ? parsePatch(props.file.patch) : []))
  // Threads and pending comments are indexed by anchor once per change, and a
  // row's annotations are built once and read their own entry. Built per row
  // from the whole lists, every row of every file rebuilt its annotations on
  // each draft keystroke or thread update, which also dropped a comment or
  // reply being typed.
  const threads = createMemo(() => props.threads, { equals: sameItems })
  const pending = createMemo(() => props.pending, { equals: sameItems })
  const threadsAt = createMemo(() =>
    groupBy(threads(), (thread) =>
      thread.outdated || thread.line === undefined
        ? undefined
        : anchorKey({ side: thread.side, line: thread.line })
    )
  )
  const pendingAt = createMemo(() => groupBy(pending(), anchorKey))
  const composingAt = createMemo(() =>
    props.composer?.path === props.file.path ? anchorKey(props.composer.anchor) : undefined
  )
  /** The composer and a pending comment go when they are done with: back to their line's button. */
  const focusLine = (anchor: DiffAnchor) =>
    document
      .getElementById(fileId(props.file.path))
      ?.querySelector<HTMLElement>(`[data-comment-line="${anchorKey(anchor)}"]`)
      ?.focus()
  const annotate = (anchor: DiffAnchor | undefined) => {
    if (!anchor) return null
    const key = anchorKey(anchor)
    return (
      <InlineAnnotations
        pr={props.pr}
        path={props.file.path}
        anchor={anchor}
        threads={threadsAt().get(key) ?? NONE}
        pending={pendingAt().get(key) ?? NONE}
        composing={composingAt() === key}
        client={props.client}
        storage={props.storage}
        now={props.now}
        actions={props.actions}
        onThread={props.onThread}
        onAdd={(body) => {
          focusLine(anchor)
          props.onAdd(anchor, body)
        }}
        onRemove={(id) => {
          focusLine(anchor)
          props.onRemove(id)
        }}
        onCancel={() => {
          focusLine(anchor)
          props.onCancel()
        }}
      />
    )
  }
  return (
    <Show
      when={props.file.patch}
      fallback={
        <p class="dev-scm-diff__empty">
          {props.file.status === 'renamed' && props.file.additions + props.file.deletions === 0
            ? 'Renamed without content changes.'
            : `${hostNameOf(props.pr.id)} does not show this diff (binary or too large).`}
        </p>
      }
    >
      <DiffLines
        path={props.file.path}
        rows={rows()}
        layout={props.layout}
        commentable={props.pr.state === 'open'}
        onComment={props.onComment}
        annotate={annotate}
      />
    </Show>
  )
}

export function FilesChanged(props: {
  pr: PullRequestView
  files: readonly GitHubChangedFile[] | undefined
  loading: boolean
  error?: string
  threads: readonly Thread[]
  client: ScmClient
  storage: AppStorage
  viewer?: string
  /** The provider has a blocking request-changes verdict. */
  canRequestChanges: boolean
  now: number
  layout: 'unified' | 'split'
  actions: AppActions
  onLayout(layout: 'unified' | 'split'): void
  onThread(thread: Thread): void
  onSubmitted(item: GitHubTimelineItem): void
}): JSX.Element {
  const [filter, setFilter] = createSignal('')
  const [viewed, setViewed] = createSignal<ReadonlySet<string>>(new Set())
  // A placeholder until the effect below loads the pull request's saved draft.
  const [draft, setDraft] = createSignal<ReviewDraft>({
    headSha: untrack(() => props.pr.headSha),
    body: '',
    verdict: 'comment',
    comments: [],
  })
  const [composer, setComposer] = createSignal<Composer>()
  const [reviewOpen, setReviewOpen] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)

  createEffect(
    () => [props.pr.id, props.pr.headSha] as const,
    ([id, headSha]) => {
      const storage = untrack(() => props.storage)
      setViewed(storage.loadViewed(id, headSha))
      setDraft(storage.loadDraft(id) ?? { headSha, body: '', verdict: 'comment', comments: [] })
    }
  )

  // The saved draft, not the one shown: another window may have added to it, or sent it.
  const savedDraft = (id: string): ReviewDraft =>
    props.storage.loadDraft(id) ?? { ...draft(), body: '', comments: [] }
  const updateDraft = (change: (current: ReviewDraft) => ReviewDraft, id = props.pr.id) => {
    const next = change(savedDraft(id))
    if (props.pr.id === id) setDraft(next)
    props.storage.saveDraft(id, next)
  }
  const toggleViewed = (path: string, value: boolean) => {
    const next = new Set(viewed())
    if (value) next.add(path)
    else next.delete(path)
    setViewed(next)
    props.storage.saveViewed(props.pr.id, props.pr.headSha, next)
  }

  const visible = createMemo(() => {
    const needle = filter().trim().toLowerCase()
    return (props.files ?? []).filter((file) => !needle || file.path.toLowerCase().includes(needle))
  })
  const groups = createMemo(() => groupByDirectory(visible()))
  const totals = createMemo(() => {
    let additions = 0
    let deletions = 0
    for (const file of props.files ?? []) {
      additions += file.additions
      deletions += file.deletions
    }
    return { additions, deletions }
  })
  const viewedCount = () => (props.files ?? []).filter((file) => viewed().has(file.path)).length
  const threadsByPath = createMemo(() => groupBy(props.threads, (thread) => thread.path))
  const threadsFor = (path: string) => threadsByPath().get(path) ?? NONE
  const own = () => viewerIsAuthor(props.pr, props.viewer)
  const copy = createMemo(() => reviewCopy(props.pr, props.viewer))
  /** The verdict to send: your own pull request only takes comments, and a
   *  stored request-changes draft falls back to a comment where the
   *  provider has no such verdict. */
  const verdict = () => {
    const chosen = draft().verdict
    if (own()) return 'comment'
    return chosen === 'request_changes' && !props.canRequestChanges ? 'comment' : chosen
  }
  const draftStale = () => draft().comments.length > 0 && draft().headSha !== props.pr.headSha
  createNoticeToast(
    () => (reviewOpen() && draftStale() ? 'Branch moved. Check comment lines.' : undefined),
    { key: 'scm-review-stale', tone: 'warning' }
  )

  /** Pending comments no diff row can show: a push took their line or file away. The provider
   *  refuses a review that holds one, so the review form lists them. */
  const stranded = createMemo(() => {
    if (!reviewOpen() || !props.files || draft().comments.length === 0) return NONE
    return draft().comments.filter((comment) => {
      const patch = props.files?.find((file) => file.path === comment.path)?.patch
      return !parsePatch(patch ?? '').some((row) => {
        const anchor = anchorOf(row)
        return anchor !== undefined && anchorKey(anchor) === anchorKey(comment)
      })
    })
  })
  const removeComment = (id: string) =>
    updateDraft((current) => ({
      ...current,
      comments: current.comments.filter((comment) => comment.id !== id),
    }))

  const submit = async () => {
    const { id, headSha } = props.pr
    const shown = draft()
    const current = savedDraft(id)
    setDraft(current)
    // Another window sent this review already.
    if (
      (shown.comments.length > 0 || shown.body.length > 0) &&
      current.comments.length === 0 &&
      current.body.length === 0
    )
      return
    setSubmitting(true)
    try {
      const item = await props.client.submitReview(
        id,
        headSha,
        verdict(),
        current.body.trim(),
        current.comments.map((comment) => ({
          path: comment.path,
          line: comment.line,
          side: comment.side,
          ...(comment.startLine !== undefined ? { startLine: comment.startLine } : {}),
          body: comment.body,
        }))
      )
      // Only what was sent goes: a comment added since stays, and another pull request shown by
      // now keeps its own draft.
      const sent = new Set(current.comments.map((comment) => comment.id))
      updateDraft(
        (latest) => ({
          ...latest,
          body: latest.body === current.body ? '' : latest.body,
          verdict: 'comment',
          comments: latest.comments.filter((comment) => !sent.has(comment.id)),
        }),
        id
      )
      if (props.pr.id === id) setReviewOpen(false)
      props.actions.notify('Review submitted.', 'success')
      props.onSubmitted(item)
    } catch (error) {
      props.actions.notify(errorText(error), 'error')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="dev-scm-toolbar">
        <ChangeCounts additions={totals().additions} deletions={totals().deletions} />
        <span class="dev-scm-caption">
          {viewedCount()} of {(props.files ?? []).length} files viewed
        </span>
        <Progress
          class="w-24"
          value={viewedCount()}
          maxValue={Math.max(1, (props.files ?? []).length)}
          hideValue
          aria-label={`${viewedCount()} of ${(props.files ?? []).length} files viewed`}
        />
        <span class="dev-scm-spacer" />
        <Tabs
          value={props.layout}
          onChange={(value) => props.onLayout(value as 'unified' | 'split')}
        >
          <TabsList appearance="segmented" aria-label="Diff layout">
            <TabsTrigger appearance="segmented" value="unified">
              Unified
            </TabsTrigger>
            <TabsTrigger appearance="segmented" value="split">
              Split
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Show when={props.pr.state === 'open'}>
          <Popover open={reviewOpen()} onOpenChange={setReviewOpen} placement="bottom-end">
            <PopoverTrigger as={Button} type="button" variant="secondary" size="sm">
              Review changes
              <Show when={draft().comments.length > 0}>
                <DotBadge />
                <span class="visually-hidden">
                  {draft().comments.length === 1
                    ? '1 pending comment'
                    : `${draft().comments.length} pending comments`}
                </span>
              </Show>
            </PopoverTrigger>
            <PopoverContent hideArrow class="w-80" aria-label="Finish your review">
              <div class="dev-scm-form p-2">
                <Heading as="h2" size="subsection">
                  Finish your review
                </Heading>
                <p class="dev-scm-caption">{copy().status}</p>
                <Textarea
                  rows={3}
                  aria-label="Review summary"
                  placeholder="Leave a summary"
                  value={draft().body}
                  onInput={(event) => {
                    const body = event.currentTarget.value
                    updateDraft((current) => ({ ...current, body }))
                  }}
                />
                <RadioGroup
                  value={verdict()}
                  onChange={(value) =>
                    updateDraft((current) => ({
                      ...current,
                      verdict: value as ReviewDraft['verdict'],
                    }))
                  }
                  aria-label="Review verdict"
                >
                  <RadioGroupItem value="comment" label="Comment" description={copy().comment} />
                  <RadioGroupItem
                    value="approve"
                    label="Approve"
                    description={copy().approve}
                    disabled={own()}
                  />
                  <Show when={props.canRequestChanges}>
                    <RadioGroupItem
                      value="request_changes"
                      label="Request changes"
                      description={copy().requestChanges}
                      disabled={own()}
                    />
                  </Show>
                </RadioGroup>
                <For each={stranded()}>
                  {(comment) => (
                    <PendingNote
                      comment={comment}
                      label={`${splitPath(comment.path).name}:${comment.line} is gone`}
                      onRemove={removeComment}
                    />
                  )}
                </For>
                <div class="dev-scm-form__footer">
                  <span class="dev-scm-caption flex-1">
                    {draft().comments.length === 1
                      ? '1 pending comment'
                      : `${draft().comments.length} pending comments`}
                  </span>
                  <Button type="button" variant="ghost" onClick={() => setReviewOpen(false)}>
                    Cancel
                  </Button>
                  <ActionButton
                    type="button"
                    busy={submitting()}
                    busyLabel="Submitting"
                    disabled={
                      submitting() ||
                      (verdict() === 'comment' &&
                        draft().body.trim().length === 0 &&
                        draft().comments.length === 0) ||
                      (verdict() === 'request_changes' && draft().body.trim().length === 0)
                    }
                    onClick={() => void submit()}
                  >
                    Submit review
                  </ActionButton>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </Show>
      </div>
      <Show
        when={!props.error && (!props.loading || props.files)}
        fallback={
          <Show when={props.error} fallback={<LoadingRows label="Loading changed files" />}>
            <StateMessage title="Changed files could not be loaded" description={props.error} />
          </Show>
        }
      >
        <div class="dev-scm-files">
          <nav class="dev-scm-files__nav" aria-label="Changed files">
            <Input
              type="search"
              placeholder="Filter changed files"
              aria-label="Filter changed files"
              value={filter()}
              onInput={(event) => setFilter(event.currentTarget.value)}
            />
            <For each={groups()}>
              {(group) => (
                <>
                  <Show when={group.dir}>
                    <p class="dev-scm-files__dir dev-scm-truncate" title={group.dir}>
                      {group.dir}
                    </p>
                  </Show>
                  <For each={group.files}>
                    {(file) => (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        class="w-full justify-between"
                        aria-label={`${file.path}${viewed().has(file.path) ? ', viewed' : ''}`}
                        onClick={() => {
                          const card = document.getElementById(fileId(file.path))
                          card?.scrollIntoView({ block: 'start' })
                          card?.focus({ preventScroll: true })
                        }}
                      >
                        <span class="dev-scm-files__name">
                          <Show
                            when={viewed().has(file.path)}
                            fallback={<FileKindIcon path={file.path} />}
                          >
                            <CircleCheck class="size-4 shrink-0 text-success" aria-hidden="true" />
                          </Show>
                          <span
                            class={cn('dev-scm-truncate', {
                              'dev-scm-muted': viewed().has(file.path),
                            })}
                          >
                            {splitPath(file.path).name}
                          </span>
                        </span>
                        <ChangeCounts
                          additions={file.additions}
                          deletions={file.deletions}
                          muted={viewed().has(file.path)}
                        />
                      </Button>
                    )}
                  </For>
                </>
              )}
            </For>
          </nav>
          <div class="dev-scm-files__list">
            <Show
              when={(props.files ?? []).length > 0}
              fallback={<StateMessage title="No files changed" />}
            >
              <For each={visible()}>
                {(file) => (
                  <article
                    class="dev-scm-card"
                    id={fileId(file.path)}
                    tabindex={-1}
                    aria-label={file.path}
                  >
                    <div class="dev-scm-card__head dev-scm-file__head">
                      <FileKindIcon path={file.path} />
                      <span
                        class="dev-scm-mono dev-scm-truncate"
                        title={
                          file.previousPath ? `${file.previousPath} → ${file.path}` : file.path
                        }
                      >
                        {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                      </span>
                      <Show when={threadsFor(file.path).length > 0}>
                        <Badge size="sm" variant="outline">
                          {threadsFor(file.path).length === 1
                            ? '1 thread'
                            : `${threadsFor(file.path).length} threads`}
                        </Badge>
                      </Show>
                      <span class="dev-scm-spacer" />
                      <ChangeCounts additions={file.additions} deletions={file.deletions} />
                      <Show when={props.pr.state === 'open'}>
                        <ActionButton
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          tooltip="Comment on the first changed line"
                          aria-label={`Comment on ${file.path}`}
                          disabled={!file.patch}
                          onClick={() => {
                            const first = parsePatch(file.patch ?? '')
                              .map(anchorOf)
                              .find((anchor) => anchor !== undefined)
                            if (first) setComposer({ path: file.path, anchor: first })
                          }}
                        >
                          <MessageSquarePlus aria-hidden="true" />
                        </ActionButton>
                      </Show>
                      <Checkbox
                        checked={viewed().has(file.path)}
                        onChange={(value: boolean) => toggleViewed(file.path, value)}
                        label="Viewed"
                        aria-label={`Viewed ${file.path}`}
                      />
                    </div>
                    <Show when={!viewed().has(file.path) || composer()?.path === file.path}>
                      <FileDiff
                        file={file}
                        pr={props.pr}
                        layout={props.layout}
                        threads={threadsFor(file.path)}
                        pending={draft().comments.filter((comment) => comment.path === file.path)}
                        // Not spread in: that rebuilt every row, and dropped focus, each time the
                        // composer opened or closed.
                        composer={composer()}
                        client={props.client}
                        storage={props.storage}
                        now={props.now}
                        actions={props.actions}
                        onComment={(anchor) => setComposer({ path: file.path, anchor })}
                        onThread={props.onThread}
                        onAdd={(anchor, body) => {
                          updateDraft((current) => ({
                            ...current,
                            // The head the first comment was written on: a later one must not
                            // hide that the branch moved under it.
                            headSha:
                              current.comments.length > 0 ? current.headSha : props.pr.headSha,
                            comments: [
                              ...current.comments,
                              {
                                id: newCommentId(),
                                path: file.path,
                                line: anchor.line,
                                side: anchor.side,
                                body,
                              },
                            ],
                          }))
                          setComposer(undefined)
                        }}
                        onRemove={removeComment}
                        onCancel={() => setComposer(undefined)}
                      />
                    </Show>
                  </article>
                )}
              </For>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  )
}
