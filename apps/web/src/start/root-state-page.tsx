import { onSettled } from 'solid-js'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'
import { Heading } from '@adea-ai/ui/components/ui/typography'

/** The router-level fallbacks share the entry surfaces' standard treatment —
 * the centred auth-shell panel with the app eyebrow, the display headline and
 * the inline link action — instead of bare unstyled document flow. */
export function RootStatePage(props: {
  focusOnShow?: boolean
  /** Runs once when the browser is back online, for a page that only the lost connection caused. */
  onReconnect?: () => void
  eyebrow: string
  title: string
  detail: string
  actionLabel: string
}) {
  let title: HTMLHeadingElement | undefined
  onSettled(() => {
    if (props.focusOnShow) title?.focus()
    const reconnect = props.onReconnect
    if (!reconnect) return
    window.addEventListener('online', reconnect, { once: true })
    return () => window.removeEventListener('online', reconnect)
  })
  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="root-state-title">
        <p class="auth-eyebrow">{props.eyebrow}</p>
        <Heading
          as="h1"
          size="display"
          data-auth-title
          id="root-state-title"
          aria-describedby="root-state-detail"
          tabindex={props.focusOnShow ? -1 : undefined}
          ref={(element) => (title = element)}
        >
          {props.title}
        </Heading>
        <p class="auth-introduction" id="root-state-detail">
          {props.detail}
        </p>
        <TextLink href="/">{props.actionLabel}</TextLink>
      </section>
    </main>
  )
}
