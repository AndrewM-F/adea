/*
 * One file's diff rows in unified or split layout. Every line that can take a
 * comment has its number as a button, and `annotate` draws what belongs under
 * a line. The caller owns the comments: a pull request's threads and a Roam
 * session's review both use these rows.
 */
import { cn } from '@adea-ai/app-ui/lib/utils'
import { Button } from '@adea-ai/ui/components/ui/button'
import { For, Show, createMemo } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { anchorOf, splitRows, type DiffAnchor, type DiffRow } from '../model/diff'

/** The line's + or -, read out as a word: screen readers skip the bare sign, and the rest is colour. */
export function DiffMarker(props: {
  kind: DiffRow['kind'] | undefined
  cell?: boolean
}): JSX.Element {
  const word = () =>
    props.kind === 'add' ? 'Added' : props.kind === 'delete' ? 'Removed' : undefined
  return (
    <span
      class={cn('dev-scm-diff__marker', {
        'dev-scm-diff__cell--add': props.cell && props.kind === 'add',
        'dev-scm-diff__cell--delete': props.cell && props.kind === 'delete',
      })}
      role={word() ? 'img' : undefined}
      aria-label={word()}
    >
      {props.kind === 'add' ? '+' : props.kind === 'delete' ? '-' : ''}
    </span>
  )
}

function LineNumber(props: {
  row: DiffRow | undefined
  side: 'left' | 'right'
  path: string
  commentable: boolean
  onComment(anchor: DiffAnchor): void
}): JSX.Element {
  const number = () => (props.side === 'left' ? props.row?.oldLine : props.row?.newLine)
  const anchor = () => {
    const row = props.row
    if (!row) return undefined
    const own = anchorOf(row)
    if (own && own.side === props.side) return own
    // Context lines can be commented from either side; GitHub anchors them right.
    if (row.kind === 'context' && row.newLine !== undefined)
      return { side: 'right' as const, line: row.newLine }
    return undefined
  }
  return (
    <span class="dev-scm-diff__num">
      <Show
        when={props.commentable && anchor() && number() !== undefined}
        fallback={<span class="px-1.5 text-2xs">{number()}</span>}
      >
        <Button
          type="button"
          variant="ghost"
          size="2xs"
          data-comment-line={anchor() ? `${anchor()!.side}:${anchor()!.line}` : undefined}
          aria-label={`Comment on ${props.path} ${props.side === 'left' ? 'old ' : ''}line ${number()}`}
          onClick={() => props.onComment(anchor()!)}
        >
          {number()}
        </Button>
      </Show>
    </span>
  )
}

export function DiffLines(props: {
  path: string
  rows: readonly DiffRow[]
  layout: 'unified' | 'split'
  commentable: boolean
  onComment(anchor: DiffAnchor): void
  /** What shows under the line at `anchor`; undefined for a line that cannot hold a comment. */
  annotate(anchor: DiffAnchor | undefined): JSX.Element
}): JSX.Element {
  const split = createMemo(() => (props.layout === 'split' ? splitRows(props.rows) : []))
  return (
    <div
      class={cn('dev-scm-diff', { 'dev-scm-diff--split': props.layout === 'split' })}
      role="group"
      aria-label={`Diff for ${props.path}`}
    >
      <Show
        when={props.layout === 'split'}
        fallback={
          <For each={props.rows}>
            {(row) => (
              <>
                <div
                  class={cn('dev-scm-diff__line', {
                    'dev-scm-diff__line--add': row.kind === 'add',
                    'dev-scm-diff__line--delete': row.kind === 'delete',
                    'dev-scm-diff__line--hunk': row.kind === 'hunk' || row.kind === 'meta',
                  })}
                >
                  <LineNumber
                    row={row}
                    side="left"
                    path={props.path}
                    commentable={props.commentable && row.kind === 'delete'}
                    onComment={props.onComment}
                  />
                  <LineNumber
                    row={row}
                    side="right"
                    path={props.path}
                    commentable={props.commentable && row.kind !== 'delete'}
                    onComment={props.onComment}
                  />
                  <DiffMarker kind={row.kind} />
                  <span class="dev-scm-diff__code">{row.text}</span>
                </div>
                {props.annotate(anchorOf(row))}
              </>
            )}
          </For>
        }
      >
        <For each={split()}>
          {(row) => (
            <Show
              when={row.kind === 'pair' && row}
              fallback={
                <div class="dev-scm-diff__line dev-scm-diff__line--hunk">
                  <span />
                  <span />
                  <span class="dev-scm-diff__code">{(row as { text: string }).text}</span>
                </div>
              }
            >
              {(pair) => (
                <>
                  <div class="dev-scm-diff__line">
                    <LineNumber
                      row={pair().left}
                      side="left"
                      path={props.path}
                      commentable={props.commentable && pair().left?.kind === 'delete'}
                      onComment={props.onComment}
                    />
                    <DiffMarker kind={pair().left?.kind === 'delete' ? 'delete' : undefined} cell />
                    <span
                      class={cn('dev-scm-diff__code', {
                        'dev-scm-diff__cell--delete': pair().left?.kind === 'delete',
                      })}
                    >
                      {pair().left?.text ?? ''}
                    </span>
                    <LineNumber
                      row={pair().right}
                      side="right"
                      path={props.path}
                      commentable={props.commentable && pair().right !== undefined}
                      onComment={props.onComment}
                    />
                    <DiffMarker kind={pair().right?.kind === 'add' ? 'add' : undefined} cell />
                    <span
                      class={cn('dev-scm-diff__code', {
                        'dev-scm-diff__cell--add': pair().right?.kind === 'add',
                      })}
                    >
                      {pair().right?.text ?? ''}
                    </span>
                  </div>
                  {props.annotate(
                    pair().left?.kind === 'delete' ? anchorOf(pair().left!) : undefined
                  )}
                  {props.annotate(pair().right ? anchorOf(pair().right!) : undefined)}
                </>
              )}
            </Show>
          )}
        </For>
      </Show>
    </div>
  )
}
