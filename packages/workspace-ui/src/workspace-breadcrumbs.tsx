import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from '@adea-ai/ui/components/ui/breadcrumb'
import { Text } from '@adea-ai/ui/components/ui/typography'
import type { NavCrumb } from '@adea-ai/workspace-nav/breadcrumbs'
import { For, Show } from 'solid-js'

/**
 * A crumb as the top bar renders it: the pure crumb plus how its target opens.
 * A crumb without `onSelect` is plain text — never a link that does nothing.
 */
export type WorkspaceBreadcrumb = NavCrumb &
  Readonly<{
    /** Where the crumb's target lives, so the link also opens in a new tab. */
    href?: string
    onSelect?: () => void
  }>

function openCrumb(event: MouseEvent, crumb: WorkspaceBreadcrumb) {
  // Modified and middle clicks keep the browser's own link behaviour.
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  crumb.onSelect?.()
}

function CrumbLabel(props: { crumb: WorkspaceBreadcrumb }) {
  return (
    <>
      <span class="visually-hidden">{`${props.crumb.noun}: `}</span>
      <Show when={props.crumb.label.mono} fallback={props.crumb.label.text}>
        <Text variant="code">{props.crumb.label.text}</Text>
      </Show>
    </>
  )
}

/**
 * The Project › Session path beside the top bar's divider. The workspace is
 * named by the switcher, so it is not a crumb. The last crumb is the current
 * page; earlier crumbs open their default leaf when they have one, and are
 * plain text otherwise.
 */
export function WorkspaceBreadcrumbs(props: { crumbs: readonly WorkspaceBreadcrumb[] }) {
  return (
    <Breadcrumb class="min-w-0">
      <BreadcrumbList class="min-w-0 flex-nowrap justify-start overflow-hidden">
        <For each={props.crumbs}>
          {(crumb, index) => (
            <>
              <Show when={index() > 0}>
                <BreadcrumbSeparator class="inline-flex shrink-0" />
              </Show>
              <BreadcrumbItem
                class="min-w-0 shrink-3 data-[crumb=leaf]:shrink"
                data-crumb={crumb.kind}
              >
                <Show
                  when={crumb.current || !crumb.onSelect}
                  fallback={
                    <BreadcrumbLink
                      class="min-w-0 overflow-hidden"
                      href={crumb.href}
                      onClick={(event) => openCrumb(event, crumb)}
                    >
                      <span class="workspace-topbar__crumb-label">
                        <CrumbLabel crumb={crumb} />
                      </span>
                    </BreadcrumbLink>
                  }
                >
                  <Show
                    when={crumb.current}
                    fallback={
                      <span class="workspace-topbar__crumb-label">
                        <CrumbLabel crumb={crumb} />
                      </span>
                    }
                  >
                    <BreadcrumbLink current class="min-w-0 overflow-hidden">
                      <span class="workspace-topbar__crumb-label">
                        <CrumbLabel crumb={crumb} />
                      </span>
                    </BreadcrumbLink>
                  </Show>
                </Show>
              </BreadcrumbItem>
            </>
          )}
        </For>
      </BreadcrumbList>
    </Breadcrumb>
  )
}
