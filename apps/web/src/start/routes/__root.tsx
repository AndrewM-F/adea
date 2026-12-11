import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/solid-router'
import type { JSX } from '@solidjs/web'
import { appearanceThemeScript } from '@adea-ai/app-framework/appearance-preferences'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { restoreNativeHistoryScript } from '../../lib/native-history'
import { PRODUCT } from '../../lib/product'
import { THEME_STYLESHEETS } from '../../lib/theme-stylesheets'
import '../globals.css'
// The self-hosted faces load from JS, not from globals.css: Tailwind's PostCSS
// compiler re-parses the inlined import chain without source files, so Vite
// could not rebase the packages' relative `./files/*.woff2` URLs and no font
// file was emitted. Imported here, Vite inlines and rebases them itself.
import '@adea-ai/ui/fonts.css'

/**
 * The workspace search contract. Values keep their URLSearchParams string
 * semantics (see `search-codec.mjs`); unknown keys pass through untouched so
 * deep links survive a view or scene switch.
 */
export type WorkspaceSearch = {
  app?: 'home' | 'kanban' | 'source-control' | 'usage' | 'library'
  channel?: string
  characterDesigner?: string
  character?: string
  /** Development-only ChatView visual fixture selector (#536 evidence lane). */
  chatE2e?: string
  chatState?: string
  /**
   * Legacy account-directory links. The frame normalizes these into the
   * existing Chat Agents or Conversations surface, then removes the key.
   */
  directory?: 'agents' | 'inbox'
  /** Dev View deep links: deterministic project/session selection. */
  devProject?: string
  devSession?: string
  message?: string
  roomDesigner?: string
  scene?: 'home' | 'work'
  spawn?: string
  task?: string
  thread?: string
  view?: 'agent' | 'dev' | 'virtual'
  workspace?: string
}

/** The router-level fallbacks share the entry surfaces' standard treatment —
 * the centred auth-shell panel with the app eyebrow, the display headline and
 * the inline link action — instead of bare unstyled document flow. */
function RootStatePage(props: {
  alert?: boolean
  eyebrow: string
  title: string
  detail: string
  actionLabel: string
}) {
  return (
    <main class="auth-shell">
      <section
        class="auth-panel"
        role={props.alert ? 'alert' : undefined}
        aria-labelledby="root-state-title"
      >
        <p class="auth-eyebrow">{props.eyebrow}</p>
        <Heading as="h1" size="display" data-auth-title id="root-state-title">
          {props.title}
        </Heading>
        <p class="auth-introduction">{props.detail}</p>
        <TextLink href="/">{props.actionLabel}</TextLink>
      </section>
    </main>
  )
}

export const Route = createRootRoute({
  validateSearch: (search: Record<string, unknown>): WorkspaceSearch => search as WorkspaceSearch,
  head: () => ({
    // icon.svg is the brand favicon.svg: it switches between the white and black Octy icons
    // on prefers-color-scheme. Browsers without SVG favicons (Safari) use the light .ico.
    links: [
      { rel: 'icon', href: '/favicon.ico', sizes: '32x32' },
      { rel: 'icon', type: 'image/svg+xml', href: '/icon.svg' },
      { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
    ],
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
      { title: PRODUCT.name },
      { name: 'description', content: PRODUCT.description },
      { name: 'robots', content: 'noindex, nofollow, noarchive' },
      // The theme-color pair is written in Document: the router keeps one meta per name.
    ],
    // The no-flash theme script. A route head script, not a child of Document's <head>: the
    // router emits head scripts after the route's stylesheet links, so the script runs once the
    // boot stylesheet has loaded and appends the stored theme's own sheet after it. There its
    // [data-theme] rules win over theme.css at equal specificity, and, appended while the body
    // has not started, its blocking="render" holds the first frame until the palette arrives.
    // From <body> the link could not block rendering and the first frames showed the default
    // palette; as a child of Document's <head> it ran before the boot stylesheet and lost to it.
    scripts: [{ children: appearanceThemeScript(THEME_STYLESHEETS) }],
  }),
  component: () => <Outlet />,
  shellComponent: Document,
  notFoundComponent: () => (
    <RootStatePage
      eyebrow={PRODUCT.name}
      title="Page not found"
      detail="This page doesn’t exist."
      actionLabel={`Open ${PRODUCT.name}`}
    />
  ),
  // The error page below says nothing about the cause, and the router only warns "Error in route
  // match". Log the error itself so the desktop log (which forwards the console) carries it.
  onCatch: (error) =>
    console.error(`[route] Unable to open the app: ${error?.stack ?? String(error)}`),
  errorComponent: () => (
    <RootStatePage
      alert
      eyebrow={PRODUCT.name}
      title={`Unable to open ${PRODUCT.name}`}
      detail={`${PRODUCT.name} couldn't open. Reload to try again.`}
      actionLabel="Try again"
    />
  ),
})

function Document(props: { children: JSX.Element }) {
  return (
    <html lang="en">
      <head>
        {/* Also renders Solid's hydration bookkeeping, without which the client cannot hydrate. */}
        <HeadContent />
        {/* Not route head meta: the router de-duplicates metas by name, which
            dropped the light variant. */}
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#11161d" />
        <script
          // Router hydration normalization restores the server-side URL and
          // drops the boot-time fragment (hashes never reach the server). The
          // desktop-auth complete page consumes that fragment post-hydration,
          // so it must be captured here, at first script execution.
          innerHTML={`window.__ADEA_INITIAL_HASH__ ??= window.location.hash`}
        />
        {/* Must run before the router wraps history (see native-history.ts). */}
        <script innerHTML={restoreNativeHistoryScript} />
      </head>
      <body>
        {props.children}
        <Scripts />
      </body>
    </html>
  )
}
