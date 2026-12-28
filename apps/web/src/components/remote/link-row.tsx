import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Link } from '@tanstack/solid-router'
import { ChevronRight, ExternalLink } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { itemVariants } from '@adea-ai/ui/components/ui/item'

/** A one-line row that opens a page: what it is, what it holds now, and the way in. */
export function LinkRow(props: {
  /** A page of Octy, opened in place. */
  to?: string
  /** That page's query. */
  search?: Readonly<Record<string, string>>
  /** Anything else on this site, such as an account page, loaded as a document. */
  href?: string
  /** Opens another site in its own tab. */
  external?: boolean
  icon?: JSX.Element
  title: string
  description?: string | undefined
  trailing?: JSX.Element
  danger?: boolean
}) {
  const body = () => (
    <>
      <Show when={props.icon}>
        {(icon) => (
          <span class="flex size-8 shrink-0 @max-[18rem]:size-5 items-center justify-center [&_svg]:size-4">
            {icon()}
          </span>
        )}
      </Show>
      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* Large text has no room for a name on one line, so there it wraps rather than being cut. */}
        <span class="truncate font-medium @max-[18rem]:wrap-anywhere @max-[18rem]:whitespace-normal">
          {props.title}
        </span>
        <Show when={props.description}>
          <span class="text-muted-foreground truncate text-xs @max-[18rem]:wrap-anywhere @max-[18rem]:whitespace-normal">
            {props.description}
          </span>
        </Show>
      </span>
      <Show when={props.trailing}>
        {(trailing) => (
          // Large text leaves no room beside the name, so the state goes below it.
          <span class="flex shrink-0 items-center gap-2 @max-[18rem]:order-last @max-[18rem]:basis-full">
            {trailing()}
          </span>
        )}
      </Show>
      <Show
        when={props.external}
        fallback={<ChevronRight class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />}
      >
        <ExternalLink class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </Show>
    </>
  )
  const rowClass = () =>
    cn(
      itemVariants({ variant: 'outline', size: 'lg' }),
      'hover:bg-surface-hover @max-[18rem]:flex-wrap',
      {
        'text-destructive': props.danger === true,
      }
    )
  return (
    <li>
      <Show
        when={props.to}
        fallback={
          <a
            href={props.href}
            class={rowClass()}
            {...(props.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          >
            {body()}
          </a>
        }
      >
        {(to) => (
          <Link to={to()} {...(props.search ? { search: props.search } : {})} class={rowClass()}>
            {body()}
          </Link>
        )}
      </Show>
    </li>
  )
}

/** The list `LinkRow`s sit in. */
export function LinkList(props: { label: string; children: JSX.Element }) {
  return (
    <ul aria-label={props.label} class="@container flex flex-col gap-2">
      {props.children}
    </ul>
  )
}
