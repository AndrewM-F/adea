import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/solid-router'
import type { JSX } from '@solidjs/web'
import { ThemeScript } from '@adea-ai/app-framework/appearance-host'
import { RootStatePage } from '../root-state-page'
import { desktopColorSchemeScript } from '../../lib/desktop-color-scheme-script'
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
  /** The Pi Roam view shown beside its session: `<session>` or `<session>/<thing>`. */
  roam?: string
  roomDesigner?: string
  scene?: 'home' | 'work'
  spawn?: string
  task?: string
  thread?: string
  view?: 'agent' | 'dev' | 'virtual'
  workspace?: string
}

export const Route = createRootRoute({
  validateSearch: (search: Record<string, unknown>): WorkspaceSearch => search as WorkspaceSearch,
  head: ({ matches }) => ({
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
      // An address no route has matches the root alone, which then shows "Page not found".
      { title: matches.length === 1 ? `Page not found | ${PRODUCT.name}` : PRODUCT.name },
      { name: 'description', content: PRODUCT.description },
      { name: 'robots', content: 'noindex, nofollow, noarchive' },
      // The theme-color pair is written in Document: the router keeps one meta per name.
    ],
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
  errorComponent: () => {
    // Without a network, a page nobody opened here before has no files to open from.
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false
    return (
      <RootStatePage
        focusOnShow
        // The page takes the whole window, so work must not wait there once the network is back.
        onReconnect={offline ? () => window.location.reload() : undefined}
        eyebrow={PRODUCT.name}
        title={offline ? "You're offline" : `Unable to open ${PRODUCT.name}`}
        detail={
          offline
            ? 'This page was not opened here before. Connect, then try again.'
            : `${PRODUCT.name} couldn't open. Reload to try again.`
        }
        actionLabel="Try again"
      />
    )
  },
})

function Document(props: { children: JSX.Element }) {
  return (
    <html lang="en">
      <head>
        {/* Also renders Solid's hydration bookkeeping, without which the client cannot hydrate. */}
        <HeadContent />
        {/* Before the theme script: System resolves through the colour-scheme query, which on a
            Linux desktop answers with the desktop's own dark or light (desktop-color-scheme.ts). */}
        <script innerHTML={desktopColorSchemeScript} />
        {/* A dynamically linked catalogue sheet is render-blocking only from the head. */}
        <ThemeScript {...THEME_STYLESHEETS} />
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
        <script
          // The guest link page's CSP allows no `eval` (`guestDocumentPolicy`). Zod probes for it
          // with `Function('')` the first time it parses an object, which the browser reports as a
          // violation; jitless skips the probe. Static, so hydration keeps the server's nonce.
          innerHTML={`if (/^\\/guest\\/*$/i.test(location.pathname)) (globalThis.__zod_globalConfig ??= {}).jitless = true`}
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
