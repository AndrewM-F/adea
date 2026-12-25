/*
 * One Pi Roam document, open: read it rendered, or edit its Markdown together with everyone else
 * who has it open. The text lives in Roam; this view holds only what was typed and not taken yet.
 * It brings the code editor along, so `documents.tsx` loads it when a document is opened.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast, notifyError, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import {
  SharedText,
  loadMirror,
  type MirrorHandle,
  type PeerCursor,
} from '@adea-ai/dev-view/shared-document'
import {
  ROAM_COMMENTS_MAX,
  ROAM_COMMENT_MAX,
  type RoamDocumentAt,
} from '@adea-ai/types/roam/documents'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { MessageText } from '@adea-ai/ui/components/ui/message'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { ArrowLeft, Download, MessageSquarePlus, X } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import { For, Show, createEffect, createSignal, onCleanup, untrack } from 'solid-js'

import { quoteOf } from './document-comments'
import {
  documentProblem,
  downloadMarkdown,
  endedForGood,
  isStale,
  mapDrafts,
  placeKept,
  readKeptComments,
  toComment,
  type CommentDraft,
  type RoamDocumentsConnection,
} from './documents-model'
import { typeOn } from './keep-place'
import { roamTyped } from './left'

/** How often a moving cursor is told to the others. */
const SELECT_MS = 120
/** How long the last edits may take to go out once the view is closed. */
const CLOSE_MS = 10_000
const REOPEN_MS = 1000

export function RoamDocumentView(props: {
  connection: RoamDocumentsConnection
  at: RoamDocumentAt
  name: string
  /** Comments reach an agent only from a document in a session. */
  mayComment: boolean
  onBack: () => void
}): JSX.Element {
  const connection = untrack(() => props.connection)
  const at = untrack(() => props.at)
  const [ready, setReady] = createSignal(false)
  const [markdown, setMarkdown] = createSignal('')
  const [writable, setWritable] = createSignal(false)
  const [saved, setSaved] = createSignal(true)
  const [ended, setEnded] = createSignal<string>()
  const [mode, setMode] = createSignal<'read' | 'edit'>('read')
  const [cursors, setCursors] = createSignal<readonly PeerCursor[]>([])
  const [commenting, setCommenting] = createSignal(false)
  const [drafts, setDrafts] = createSignal<readonly CommentDraft[]>([])

  // Kept until they are sent; put at their text once the document is there.
  const typed = untrack(() =>
    roamTyped(`document-comments:${at.workspace ?? ''}:${at.document}`, readKeptComments)
  )
  const [said, setSaid] = createSignal(typed.get()?.said ?? '')
  const keep = () => {
    const now = untrack(drafts).map((draft) => ({
      ...draft,
      ...(draft.from === undefined ? {} : { about: text.text.sliceString(draft.from, draft.to) }),
    }))
    const words = untrack(said)
    typed.set(
      now.length > 0 || words
        ? { drafts: now, said: words, ...(request ? { request } : {}) }
        : undefined
    )
  }
  createEffect(
    () => [ready(), drafts(), said()] as const,
    ([open]) => {
      if (open) keep()
    }
  )

  createNoticeToast(ended, { key: 'roam-document-ended', tone: 'warning', persistent: true })

  const text = new SharedText({ push: (edit) => connection.call('documents.push', edit) })
  let mirror: MirrorHandle | undefined
  let selection: Readonly<{ anchor: number; head: number }> | undefined
  let selectTimer: ReturnType<typeof setTimeout> | undefined
  let reopenTimer: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined
  let over = false
  let left: ((lost?: boolean) => void) | undefined
  /** The comments last sent and the id they went under. */
  let request: Readonly<{ id: string; drafts: string }> | undefined

  const sayWhere = () => {
    if (selectTimer !== undefined || !selection) return
    selectTimer = setTimeout(() => {
      selectTimer = undefined
      const where = text.at
      // While an edit is on its way a position has no meaning to the others; the answer calls again.
      if (!where || !selection || over) return
      const { anchor, head } = selection
      selection = undefined
      // Only a cursor: the next move sends the next one.
      connection.call('documents.select', { ...where, anchor, head }).catch(() => undefined)
    }, SELECT_MS)
  }

  text.listen({
    changes: (changes) => {
      mirror?.applyRemoteChanges(changes)
      setDrafts((last) => mapDrafts(last, changes))
    },
    cursors: (next) => {
      setCursors(next)
      mirror?.setPeerCursors(next)
    },
    changed: () => {
      setMarkdown(text.text.toString())
      setWritable(text.writable)
      setSaved(text.saved)
      if (text.saved) left?.()
      if (text.at) sayWhere()
    },
    refused: (reason) =>
      notifyError(documentProblem('Your last edit was not kept', { code: reason }), {
        key: 'roam-document-edit',
      }),
  })

  const open = () => {
    stop = connection.watch('documents.open', at, {
      onEvent: (event) => {
        text.receive(event)
        if (event.kind !== 'opened') return
        const kept = untrack(ready) ? undefined : typed.get()
        if (kept) {
          request = kept.request
          setDrafts(placeKept(kept.drafts, text.text.toString()))
          setCommenting(true)
        }
        setReady(true)
      },
      onEnd: (error) => {
        if (over) return left?.(error !== undefined)
        stop = undefined
        if (error?.code === 'unsupported') {
          setEnded('This version of Pi Roam cannot open documents here.')
          return
        }
        if (!error || endedForGood(error)) {
          setWritable(false)
          setCursors([])
          mirror?.setPeerCursors([])
          mirror?.setEditable(false)
          setEnded(
            text.saved
              ? 'This document was deleted or is no longer shared with you.'
              : 'This document was deleted or is no longer shared with you. Your last edits were not saved.'
          )
          return
        }
        // Everything typed here is kept and goes on top of the text as it is then.
        reopenTimer = setTimeout(open, REOPEN_MS)
      },
    })
  }
  open()

  onCleanup(() => {
    const unsaved = text.open && !ended()
    over = true
    clearTimeout(selectTimer)
    clearTimeout(reopenTimer)
    const leave = async () => {
      const late = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), CLOSE_MS))
      // A stopped watch takes what Roam has not stored with it, so the end is waited for.
      const stored = new Promise<'late' | undefined>((resolve) => {
        left = (lost) => resolve(lost ? 'late' : undefined)
      })
      const out = await Promise.race([text.settled(), late])
      const session = text.at?.session
      if (session) await connection.call('documents.close', { session }).catch(() => undefined)
      if (out === 'late' || (!text.saved && (await Promise.race([stored, late])) === 'late'))
        notifyWarning('The last edits to a document may not be saved.', {
          key: 'roam-document-close',
        })
      stop?.()
      text.stop()
    }
    if (unsaved) void leave()
    else {
      stop?.()
      text.stop()
    }
  })

  const attach = async (parent: HTMLElement) => {
    const editor = await loadMirror().catch(() => undefined)
    // Read again, or closed, while the editor was loading.
    if (over || !parent.isConnected) return
    if (!editor) {
      setMode('read')
      notifyError('The editor did not open. Try again.', { key: 'roam-document-editor' })
      return
    }
    mirror = editor.createMirror({
      parent,
      initialText: text.text.toString(),
      editable: untrack(writable),
      filename: 'document.md',
      label: `${untrack(() => props.name)}, Markdown`,
      lineNumbers: false,
      lineWrapping: true,
      onDocChanged: () => undefined,
      // Every edit goes out as it is made; there is nothing left to save.
      onSave: () => undefined,
      onLocalChanges: (changes) => {
        setDrafts((last) => mapDrafts(last, changes))
        text.edit(changes)
      },
      onSelect: (anchor, head) => {
        selection = { anchor, head }
        setSelected({ from: Math.min(anchor, head), to: Math.max(anchor, head) })
        sayWhere()
      },
    })
    mirror.setPeerCursors(untrack(cursors))
  }
  const [selected, setSelected] = createSignal({ from: 0, to: 0 })
  createEffect(writable, (value) => mirror?.setEditable(value))

  const selectedRange = () => {
    const { from, to } = selected()
    if (mode() !== 'edit' || from === to) return undefined
    const quote = text.text.sliceString(from, to)
    return quote.trim() ? { from, to, quote: quoteOf(quote) } : undefined
  }

  return (
    <section
      class="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label={props.name}
      data-roam-document=""
    >
      <header class="flex min-w-0 flex-wrap items-center justify-end gap-1 border-b px-2 py-1.5">
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          class="shrink-0"
          tooltip="All documents"
          aria-label="All documents"
          onClick={() => props.onBack()}
        >
          <ArrowLeft aria-hidden="true" />
        </ActionButton>
        <h2 class="m-0 min-w-0 flex-1 basis-40 truncate text-sm font-medium" title={props.name}>
          {props.name}
        </h2>
        <Show when={ready()}>
          <span
            class="shrink-0 px-1 text-xs text-muted-foreground"
            role="status"
            data-roam-document-status=""
          >
            {ended()
              ? 'No longer shared'
              : !saved()
                ? 'Saving…'
                : writable()
                  ? 'Saved'
                  : 'View only'}
          </span>
        </Show>
        <Show when={ready()}>
          <ToggleGroup
            aria-label="View"
            size="sm"
            class="shrink-0"
            value={mode()}
            onChange={(value: string | null) => {
              if (value !== 'read' && value !== 'edit') return
              setSelected({ from: 0, to: 0 })
              setMode(value)
            }}
          >
            <ToggleGroupItem value="read">Read</ToggleGroupItem>
            <ToggleGroupItem value="edit">{writable() ? 'Edit' : 'Source'}</ToggleGroupItem>
          </ToggleGroup>
          <Show when={props.mayComment && writable() && markdown()}>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              class="shrink-0"
              tooltip="Comment to the agent"
              aria-label="Comment to the agent"
              aria-expanded={commenting() ? 'true' : 'false'}
              onClick={() => setCommenting((shown) => !shown)}
            >
              <MessageSquarePlus aria-hidden="true" />
            </ActionButton>
          </Show>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            class="shrink-0"
            tooltip="Download as Markdown"
            aria-label="Download as Markdown"
            onClick={() => downloadMarkdown(props.name, text.text.toString())}
          >
            <Download aria-hidden="true" />
          </ActionButton>
        </Show>
      </header>
      <Show
        when={ready()}
        fallback={
          <div class="p-4">
            <Show when={!ended()} fallback={<EmptyDescription>{ended()}</EmptyDescription>}>
              <LoadingSkeleton label="Opening the document" count={5} />
            </Show>
          </div>
        }
      >
        <Show
          when={mode() === 'edit'}
          fallback={
            <div class="min-h-0 flex-1 overflow-y-auto p-4" data-roam-document-rendered="">
              <Show
                when={markdown().trim()}
                fallback={
                  <EmptyDescription>
                    {writable() ? 'Nothing here yet. Choose Edit to write.' : 'Nothing here yet.'}
                  </EmptyDescription>
                }
              >
                <MessageText text={markdown()} />
              </Show>
            </div>
          }
        >
          <EditorSurface
            attach={(element) => void attach(element)}
            detach={() => {
              mirror?.destroy()
              mirror = undefined
            }}
          />
        </Show>
      </Show>
      <Show when={commenting() && ready() && writable()}>
        <CommentPanel
          drafts={drafts()}
          said={said()}
          onSay={setSaid}
          quote={selectedRange()?.quote}
          onAdd={(words) =>
            setDrafts((last) => [
              ...last,
              { id: crypto.randomUUID(), text: words, ...selectedRange() },
            ])
          }
          onRemove={(id) => setDrafts((last) => last.filter((draft) => draft.id !== id))}
          send={async () => {
            for (let tries = 0; ; tries += 1) {
              await text.settled()
              const where = text.at
              if (!where) continue
              const sending = untrack(drafts)
              // The same id for every try, by hand too, so the agent never gets a comment twice.
              const which = sending.map(({ id }) => id).join(' ')
              if (request?.drafts !== which) request = { id: crypto.randomUUID(), drafts: which }
              keep()
              try {
                await connection.call('documents.comment', {
                  ...where,
                  requestId: request.id,
                  comments: sending.map((draft) => toComment(draft, text.text.length)),
                })
                const sent = new Set(sending.map(({ id }) => id))
                setDrafts((last) => last.filter(({ id }) => !sent.has(id)))
                return true
              } catch (error) {
                // Someone typed in between: the comments are placed again in the newer text.
                if (isStale(error) && tries < 5) {
                  await new Promise((resolve) => setTimeout(resolve, 100))
                  continue
                }
                notifyError(documentProblem('Your comments were not sent', error), {
                  key: 'roam-document-comment',
                })
                return false
              }
            }
          }}
          onSent={() => setCommenting(false)}
        />
      </Show>
    </section>
  )
}

function EditorSurface(props: {
  attach: (element: HTMLElement) => void
  detach: () => void
}): JSX.Element {
  const { attach, detach } = untrack(() => ({ attach: props.attach, detach: props.detach }))
  onCleanup(detach)
  return <div class="min-h-0 flex-1 overflow-hidden" ref={attach} data-roam-document-editor="" />
}

/** Comments are collected here and sent together, so the agent starts once for all of them. */
function CommentPanel(props: {
  drafts: readonly CommentDraft[]
  /** The comment being written. */
  said: string
  onSay: (text: string) => void
  /** The selected text the next comment is about; none for the whole document. */
  quote: string | undefined
  onAdd: (text: string) => void
  onRemove: (id: string) => void
  send: () => Promise<boolean>
  onSent: () => void
}): JSX.Element {
  const [sending, setSending] = createSignal(false)
  const full = () => props.drafts.length >= ROAM_COMMENTS_MAX
  const count = () => props.drafts.length + (props.said.trim() && !full() ? 1 : 0)
  const add = () => {
    const text = props.said.trim()
    if (!text || full()) return
    props.onAdd(text)
    props.onSay('')
  }
  let panel: HTMLElement | undefined
  return (
    <div
      ref={(element) => {
        panel = element
      }}
      class="flex max-h-1/2 min-h-0 flex-col gap-2 border-t p-3"
      data-roam-document-comments=""
    >
      <Show when={props.drafts.length > 0}>
        <ul class="m-0 flex min-h-0 list-none flex-col gap-2 overflow-y-auto p-0">
          <For each={props.drafts} keyed={(draft) => draft.id}>
            {(draft) => (
              <li class="flex min-w-0 items-start gap-1">
                <div class="min-w-0 flex-1">
                  <p class="m-0 truncate text-xs text-muted-foreground" title={draft().quote}>
                    {draft().quote === undefined
                      ? 'Whole document'
                      : `“${draft().quote}”${draft().from === undefined ? ' (deleted)' : ''}`}
                  </p>
                  <p class="m-0 text-sm wrap-anywhere whitespace-pre-wrap">{draft().text}</p>
                </div>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  class="shrink-0"
                  tooltip="Remove comment"
                  aria-label={`Remove comment: ${draft().text.slice(0, 80)}`}
                  disabled={sending()}
                  onClick={() => props.onRemove(draft().id)}
                >
                  <X aria-hidden="true" />
                </ActionButton>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <p
        class={{ 'm-0 text-xs text-muted-foreground': true, truncate: Boolean(props.quote) }}
        title={props.quote || undefined}
        data-roam-comment-about=""
      >
        {props.quote
          ? `About “${props.quote}”`
          : 'About the whole document. Select text in Edit to comment on it.'}
      </p>
      <Textarea
        aria-label="Comment"
        placeholder="Tell the agent what to change"
        rows={2}
        maxlength={ROAM_COMMENT_MAX}
        value={props.said}
        disabled={sending() || full()}
        onInput={(event) => props.onSay(event.currentTarget.value)}
      />
      <div class="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!props.said.trim() || sending() || full()}
          onClick={() => {
            add()
            typeOn(panel)
          }}
        >
          Add another
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={count() === 0 || sending()}
          onClick={async () => {
            add()
            setSending(true)
            const sent = await props.send()
            setSending(false)
            if (sent) props.onSent()
          }}
        >
          {count() > 1 ? `Send ${count()} comments` : 'Send comment'}
        </Button>
      </div>
    </div>
  )
}
