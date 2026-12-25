import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { matchShortcut } from '@adea-ai/dev-view/shortcuts'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamReviewComment, RoamReviewOps } from '@adea-ai/types/roam/reviews'
import { Pencil, Trash2 } from '@lucide/solid'
import { createSignal, For, Show, untrack } from 'solid-js'

import { keptFields, roamTyped } from './left'
import { roamActionFailed } from './roam-problem'
import { linesLabel, type RoamReviewThread } from './reviews-model'

const COMMENT_MAX = 8000

/** A comment being written. It keeps its text when saving fails. */
export function ReviewComposer(props: {
  label: string
  placeholder: string
  action: string
  initial?: string
  /** Left half-written before: it is shown again without taking the focus. */
  resumed?: boolean
  /** Each change of the text, for an owner that outlives this field. */
  onText?(text: string): void
  /** Resolves true once the text is saved. */
  onSave(body: string): Promise<boolean>
  onCancel(): void
}) {
  const [text, setText] = createSignal(props.initial ?? '')
  const [saving, setSaving] = createSignal(false)
  const save = async () => {
    const body = text().trim()
    if (!body || saving()) return
    setSaving(true)
    const saved = await props.onSave(body)
    setSaving(false)
    if (saved) setText('')
  }
  return (
    <div class="flex flex-col gap-2">
      <Textarea
        rows={3}
        class="w-full"
        ref={(field: HTMLTextAreaElement) => {
          if (!props.resumed) queueMicrotask(() => field.focus())
        }}
        maxlength={COMMENT_MAX}
        placeholder={props.placeholder}
        aria-label={props.label}
        value={text()}
        onInput={(event) => {
          setText(event.currentTarget.value)
          props.onText?.(event.currentTarget.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            props.onCancel()
          } else if (matchShortcut(event, 'focus.submit')) {
            event.preventDefault()
            void save()
          }
        }}
      />
      <div class="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => props.onCancel()}>
          Cancel
        </Button>
        <ActionButton
          type="button"
          variant="secondary"
          size="sm"
          busy={saving()}
          busyLabel="Saving"
          disabled={saving() || text().trim().length === 0}
          onClick={() => void save()}
        >
          {props.action}
        </ActionButton>
      </div>
    </div>
  )
}

/** One thread of a review: its comments, a reply, and Resolve. */
export function ReviewThreadCard(props: {
  roam: RoamConnection<RoamReviewOps>
  session: string
  thread: RoamReviewThread
  /** Says where it was written, for a thread not under its own line. */
  detached?: boolean
}) {
  type Editing = Readonly<{ comment: string; text: string }>
  const at = untrack(() => `${props.session}:${props.thread.id}`)
  const edit = roamTyped<Editing>(`edit:${at}`, (kept) => {
    const { comment, text } = keptFields(kept)
    return typeof comment === 'string' && typeof text === 'string' ? { comment, text } : undefined
  })
  const reply = roamTyped(`reply:${at}`, (kept) => (typeof kept === 'string' ? kept : undefined))
  const [editing, setEditing] = createSignal(edit.get()?.comment)
  const [replying, setReplying] = createSignal(reply.get() !== undefined)
  const edited = () => {
    edit.set(undefined)
    setEditing(undefined)
  }
  const replied = () => {
    reply.set(undefined)
    setReplying(false)
  }
  const [busy, setBusy] = createSignal(false)
  const start = () => props.thread.start
  const run = async (failed: string, action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      await action()
      return true
    } catch (error) {
      notifyError(roamActionFailed(error, failed), { key: 'roam-review' })
      return false
    } finally {
      setBusy(false)
    }
  }
  const comments = (): readonly RoamReviewComment[] => [start(), ...props.thread.replies]
  const resolved = () => start().state === 'resolved'
  return (
    <article
      class="flex flex-col gap-3 rounded-md border border-border bg-card p-3"
      aria-label={`Review thread, ${linesLabel(start().anchor)}`}
      data-roam-thread={props.thread.id}
    >
      <div class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span class="min-w-0 flex-1 truncate">{linesLabel(start().anchor)}</span>
        <Show when={props.detached}>
          <Badge size="sm" variant="secondary">
            Outdated
          </Badge>
        </Show>
        <Show when={resolved()}>
          <Badge size="sm" variant="success">
            Resolved
          </Badge>
        </Show>
      </div>
      <Show when={props.detached && start().anchor.quote.length > 0}>
        <pre class="overflow-x-auto rounded-sm bg-muted p-2 font-mono text-xs">
          {start().anchor.quote.join('\n')}
        </pre>
      </Show>
      <For each={comments()} keyed={(comment) => comment.comment}>
        {(comment) => (
          <div class="flex flex-col gap-1" data-roam-comment={comment().comment}>
            <div class="flex min-w-0 items-center gap-2">
              <span
                class="min-w-0 truncate text-sm font-medium"
                title={comment().mine ? undefined : comment().authorName}
              >
                {comment().mine ? 'You' : comment().authorName}
              </span>
              <Show when={comment().by === 'agent'}>
                <Badge size="sm" variant="info">
                  Agent
                </Badge>
              </Show>
              <Show when={comment().state === 'draft'}>
                <Badge size="sm" variant="warning">
                  Not sent
                </Badge>
              </Show>
              <span class="flex-1" />
              <Show when={comment().mine}>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  tooltip="Edit comment"
                  aria-label={`Edit comment: ${comment().body.slice(0, 80)}`}
                  disabled={busy()}
                  onClick={() => {
                    edit.set(undefined)
                    setEditing(comment().comment)
                  }}
                >
                  <Pencil aria-hidden="true" />
                </ActionButton>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  tooltip={
                    comment().parent === '' && props.thread.replies.length > 0
                      ? 'Remove this thread and its replies'
                      : 'Remove comment'
                  }
                  aria-label={`Remove comment: ${comment().body.slice(0, 80)}`}
                  disabled={busy()}
                  onClick={() =>
                    void run('The comment was not removed', () =>
                      props.roam.call('reviews.remove', {
                        session: props.session,
                        comment: comment().comment,
                      })
                    )
                  }
                >
                  <Trash2 aria-hidden="true" />
                </ActionButton>
              </Show>
            </div>
            <Show
              when={editing() === comment().comment}
              fallback={<p class="text-sm break-words whitespace-pre-wrap">{comment().body}</p>}
            >
              <ReviewComposer
                label="Edit comment"
                placeholder="Say what should change"
                action="Save"
                initial={edit.get()?.text ?? comment().body}
                resumed={edit.get() !== undefined}
                onText={(text) => edit.set({ comment: comment().comment, text })}
                onCancel={edited}
                onSave={async (body) => {
                  const saved = await run('The comment was not changed', () =>
                    props.roam.call('reviews.edit', {
                      session: props.session,
                      comment: comment().comment,
                      body,
                    })
                  )
                  if (saved) edited()
                  return saved
                }}
              />
            </Show>
          </div>
        )}
      </For>
      <Show
        when={replying()}
        fallback={
          <div class="flex gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setReplying(true)}>
              Reply
            </Button>
            {/* A draft is only its author's, so there is nothing to resolve yet. */}
            <Show when={start().state !== 'draft'}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy()}
                onClick={() =>
                  void run(
                    resolved() ? 'The thread was not reopened' : 'The thread was not resolved',
                    () =>
                      props.roam.call('reviews.resolve', {
                        session: props.session,
                        comment: props.thread.id,
                        resolved: !resolved(),
                      })
                  )
                }
              >
                {resolved() ? 'Reopen' : 'Resolve'}
              </Button>
            </Show>
          </div>
        }
      >
        <ReviewComposer
          label={`Reply, ${linesLabel(start().anchor)}`}
          placeholder="Reply"
          action="Add reply"
          initial={reply.get()}
          resumed={reply.get() !== undefined}
          onText={(text) => reply.set(text)}
          onCancel={replied}
          onSave={async (body) => {
            const saved = await run('The reply was not added', () =>
              props.roam.call('reviews.reply', {
                session: props.session,
                comment: props.thread.id,
                body,
              })
            )
            if (saved) replied()
            return saved
          }}
        />
      </Show>
    </article>
  )
}
