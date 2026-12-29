import type { AgentSummary } from '@adea-ai/types'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Check, Ellipsis, type LucideIcon } from '@lucide/solid'
import { Dynamic, type JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'

import { agentAvatarSrc } from './agent-avatars'
import { ConversationAvatar } from './conversation-avatar'

export type ConversationHeaderOption = Readonly<{
  id: string
  label: string
  icon: LucideIcon
  active?: boolean
  disabled?: boolean
  onSelect: () => void
}>

/** The options of a conversation that are not used often enough for a button of their own. */
export function ConversationOptions(props: {
  options: readonly ConversationHeaderOption[]
  extra?: JSX.Element
  hasExtra?: boolean
}) {
  return (
    <Show when={props.options.length > 0 || props.hasExtra}>
      <DropdownMenu placement="bottom-end" gutter={4}>
        <DropdownMenuTrigger
          as={ActionButton}
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="More options"
          tooltip="More options"
          tooltipSide="top"
          data-conversation-options=""
        >
          <Ellipsis aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow class="max-h-(--available-height) w-72 overflow-y-auto">
          <For each={props.options} keyed={(option) => option.id}>
            {(option) => (
              <DropdownMenuItem
                data-conversation-option={option().id}
                disabled={option().disabled}
                onSelect={() => option().onSelect()}
              >
                <Dynamic component={option().icon} aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{option().label}</span>
                <Show when={option().active}>
                  <Check class="size-4" aria-hidden="true" />
                </Show>
              </DropdownMenuItem>
            )}
          </For>
          {props.extra}
        </DropdownMenuContent>
      </DropdownMenu>
    </Show>
  )
}

/**
 * The bar over every conversation, whoever it is with: the agent's picture, the conversation's name
 * over who it is with, how the agent is, and its actions. The ones used most have a button, the
 * rest are in the options menu at the end.
 */
export function ConversationHeader(props: {
  /** The agent it is with, or a picture of its own, or a `glyph` when it is not one agent's. */
  agent?: AgentSummary
  avatarSrc?: string
  glyph?: JSX.Element
  title: string
  subtitle?: string
  headingAs?: 'h1' | 'h2'
  status?: JSX.Element
  people?: JSX.Element
  actions?: JSX.Element
  options?: readonly ConversationHeaderOption[]
  extraOptions?: JSX.Element
  hasExtraOptions?: boolean
  /** Rows under the bar, such as a group's roster. */
  children?: JSX.Element
  class?: string
}) {
  return (
    <header
      data-conversation-header=""
      class={cn(
        '@container/conversation-header border-b border-border bg-card px-5 py-1.5',
        props.class
      )}
    >
      <div class="flex min-h-11 min-w-0 items-center gap-3">
        <Show
          when={props.glyph}
          fallback={
            <ConversationAvatar
              kind="agent"
              avatarRef={props.avatarSrc ?? agentAvatarSrc(props.agent)}
            />
          }
        >
          {(glyph) => (
            <span class="grid size-7 shrink-0 place-items-center text-muted-foreground [&_svg]:size-4.5">
              {glyph()}
            </span>
          )}
        </Show>
        <div class="flex min-w-0 flex-1 flex-col">
          <Dynamic
            component={props.headingAs ?? 'h1'}
            class="m-0 truncate text-sm font-semibold tracking-tight"
            title={props.title}
            data-conversation-title=""
          >
            {props.title}
          </Dynamic>
          <Show when={props.subtitle}>
            {(subtitle) => (
              <p class="m-0 truncate text-xs text-muted-foreground" title={subtitle()}>
                {subtitle()}
              </p>
            )}
          </Show>
        </div>
        {props.people}
        {/* In a narrow pane the status is its dot, and its words are for a screen reader. */}
        <div class="contents @max-md/conversation-header:[&_[data-slot=status-chip]>span:last-child]:sr-only">
          {props.status}
        </div>
        <div class="flex shrink-0 items-center gap-1">
          {props.actions}
          <ConversationOptions
            options={props.options ?? []}
            extra={props.extraOptions}
            hasExtra={props.hasExtraOptions}
          />
        </div>
      </div>
      {props.children}
    </header>
  )
}
