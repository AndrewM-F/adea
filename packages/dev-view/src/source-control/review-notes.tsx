/*
 * The review-note surfaces of the Source Control diff dock (#395): the diff
 * line with its notes and composer, the note cards, and the pending-review
 * tray. The Send review dialog is its own lazy module. Every rule they show
 * lives in `review-notes-model.ts`.
 */
import { For, Show, createSignal } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Pencil, Send, Trash2, Unlink } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'

import { matchShortcut } from '../shortcuts'
import {
  REVIEW_NOTE_BODY_MAX,
  effectiveAnchor,
  noteStateLabel,
  rangeLabel,
  rangeOfLines,
  type NumberedDiffLine,
  type ReviewNote,
  type ReviewNoteState,
  type ReviewRange,
  type ReviewTarget,
  type ReviewTargetResolution,
} from './review-notes-model'
import { focusOnMount } from '../focus-return'
import type { AttributionFilter, LineAttribution } from './attribution-model'

/** Where focus goes when a note and its buttons are removed: another note, else its surroundings. */
function focusPastNote(from: HTMLElement, id: string): void {
  const pane = from.closest<HTMLElement>('.dev-sc')
  if (!pane) return
  const cards = [...pane.querySelectorAll<HTMLElement>('[data-review-note]')]
  const at = cards.findIndex((card) => card.contains(from))
  // The same note can show in the tray and under its lines; both go.
  const others = (card: HTMLElement) => card.dataset.reviewNote !== id
  const next = cards.slice(at).find(others) ?? cards.slice(0, at).findLast(others)
  const target = next
    ? next.querySelector<HTMLElement>('[data-review-remove]')
    : (pane.querySelector<HTMLElement>('.dev-sc__diff [data-review-add]') ??
      pane.querySelector<HTMLElement>('.dev-sc__section-head button'))
  target?.focus()
}

/** The note composer under the selected lines (or atop the diff for a file note). */
export function ReviewNoteComposer(props: {
  path: string
  range?: ReviewRange
  /** The side line numbers the range may take, for keyboard narrowing. */
  bounds?: Readonly<{ min: number; max: number }>
  onRange?(start: number, end: number): void
  /** The text so far. The pane holds it: the composer is mounted again when its last line moves or
   *  the diff is drawn again. */
  text: string
  onText(text: string): void
  onAdd(body: string): void
  onCancel(): void
}): JSX.Element {
  const add = () => {
    const body = props.text.trim()
    if (body) props.onAdd(body)
  }
  const target = () => `${props.path} ${rangeLabel(props.range).toLowerCase()}`
  return (
    <div class="dev-sc__review-composer" data-review-composer="">
      <div class="dev-sc__review-composer-head">
        <span class="dev-sc__review-where">{rangeLabel(props.range)}</span>
        <Show when={props.range && props.bounds && props.onRange}>
          <Input
            type="number"
            size="sm"
            data-review-line-field=""
            aria-label="First line"
            min={props.bounds!.min}
            max={props.range!.end}
            value={String(props.range!.start)}
            onChange={(event) => {
              const value = Number(event.currentTarget.value)
              if (Number.isSafeInteger(value)) props.onRange!(value, props.range!.end)
            }}
          />
          <Input
            type="number"
            size="sm"
            data-review-line-field=""
            aria-label="Last line"
            min={props.range!.start}
            max={props.bounds!.max}
            value={String(props.range!.end)}
            onChange={(event) => {
              const value = Number(event.currentTarget.value)
              if (Number.isSafeInteger(value)) props.onRange!(props.range!.start, value)
            }}
          />
        </Show>
      </div>
      <Textarea
        rows={3}
        class="w-full"
        ref={focusOnMount}
        maxlength={REVIEW_NOTE_BODY_MAX}
        placeholder="What should the agent change?"
        aria-label={`Review note on ${target()}`}
        value={props.text}
        onInput={(event) => props.onText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            props.onCancel()
          } else if (matchShortcut(event, 'focus.submit')) {
            event.preventDefault()
            add()
          }
        }}
      />
      <div class="dev-sc__review-actions">
        <Button type="button" variant="ghost" size="sm" onClick={() => props.onCancel()}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={props.text.trim().length === 0}
          onClick={add}
        >
          Add note
        </Button>
      </div>
    </div>
  )
}

/** One note: where it is, its state when not current, its text, and its actions. */
export function ReviewNoteCard(props: {
  note: ReviewNote
  state?: ReviewNoteState
  /** The tray names the file; an inline card under its lines does not. */
  showPath?: boolean
  onEdit(body: string): void
  onRemove(): void
  onOpen?(): void
  onDetach?(): void
}): JSX.Element {
  const [editing, setEditing] = createSignal(false)
  const [text, setText] = createSignal('')
  const anchor = () => effectiveAnchor(props.note, props.state)
  const stateLabel = () => (props.state ? noteStateLabel(props.state) : undefined)
  const where = () => `${anchor().path} ${rangeLabel(anchor().range).toLowerCase()}`
  const save = () => {
    const body = text().trim()
    if (!body) return
    props.onEdit(body)
    stopEditing()
  }
  let editButton: HTMLElement | undefined
  /** Closes the field and goes back to the button that opened it. */
  const stopEditing = () => {
    setEditing(false)
    editButton?.focus()
  }
  return (
    <div
      class="dev-sc__review-note"
      data-review-note={props.note.id}
      data-review-state={props.state?.kind ?? 'unchecked'}
    >
      <div class="dev-sc__review-note-head">
        <Show
          when={props.showPath && props.onOpen}
          fallback={
            <span class="dev-sc__review-where">
              {props.showPath ? where() : rangeLabel(anchor().range)}
            </span>
          }
        >
          <Button
            type="button"
            variant="link"
            size="sm"
            class="min-w-0 shrink justify-start"
            title={where()}
            onClick={() => props.onOpen?.()}
          >
            <span class="dev-sc__review-where">{where()}</span>
          </Button>
        </Show>
        <Show when={stateLabel()}>
          {(label) => (
            <Badge
              size="sm"
              variant={props.state?.kind === 'stale' ? 'warning' : 'info'}
              class="max-w-full"
              title={label()}
            >
              <span class="min-w-0 truncate">{label()}</span>
            </Badge>
          )}
        </Show>
        <span class="dev-sc__review-note-tools">
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`Edit note on ${where()}`}
            tooltip="Edit note"
            ref={(element: HTMLElement) => (editButton = element)}
            onClick={() => {
              setText(props.note.body)
              setEditing(true)
            }}
          >
            <Pencil aria-hidden="true" />
          </ActionButton>
          <Show when={props.state?.kind === 'stale' && props.onDetach}>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Keep note on ${anchor().path} as a file note`}
              tooltip="Keep as a file note"
              onClick={() => props.onDetach?.()}
            >
              <Unlink aria-hidden="true" />
            </ActionButton>
          </Show>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`Remove note on ${where()}`}
            tooltip="Remove note"
            data-review-remove=""
            onClick={(event: MouseEvent & { currentTarget: HTMLElement }) => {
              focusPastNote(event.currentTarget, props.note.id)
              props.onRemove()
            }}
          >
            <Trash2 aria-hidden="true" />
          </ActionButton>
        </span>
      </div>
      <Show when={editing()} fallback={<p class="dev-sc__review-body">{props.note.body}</p>}>
        <Textarea
          rows={3}
          class="w-full"
          ref={focusOnMount}
          maxlength={REVIEW_NOTE_BODY_MAX}
          aria-label={`Edit note on ${where()}`}
          value={text()}
          onInput={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              stopEditing()
            } else if (matchShortcut(event, 'focus.submit')) {
              event.preventDefault()
              save()
            }
          }}
        />
        <div class="dev-sc__review-actions">
          <Button type="button" variant="ghost" size="sm" onClick={stopEditing}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={text().trim().length === 0}
            onClick={save}
          >
            Save
          </Button>
        </div>
      </Show>
    </div>
  )
}

function targetKey(target: ReviewTarget): string {
  return `${target.generation}:${target.runtimeSessionId}`
}

/** The pending review: every draft note, where it goes, and Send review. */
export function ReviewTray(props: {
  notes: readonly ReviewNote[]
  states: ReadonlyMap<string, ReviewNoteState>
  resolution: ReviewTargetResolution
  choices: readonly ReviewTarget[]
  sending: boolean
  onChoose(target: ReviewTarget | undefined): void
  onSend(): void
  onEdit(id: string, body: string): void
  onRemove(id: string): void
  onOpen(note: ReviewNote): void
  onDetach(note: ReviewNote): void
}): JSX.Element {
  const ready = () =>
    props.notes.filter((note) => {
      const kind = props.states.get(note.id)?.kind
      return kind === 'current' || kind === 'reanchored'
    }).length
  const chosen = () =>
    props.resolution.kind === 'resolved' ? targetKey(props.resolution.target) : ''
  return (
    <div class="dev-sc__review" aria-label="Pending review">
      <ul class="dev-sc__review-list" aria-label="Review notes">
        <For each={props.notes}>
          {(note) => (
            <li>
              <ReviewNoteCard
                note={note}
                state={props.states.get(note.id)}
                showPath
                onEdit={(body) => props.onEdit(note.id, body)}
                onRemove={() => props.onRemove(note.id)}
                onOpen={() => props.onOpen(note)}
                onDetach={() => props.onDetach(note)}
              />
            </li>
          )}
        </For>
      </ul>
      <div class="dev-sc__review-send">
        <Show
          when={props.choices.length > 1}
          fallback={
            <span class="dev-sc__review-target">
              {props.resolution.kind === 'resolved'
                ? `To ${props.resolution.target.title}`
                : 'No live session on this worktree'}
            </span>
          }
        >
          <NativeSelect
            size="sm"
            wrapperClass="min-w-0 flex-1"
            aria-label="Session to send the review to"
            value={chosen()}
            options={[
              { value: '', label: 'Choose a session' },
              ...props.choices.map((target) => ({
                value: targetKey(target),
                label: target.title,
              })),
            ]}
            onChange={(event) => {
              const value = event.currentTarget.value
              props.onChoose(props.choices.find((target) => targetKey(target) === value))
            }}
          />
        </Show>
        <ActionButton
          type="button"
          variant="default"
          size="sm"
          tooltip={
            props.resolution.kind === 'resolved'
              ? `Review the request, then send it to ${props.resolution.target.title}`
              : props.resolution.kind === 'ambiguous'
                ? 'Choose the session that should revise these changes'
                : 'Start or select a session on this worktree to send the review'
          }
          disabled={props.resolution.kind !== 'resolved' || ready() === 0 || props.sending}
          busy={props.sending}
          busyLabel="Sending review"
          onClick={() => props.onSend()}
        >
          <Send aria-hidden="true" />
          Send review
        </ActionButton>
      </div>
    </div>
  )
}

/** One rendered diff line, then the notes anchored on it and the composer when it opens here. */
export function ReviewDiffLine(props: {
  hunk: number
  line: number
  kind: 'meta' | 'context' | 'add' | 'delete'
  text: string
  marked: boolean
  notes: readonly ReviewNote[] | undefined
  states: ReadonlyMap<string, ReviewNoteState>
  composer: Readonly<{ from: number; to: number }> | undefined
  path: string
  numbered: readonly NumberedDiffLine[]
  draft: string
  onDraft(text: string): void
  onRange(start: number, end: number): void
  onAdd(body: string): void
  onCancel(): void
  onEdit(id: string, body: string): void
  onRemove(id: string): void
  /** The line's recorded origin (#405), for added lines once evidence is read. */
  attribution?: LineAttribution
  sessionTitle?(runtimeSessionId: string): string | undefined
}): JSX.Element {
  const origin = () => {
    const mark = props.attribution
    if (!mark) return undefined
    switch (mark.kind) {
      case 'agent':
        return `Agent (${mark.sessions.map((id) => props.sessionTitle?.(id) ?? 'a session').join(', ')}): `
      case 'human':
        return 'Your edit: '
      default:
        return 'Origin unknown: '
    }
  }
  return (
    <>
      <div
        data-review-line={`${props.hunk}:${props.line}`}
        data-attribution={props.attribution?.kind}
        class={cn(`dev-sc__diff-line--${props.kind}`, {
          'dev-sc__diff-line--marked': props.marked,
        })}
      >
        <Show when={origin()}>{(words) => <span class="visually-hidden">{words()}</span>}</Show>
        {props.text}
      </div>
      <For each={props.notes ?? []}>
        {(note) => (
          <ReviewNoteCard
            note={note}
            state={props.states.get(note.id)}
            onEdit={(body) => props.onEdit(note.id, body)}
            onRemove={() => props.onRemove(note.id)}
          />
        )}
      </For>
      <Show when={props.composer}>
        {(at) => {
          const range = () => rangeOfLines(props.numbered.slice(at().from, at().to + 1))
          const bounds = () => {
            const side = range()?.side
            const numbers = props.numbered
              .map((line) => (side === 'old' ? line.oldLine : line.newLine))
              .filter((value): value is number => value !== undefined)
            return numbers.length > 0
              ? { min: Math.min(...numbers), max: Math.max(...numbers) }
              : undefined
          }
          return (
            <ReviewNoteComposer
              path={props.path}
              range={range()}
              bounds={bounds()}
              onRange={props.onRange}
              text={props.draft}
              onText={props.onDraft}
              onAdd={props.onAdd}
              onCancel={props.onCancel}
            />
          )
        }}
      </Show>
    </>
  )
}

const ATTRIBUTION_FILTERS: readonly { value: AttributionFilter; label: string }[] = [
  { value: 'all', label: 'All lines' },
  { value: 'agent', label: 'Agent lines' },
  { value: 'human', label: 'Your edits' },
  { value: 'unknown', label: 'Unknown origin' },
]

function linesWord(count: number): string {
  return `${count} ${count === 1 ? 'line' : 'lines'}`
}

/** The open diff's origin filter and the sessions it attributes lines to (#405). */
export function AttributionBar(props: {
  filter: AttributionFilter
  sessions: readonly Readonly<{ id: string; title: string; lines: number }>[]
  partial: boolean
  onFilter(filter: AttributionFilter): void
  onOpenSession?(runtimeSessionId: string): void
}): JSX.Element {
  return (
    <div class="dev-sc__attribution" aria-label="Line origin">
      <NativeSelect
        size="sm"
        aria-label="Show lines by origin"
        value={props.filter}
        options={ATTRIBUTION_FILTERS.map((entry) => ({ value: entry.value, label: entry.label }))}
        onChange={(event) => props.onFilter(event.currentTarget.value as AttributionFilter)}
      />
      <For each={props.sessions}>
        {(session) => (
          <Show
            when={props.onOpenSession}
            fallback={
              <span class="dev-sc__attribution-session truncate" title={session.title}>
                {`${session.title} · ${linesWord(session.lines)}`}
              </span>
            }
          >
            <Button
              type="button"
              variant="link"
              size="sm"
              class="max-w-full min-w-0 shrink"
              title={`Open ${session.title}`}
              onClick={() => props.onOpenSession?.(session.id)}
            >
              <span class="truncate">{`${session.title} · ${linesWord(session.lines)}`}</span>
            </Button>
          </Show>
        )}
      </For>
      <Show when={props.partial}>
        <span class="dev-sc__attribution-session">Some session history was not read</span>
      </Show>
    </div>
  )
}
