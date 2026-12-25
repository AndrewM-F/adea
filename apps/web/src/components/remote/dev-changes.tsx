// What a remote Dev session changed (adea#407): its files, one file's diff or source, and where the
// machine allows it, commit, push and the pull or merge request with its checks. Every step runs on
// the machine with its own Git and forge sign-in, fenced on what this page read. Editing, discarding
// and merging stay on the machine.
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
} from 'solid-js'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, GitBranch, RefreshCw } from '@lucide/solid'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { DiffBlock } from '@adea-ai/ui/components/ui/diff-block'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { itemVariants } from '@adea-ai/ui/components/ui/item'
import { Listbox, ListboxItem } from '@adea-ai/ui/components/ui/listbox'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { toast } from '@adea-ai/ui/components/ui/toast'
import type { GitHubCheck } from '@adea-ai/types/dev-runtime'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import type { RemoteDevMachine, RemoteDevSession } from '../../lib/remote-dev'
import {
  commitRemoteChanges,
  diffHunkText,
  openRemoteRequest,
  pushRemoteBranch,
  readRemoteChanges,
  readRemoteFileDiff,
  readRemoteReview,
  readRemoteSource,
  type RemoteChange,
  type RemoteChanges,
  type RemoteReview,
} from '../../lib/remote-dev-review'
import { refusalText, useAction } from './dev-session-status'

type Machine = Pick<RemoteDevMachine, 'machineId' | 'name'>

/** Where the list and an open file fit beside each other. */
const SIDE_BY_SIDE = '(min-width: 1024px)'

const KIND: Record<RemoteChange['kind'], { tone: StatusTone; label: string }> = {
  added: { tone: 'success', label: 'Added' },
  modified: { tone: 'info', label: 'Changed' },
  deleted: { tone: 'danger', label: 'Deleted' },
  renamed: { tone: 'info', label: 'Renamed' },
  conflicted: { tone: 'warning', label: 'Conflict' },
}

export function DevChanges(props: {
  workspaceId: string
  machine: Machine
  session: RemoteDevSession
  canControl: boolean
}) {
  const [changes, { refetch }] = createAsyncResource(() =>
    readRemoteChanges(props.workspaceId, props.machine, props.session)
  )
  // The forge is asked once the checkout was read, and again after a push.
  const [review, { refetch: refetchReview }] = createAsyncResource(
    () => changes.latest,
    (read) => readRemoteReview(props.workspaceId, props.machine, read)
  )
  const [path, setPath] = createSignal<string>()
  const [dialog, setDialog] = createSignal<'commit' | 'push' | 'request'>()
  // Narrower, an open file hides the list: arrows then only move, and Enter opens.
  const media = window.matchMedia(SIDE_BY_SIDE)
  const [wide, setWide] = createSignal(media.matches)
  onSettled(() => {
    const change = () => setWide(media.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  })
  let list: HTMLElement | undefined
  /** Back to the list, and to the file that was open: a phone shows only one of the two. */
  const closeFile = () => {
    const at = changes.latest?.files.findIndex((entry) => entry.path === path()) ?? -1
    setPath(undefined)
    queueMicrotask(() => list?.querySelectorAll<HTMLElement>('[role="option"]')[at]?.focus())
  }
  const file = () => changes.latest?.files.find((entry) => entry.path === path())
  const requestWord = () => (review.latest?.forge === 'gitlab' ? 'merge request' : 'pull request')
  createNoticeToast(
    () =>
      changes.error !== undefined &&
      changes.latest !== undefined &&
      refusalText(changes.error, 'The changes could not be read again.'),
    { key: 'remote-dev-changes' }
  )
  const canOpenRequest = () => {
    const read = changes.latest
    const forge = review.latest
    return Boolean(
      read?.branch &&
      forge &&
      forge.request?.state !== 'open' &&
      read.branch !== forge.defaultBranch
    )
  }
  return (
    <Switch>
      <Match when={changes.latest}>
        {(read) => (
          <div class="flex min-h-0 flex-1">
            <div
              class={cn('flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4', {
                'max-lg:hidden': file() !== undefined,
                'lg:border-border lg:w-96 lg:flex-none lg:border-e': file() !== undefined,
              })}
            >
              <div class="flex items-center gap-2 text-sm">
                <GitBranch class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <span class="min-w-0 truncate font-medium">{read().branch ?? 'No branch'}</span>
                <span class="text-muted-foreground shrink-0 tabular-nums">
                  {fileCount(read().files.length)}
                  <Show when={read().files.some((entry) => entry.additions !== undefined)}>
                    {` +${read().additions} −${read().deletions}`}
                  </Show>
                </span>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  touchTarget="comfortable"
                  class="ms-auto"
                  aria-label="Read changes again"
                  tooltip="Read again"
                  busy={changes.loading}
                  onClick={() => refetch()}
                >
                  <RefreshCw aria-hidden="true" />
                </ActionButton>
              </div>
              <Show when={props.canControl}>
                <div class="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    touchTarget="comfortable"
                    disabled={read().files.length === 0}
                    onClick={() => setDialog('commit')}
                  >
                    Commit
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    touchTarget="comfortable"
                    disabled={!read().status.headRef || review.loading}
                    onClick={() => setDialog('push')}
                  >
                    Push
                  </Button>
                  <Show when={canOpenRequest()}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      touchTarget="comfortable"
                      onClick={() => setDialog('request')}
                    >
                      Open {requestWord()}
                    </Button>
                  </Show>
                </div>
              </Show>
              <Show
                when={read().files.length > 0}
                fallback={
                  <EmptyState
                    title="No uncommitted changes"
                    detail="What the session changes shows here before it is committed."
                  />
                }
              >
                <Listbox<string>
                  ref={(element: HTMLElement) => (list = element)}
                  aria-label="Changed files"
                  activation={wide() ? 'automatic' : 'manual'}
                  value={path() ?? null}
                  onValueChange={(next) => next && setPath(next)}
                >
                  <For each={read().files}>
                    {(entry) => (
                      <ListboxItem value={entry.path}>
                        <span class="min-h-row-md flex w-full min-w-0 items-center gap-3">
                          <span class="flex min-w-0 flex-1 flex-col text-sm">
                            <span class="truncate font-medium">{fileName(entry.path)}</span>
                            <span class="text-muted-foreground truncate text-xs">{entry.path}</span>
                          </span>
                          <Show when={entry.additions !== undefined}>
                            <span class="text-muted-foreground shrink-0 text-xs tabular-nums">
                              +{entry.additions} −{entry.deletions}
                            </span>
                          </Show>
                          <StatusChip {...KIND[entry.kind]} />
                        </span>
                      </ListboxItem>
                    )}
                  </For>
                </Listbox>
              </Show>
              <ReviewSummary
                review={review.latest ?? undefined}
                failed={
                  review.error
                    ? refusalText(review.error, 'The review could not be read.')
                    : undefined
                }
                loading={review.loading}
                word={requestWord()}
              />
            </div>
            <Show when={file()}>
              {(entry) => (
                <FileView
                  workspaceId={props.workspaceId}
                  machine={props.machine}
                  changes={read()}
                  file={entry()}
                  onOpen={setPath}
                  onClose={closeFile}
                />
              )}
            </Show>
            <Show when={dialog() === 'commit'}>
              <CommitDialog
                changes={read()}
                onClose={() => setDialog(undefined)}
                commit={async (files, message) => {
                  await commitRemoteChanges(
                    props.workspaceId,
                    props.machine,
                    read(),
                    files,
                    message
                  )
                  toast.success('Committed')
                }}
                onDone={() => {
                  setDialog(undefined)
                  refetch()
                }}
                onRefused={refetch}
              />
            </Show>
            <Show when={dialog() === 'push'}>
              <PushDialog
                branch={read().branch ?? 'this branch'}
                machineName={props.machine.name}
                onClose={() => setDialog(undefined)}
                push={async () => {
                  await pushRemoteBranch(
                    props.workspaceId,
                    props.machine,
                    read(),
                    review.latest?.forge
                  )
                  toast.success('Pushed')
                }}
                onDone={() => {
                  setDialog(undefined)
                  refetchReview()
                }}
              />
            </Show>
            <Show when={dialog() === 'request' && review.latest}>
              {(forge) => (
                <RequestDialog
                  word={requestWord()}
                  title={props.session.title}
                  branch={read().branch ?? ''}
                  base={read().baseBranch ?? forge().defaultBranch}
                  onClose={() => setDialog(undefined)}
                  open={async (title) => {
                    const opened = await openRemoteRequest(
                      props.workspaceId,
                      props.machine,
                      read(),
                      forge(),
                      title
                    )
                    toast.success(`Draft ${requestWord()} ${opened.number} opened`)
                  }}
                  onDone={() => {
                    setDialog(undefined)
                    refetchReview()
                  }}
                />
              )}
            </Show>
          </div>
        )}
      </Match>
      <Match when={changes.error}>
        {(error) => (
          <div class="flex-1 p-4">
            <EmptyState
              announceAs="alert"
              title="Can't read the changes"
              detail={refusalText(error(), 'The machine did not answer.')}
              actionLabel="Try again"
              action={() => refetch()}
            />
          </div>
        )}
      </Match>
      <Match when={changes.loading}>
        <div class="flex-1 p-4">
          <LoadingSkeleton label="Loading changes" count={4} />
        </div>
      </Match>
    </Switch>
  )
}

const fileCount = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** The branch's request and its checks, as the forge answered the machine. */
function ReviewSummary(props: {
  review: RemoteReview | undefined
  failed: string | undefined
  loading: boolean
  word: string
}) {
  const request = () => props.review?.request
  const state = (): { tone: StatusTone; label: string } => {
    const found = request()
    if (found?.state === 'merged') return { tone: 'success', label: 'Merged' }
    if (found?.draft) return { tone: 'neutral', label: 'Draft' }
    if (found?.reviewDecision === 'approved') return { tone: 'success', label: 'Approved' }
    if (found?.reviewDecision === 'changes_requested')
      return { tone: 'warning', label: 'Changes requested' }
    return { tone: 'info', label: 'Open' }
  }
  return (
    <Show when={request() || props.failed}>
      <section class="flex flex-col gap-2" aria-label="Review">
        <h2 class="text-muted-foreground text-xs font-semibold">Review</h2>
        <Show
          when={request()}
          fallback={<p class="text-muted-foreground text-sm">{props.failed}</p>}
        >
          {(found) => (
            <>
              <a
                href={found().url}
                target="_blank"
                rel="noopener noreferrer"
                class={cn(
                  itemVariants({ variant: 'outline', size: 'lg' }),
                  'hover:bg-surface-hover'
                )}
              >
                <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span class="truncate font-medium">{found().title}</span>
                  <span class="text-muted-foreground truncate text-xs">
                    {found().headRef} into {found().baseRef}
                  </span>
                </span>
                <StatusChip {...state()} />
              </a>
              <Show when={props.review!.checks.length > 0}>
                <ul aria-label="Checks" class="flex flex-col gap-1">
                  <For each={props.review!.checks}>
                    {(check) => (
                      <li class="flex min-h-row-md items-center gap-2 px-3 text-sm">
                        <span class="min-w-0 flex-1 truncate">{check.name}</span>
                        <StatusChip {...checkChip(check)} />
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </>
          )}
        </Show>
      </section>
    </Show>
  )
}

function checkChip(check: GitHubCheck): { tone: StatusTone; label: string } {
  if (check.status !== 'completed')
    return { tone: 'pending', label: check.status === 'queued' ? 'Queued' : 'Running' }
  switch (check.conclusion) {
    case 'success':
      return { tone: 'success', label: 'Passed' }
    case 'failure':
    case 'timed_out':
      return { tone: 'danger', label: 'Failed' }
    case 'action_required':
      return { tone: 'warning', label: 'Needs you' }
    case 'cancelled':
      return { tone: 'neutral', label: 'Cancelled' }
    default:
      return { tone: 'neutral', label: 'Skipped' }
  }
}

/** One changed file: its diff hunk by hunk or its source, and the way to the next file. */
function FileView(props: {
  workspaceId: string
  machine: Machine
  changes: RemoteChanges
  file: RemoteChange
  onOpen: (path: string) => void
  onClose: () => void
}) {
  const [view, setView] = createSignal<'diff' | 'file'>('diff')
  const target = createMemo(() => ({
    path: props.file.path,
    view: view(),
    changes: props.changes,
  }))
  const [content, { refetch }] = createAsyncResource(target, async (wanted) => {
    if (wanted.view === 'file')
      return {
        path: wanted.path,
        source: await readRemoteSource(
          props.workspaceId,
          props.machine,
          wanted.changes,
          props.file
        ),
      }
    return {
      path: wanted.path,
      hunks: await readRemoteFileDiff(props.workspaceId, props.machine, wanted.changes, props.file),
    }
  })
  /** The content of the file on screen, never the one before it. */
  const shown = () => {
    const read = content.latest
    if (!read || read.path !== props.file.path) return undefined
    return (view() === 'file') === 'source' in read ? read : undefined
  }
  const index = () => props.changes.files.findIndex((entry) => entry.path === props.file.path)
  const step = (by: number) => props.changes.files[index() + by]
  let scroller: HTMLDivElement | undefined
  const [hunk, setHunk] = createSignal(0)
  createEffect(
    () => props.file.path,
    () => {
      setHunk(0)
    }
  )
  const goToHunk = (next: number) => {
    const blocks = scroller?.querySelectorAll<HTMLElement>('[data-hunk]')
    const block = blocks?.[next]
    if (!block) return
    setHunk(next)
    block.scrollIntoView({ block: 'start' })
  }
  const hunkCount = () => {
    const read = shown()
    return read && 'hunks' in read ? (read.hunks?.length ?? 0) : 0
  }
  let back: HTMLElement | undefined
  onSettled(() => {
    // The list that had the keyboard is hidden.
    if (!window.matchMedia(SIDE_BY_SIDE).matches) back?.focus()
  })
  return (
    <section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={props.file.path}>
      <div class="border-border flex shrink-0 items-center gap-1 border-b px-2 py-1">
        <ActionButton
          ref={(element: HTMLElement) => (back = element)}
          type="button"
          variant="ghost"
          size="icon-sm"
          touchTarget="comfortable"
          aria-label="All files"
          tooltip="All files"
          onClick={() => props.onClose()}
        >
          <ChevronLeft aria-hidden="true" />
        </ActionButton>
        <span class="min-w-0 flex-1 truncate text-sm font-medium" title={props.file.path}>
          {fileName(props.file.path)}
        </span>
        <Show when={props.file.kind !== 'deleted'}>
          <ChoiceGroup
            touchTarget="comfortable"
            aria-label="Show"
            value={view()}
            options={[
              { value: 'diff', label: 'Diff' },
              { value: 'file', label: 'File' },
            ]}
            onChange={setView}
          />
        </Show>
      </div>
      <div
        ref={(element) => (scroller = element)}
        class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3"
      >
        <Switch>
          <Match when={content.error}>
            {(error) => (
              <EmptyState
                announceAs="alert"
                title="Can't show this file"
                detail={refusalText(error(), 'The machine did not answer.')}
                actionLabel="Try again"
                action={() => refetch()}
              />
            )}
          </Match>
          <Match when={shown()}>
            {(read) => (
              <Show
                when={
                  'source' in read()
                    ? (read() as { source: { text: string; truncated: boolean } }).source
                    : undefined
                }
                fallback={
                  <Show
                    when={hunkCount() > 0}
                    fallback={
                      <p class="text-muted-foreground text-sm">
                        No text changes to show. A new, renamed or binary file has none here.
                      </p>
                    }
                  >
                    <For each={read().hunks ?? []}>
                      {(entry) => (
                        <div data-hunk="">
                          <DiffBlock
                            complete
                            showLineNumbers
                            title={`Line ${entry.newStart}`}
                            patch={diffHunkText(entry)}
                          />
                        </div>
                      )}
                    </For>
                  </Show>
                }
              >
                {(source) => (
                  <>
                    <Show when={source().truncated}>
                      <p class="text-muted-foreground text-xs">
                        The start of the file. The rest is on {props.machine.name}.
                      </p>
                    </Show>
                    <pre class="font-code text-code whitespace-pre">{source().text}</pre>
                  </>
                )}
              </Show>
            )}
          </Match>
          <Match when={content.loading}>
            <LoadingIndicator label="Loading the file" class="flex-1" />
          </Match>
        </Switch>
      </div>
      <div class="border-border flex shrink-0 items-center justify-between gap-2 border-t px-2 py-1">
        <div class="flex items-center gap-1">
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            aria-label="Previous change"
            tooltip="Previous change"
            disabled={hunk() <= 0}
            onClick={() => goToHunk(hunk() - 1)}
          >
            <ArrowUp aria-hidden="true" />
          </ActionButton>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            aria-label="Next change"
            tooltip="Next change"
            disabled={hunk() >= hunkCount() - 1}
            onClick={() => goToHunk(hunk() + 1)}
          >
            <ArrowDown aria-hidden="true" />
          </ActionButton>
        </div>
        <span class="text-muted-foreground text-xs tabular-nums">
          File {index() + 1} of {props.changes.files.length}
        </span>
        <div class="flex items-center gap-1">
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            aria-label="Previous file"
            tooltip="Previous file"
            disabled={!step(-1)}
            onClick={() => props.onOpen(step(-1)!.path)}
          >
            <ChevronLeft aria-hidden="true" />
          </ActionButton>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            aria-label="Next file"
            tooltip="Next file"
            disabled={!step(1)}
            onClick={() => props.onOpen(step(1)!.path)}
          >
            <ChevronRight aria-hidden="true" />
          </ActionButton>
        </div>
      </div>
    </section>
  )
}

function CommitDialog(props: {
  changes: RemoteChanges
  commit: (files: readonly RemoteChange[], message: string) => Promise<void>
  onDone: () => void
  /** The machine refused: what is on screen may be out of date. */
  onRefused: () => void
  onClose: () => void
}) {
  const committable = () => props.changes.files.filter((file) => file.kind !== 'conflicted')
  const [message, setMessage] = createSignal('')
  const [left, setLeft] = createSignal<ReadonlySet<string>>(new Set())
  const chosen = () => committable().filter((file) => !left().has(file.path))
  const { busy, run } = useAction('The commit was not made.', 'remote-dev-commit')
  const submit = async () => {
    if (await run(() => props.commit(chosen(), message().trim()))) props.onDone()
    else props.onRefused()
  }
  return (
    <ModalDialog
      open
      size="fit"
      title="Commit changes"
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={busy() || !message().trim() || chosen().length === 0}
            onClick={() => void submit()}
          >
            {busy() ? 'Committing…' : `Commit ${fileCount(chosen().length)}`}
          </Button>
        </div>
      }
    >
      <div class="flex min-w-0 flex-col gap-4 text-sm">
        <FormField label="Message">
          <Textarea
            name="remote-commit-message"
            size="comfortable"
            value={message()}
            placeholder="What changed"
            onInput={(event) => setMessage(event.currentTarget.value)}
          />
        </FormField>
        <fieldset class="flex min-w-0 flex-col gap-1">
          <legend class="mb-1 font-medium">Files</legend>
          <For each={committable()}>
            {(file) => (
              <Checkbox
                checked={!left().has(file.path)}
                label={<span class="break-all">{file.path}</span>}
                onChange={(checked) =>
                  setLeft((current) => {
                    const next = new Set(current)
                    if (checked) next.delete(file.path)
                    else next.add(file.path)
                    return next
                  })
                }
              />
            )}
          </For>
        </fieldset>
      </div>
    </ModalDialog>
  )
}

function PushDialog(props: {
  branch: string
  machineName: string
  push: () => Promise<void>
  onDone: () => void
  onClose: () => void
}) {
  const { busy, run } = useAction('The branch was not pushed.', 'remote-dev-push')
  return (
    <ModalDialog
      open
      size="fit"
      title="Push this branch?"
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={busy()}
            onClick={() => void run(props.push).then((done) => done && props.onDone())}
          >
            {busy() ? 'Pushing…' : 'Push'}
          </Button>
        </div>
      }
    >
      <p class="text-sm">
        {props.machineName} pushes the commits on <strong>{props.branch}</strong> with its own Git
        sign-in. Uncommitted changes stay there.
      </p>
    </ModalDialog>
  )
}

function RequestDialog(props: {
  word: string
  title: string
  branch: string
  base: string
  open: (title: string) => Promise<void>
  onDone: () => void
  onClose: () => void
}) {
  const [title, setTitle] = createSignal(props.title)
  const { busy, run } = useAction(`The ${props.word} was not opened.`, 'remote-dev-request')
  return (
    <ModalDialog
      open
      size="fit"
      title={`Open ${props.word}`}
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={busy() || !title().trim()}
            onClick={() =>
              void run(() => props.open(title().trim())).then((done) => done && props.onDone())
            }
          >
            {busy() ? 'Opening…' : 'Push and open draft'}
          </Button>
        </div>
      }
    >
      <div class="flex min-w-0 flex-col gap-4 text-sm">
        <FormField label="Title">
          <Input
            name="remote-request-title"
            maxlength={200}
            value={title()}
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
        </FormField>
        <p class="text-muted-foreground">
          {props.branch} into {props.base}. It opens as a draft.
        </p>
      </div>
    </ModalDialog>
  )
}
