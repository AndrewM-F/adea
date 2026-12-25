// Draws an app's `kanban.card` component tree (app-sdk component-tree.ts) with ADEA's own
// components. The tree is data the app gave and the registry already checked: this only maps each
// catalog node to a component, reads the fields the tree names and runs the actions the board
// offers. Nothing in it runs app code.
import type { ComponentNode, ComponentValue, KanbanCardField } from '@adea-ai/app-sdk/define'
import { Avatar, AvatarFallback, initialsFrom } from '@adea-ai/ui/components/ui/avatar'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { BoardCardTrigger } from '@adea-ai/ui/components/ui/board'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Separator } from '@adea-ai/ui/components/ui/separator'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Dynamic, type JSX } from '@solidjs/web'
import { For, Match, Show, Switch } from 'solid-js'

import type { BadgeTone } from './task-presentation'

/** What a card tree can read and do for one task. */
export type KanbanCardContext = Readonly<{
  /** A field's words, or '' when the task has none. */
  field: (name: KanbanCardField) => string
  /** The task's objective, drawn as the board draws it (private content resolved). */
  objective: () => JSX.Element
  /** ADEA's own badge for `priority` and `kind`: its colour and icon. */
  badge: (name: 'priority' | 'kind') => Readonly<{ variant: BadgeTone; icon: JSX.Element }>
  /** Whether `start` applies (the task is still planned). */
  canStart: () => boolean
  open: () => void
  start: (event: MouseEvent) => void
}>

const GAPS = { 1: 'gap-1', 2: 'gap-2', 3: 'gap-3' } as const
const ALIGN = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  between: 'items-center justify-between',
} as const
const LINES = { 1: 'line-clamp-1', 2: 'line-clamp-2', 3: 'line-clamp-3' } as const

export function KanbanCardTree(props: {
  /** The app whose tree it is. */
  app: string
  taskId: string
  tree: ComponentNode
  card: KanbanCardContext
}) {
  return (
    <div data-card-app={props.app} data-task-card={props.taskId} class="grid min-w-0 gap-1.5">
      <CardNode node={props.tree} card={props.card} />
    </div>
  )
}

/** A text node's content: the objective as the board draws it, else the words. */
function textOf(value: ComponentValue, card: KanbanCardContext): JSX.Element {
  return typeof value !== 'string' && value.field === 'objective'
    ? card.objective()
    : words(value, card)
}

function words(value: ComponentValue, card: KanbanCardContext): string {
  return typeof value === 'string' ? value : card.field(value.field)
}

function CardNode(props: { node: ComponentNode; card: KanbanCardContext }): JSX.Element {
  const shown = () => {
    const node = props.node
    return !('when' in node) || node.when === undefined || props.card.field(node.when) !== ''
  }
  return (
    <Show when={shown()}>
      <Switch>
        <Match when={props.node.type === 'stack' && props.node}>
          {(node) => (
            <div
              data-card-tree="stack"
              class={`flex min-w-0 ${node().direction === 'row' ? 'flex-row flex-wrap' : 'flex-col'} ${GAPS[node().gap ?? 2]} ${node().align ? ALIGN[node().align!] : ''}`}
            >
              <For each={node().children}>
                {(child) => <CardNode node={child} card={props.card} />}
              </For>
            </div>
          )}
        </Match>
        <Match when={props.node.type === 'title'}>
          <BoardCardTrigger aria-haspopup="dialog" onClick={() => props.card.open()}>
            {props.card.field('title')}
          </BoardCardTrigger>
        </Match>
        <Match when={props.node.type === 'text' && props.node}>
          {(node) => (
            <div class={`min-w-0 wrap-anywhere ${node().lines ? LINES[node().lines!] : ''}`}>
              <Text as="span" variant={node().variant ?? 'body'} tone={node().tone ?? 'inherit'}>
                {textOf(node().value, props.card)}
              </Text>
            </div>
          )}
        </Match>
        <Match when={props.node.type === 'badge' && props.node}>
          {(node) => {
            const own = () => {
              const value = node().value
              return typeof value !== 'string' &&
                (value.field === 'priority' || value.field === 'kind')
                ? props.card.badge(value.field)
                : undefined
            }
            return (
              <Badge variant={own()?.variant ?? node().variant ?? 'subtle'} class="max-w-full">
                {own()?.icon}
                <span class="min-w-0 truncate" title={words(node().value, props.card)}>
                  {words(node().value, props.card)}
                </span>
              </Badge>
            )
          }}
        </Match>
        <Match when={props.node.type === 'avatar' && props.node}>
          {(node) => (
            <span class="inline-flex min-w-0 items-center gap-1.5">
              <Avatar size="xs">
                <AvatarFallback content={initialsFrom(words(node().value, props.card))} />
              </Avatar>
              <span class="min-w-0 truncate">
                <Text variant="caption">{words(node().value, props.card)}</Text>
              </span>
            </span>
          )}
        </Match>
        <Match when={props.node.type === 'button' && props.node}>
          {(node) => (
            <Show when={node().action === 'open' || props.card.canStart()}>
              <Button
                type="button"
                variant={node().action === 'start' ? 'default' : 'outline'}
                size="xs"
                class="relative max-w-full"
                onClick={(event) =>
                  node().action === 'start' ? props.card.start(event) : props.card.open()
                }
              >
                <span class="min-w-0 truncate">{node().label}</span>
              </Button>
            </Show>
          )}
        </Match>
        <Match when={props.node.type === 'divider'}>
          <Separator />
        </Match>
      </Switch>
    </Show>
  )
}

/** The icon element for a priority or kind badge. */
export function badgeIcon(icon: Parameters<typeof Dynamic>[0]['component']): JSX.Element {
  return <Dynamic component={icon} aria-hidden="true" />
}
