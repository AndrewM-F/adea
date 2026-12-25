import { createEffect, Show } from 'solid-js'
import { Link } from '@tanstack/solid-router'
import { ChevronDown, ChevronLeft, LayoutGrid, Menu } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'

import { dropped, land } from '@adea-ai/workspace-ui/roam/keep-place'

import { isPlainClick, useRemoteBack } from '../../../lib/remote-back'
import type { RemotePageChrome } from './remote-shell-context'

/** With large text a button outgrows a finger: narrower, it leaves the title its room. */
const NARROW_BUTTON = '@max-[18rem]:w-7 @max-[18rem]:min-w-7 @max-[18rem]:before:hidden'

/**
 * The bar above every page: conversations (or the way back) at the start, the page's title in the
 * middle, Connections and the account at the end. A wide window lists conversations in its rail, so
 * the bar there leaves that button out. With large text the title gets the room its two sides would
 * share, instead of staying centred at one letter.
 */
export function RemoteTopBar(props: {
  page: RemotePageChrome | undefined
  accountName: string
  onOpenConversations: () => void
}) {
  const goBack = useRemoteBack()
  let title: HTMLHeadingElement | undefined
  let opened = false
  createEffect(
    () => props.page,
    (page) => {
      if (!page) return
      // The link that led here went with its page: a keyboard goes on from the new page's name.
      if (opened)
        queueMicrotask(() => {
          if (title && dropped()) land(title)
        })
      opened = true
    }
  )
  return (
    <header
      class={cn('bg-background/95 @container sticky top-0 z-10 pt-safe backdrop-blur', {
        'max-md:hidden': props.page?.immersive,
      })}
    >
      <div class="border-border flex h-14 items-center gap-2 px-3 @max-[18rem]:gap-1 @max-[18rem]:px-1 md:border-b">
        <div class="flex flex-1 items-center @max-[18rem]:flex-none">
          <Show
            when={props.page?.back}
            fallback={
              <ActionButton
                variant="ghost"
                size="icon-sm"
                touchTarget="comfortable"
                class={cn('lg:hidden', NARROW_BUTTON)}
                aria-label="Conversations"
                aria-haspopup="dialog"
                tooltip="Conversations"
                onClick={() => props.onOpenConversations()}
              >
                <Menu aria-hidden="true" />
              </ActionButton>
            }
          >
            {(back) => (
              <ActionButton
                as={Link}
                to={back()}
                variant="ghost"
                size="icon-sm"
                touchTarget="comfortable"
                class={NARROW_BUTTON}
                aria-label="Back"
                onClick={(event: MouseEvent) => {
                  if (!isPlainClick(event)) return
                  event.preventDefault()
                  goBack(back())
                }}
                tooltip="Back"
              >
                <ChevronLeft aria-hidden="true" />
              </ActionButton>
            )}
          </Show>
        </div>
        <h1
          ref={(element) => {
            title = element
          }}
          class="min-w-0 truncate text-center text-base font-semibold @max-[18rem]:flex-1 @max-[18rem]:text-start @max-[18rem]:text-sm"
        >
          <Show when={props.page?.titleAction} fallback={props.page?.title}>
            {(titleAction) => (
              <Button
                variant="ghost"
                size="md"
                touchTarget="comfortable"
                class="max-w-full"
                onClick={() => titleAction()()}
              >
                <span class="truncate">{props.page?.title}</span>
                <ChevronDown aria-hidden="true" />
              </Button>
            )}
          </Show>
        </h1>
        <div
          class={cn('flex flex-1 items-center justify-end @max-[18rem]:flex-none', {
            'max-md:invisible @max-[18rem]:hidden': !!props.page?.back,
          })}
        >
          <ActionButton
            as={Link}
            to="/connections"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            class={NARROW_BUTTON}
            aria-label="Connections"
            tooltip="Connections"
          >
            <LayoutGrid aria-hidden="true" />
          </ActionButton>
          <ActionButton
            as={Link}
            to="/settings"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
            class={NARROW_BUTTON}
            aria-label="Account and settings"
            tooltip="Account and settings"
          >
            <Avatar size="sm" aria-hidden="true">
              <AvatarFallback name={props.accountName} />
            </Avatar>
          </ActionButton>
        </div>
      </div>
    </header>
  )
}
