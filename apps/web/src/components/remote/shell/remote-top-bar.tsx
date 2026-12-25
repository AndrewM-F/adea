import { Show } from 'solid-js'
import { Link } from '@tanstack/solid-router'
import { ChevronDown, ChevronLeft, LayoutGrid, Menu } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'

import type { RemotePageChrome } from './remote-shell-context'

/**
 * The bar above every page: conversations (or the way back) at the start, the page's title in the
 * middle, Connections and the account at the end. A wide window lists conversations in its rail, so
 * the bar there leaves that button out.
 */
export function RemoteTopBar(props: {
  page: RemotePageChrome | undefined
  accountName: string
  onOpenConversations: () => void
}) {
  return (
    <header
      class={cn('bg-background/95 sticky top-0 z-10 pt-safe backdrop-blur', {
        'max-md:hidden': props.page?.immersive,
      })}
    >
      <div class="border-border flex h-14 items-center gap-2 px-3 md:border-b">
        <div class="flex flex-1 items-center">
          <Show
            when={props.page?.back}
            fallback={
              <ActionButton
                variant="ghost"
                size="icon-sm"
                touchTarget="comfortable"
                class="lg:hidden"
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
                aria-label="Back"
                tooltip="Back"
              >
                <ChevronLeft aria-hidden="true" />
              </ActionButton>
            )}
          </Show>
        </div>
        <h1 class="min-w-0 truncate text-center text-base font-semibold">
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
          class={cn('flex flex-1 items-center justify-end', {
            'max-md:invisible': !!props.page?.back,
          })}
        >
          <ActionButton
            as={Link}
            to="/connections"
            variant="ghost"
            size="icon-sm"
            touchTarget="comfortable"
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
            aria-label="Account and settings"
            tooltip="Account and settings"
          >
            <Avatar size="sm">
              <AvatarFallback name={props.accountName} />
            </Avatar>
          </ActionButton>
        </div>
      </div>
    </header>
  )
}
