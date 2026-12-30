/**
 * The client bundle rules both production builds share: the web app's
 * (`vite.config.ts`) and the desktop shell's (`vite.desktop.config.ts`). They
 * bundle the same client graph, so the chunk groups that keep startup small,
 * the dependency trims and the client boundary check are defined once here.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { forbiddenClientModule } from './client-policy.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url)).replaceAll('\\', '/')

/**
 * Every page route module the route tree imports, outside `routes/api/`. They must all sit in the
 * boot chunk with routeTree.gen.ts: a route module left out lands in the entry chunk, which
 * imports boot, so boot's route tree reads that route before it exists and every page fails to
 * hydrate. That broke the desktop sign-in hand-off on octy.ink (adea-ai/adea#267). The pattern
 * matches the route file itself, never its `?tsr-split` component, which stays lazy.
 */
export const BOOT_PAGE_ROUTE_MODULES = /\/apps\/web\/src\/start\/routes\/(?!api\/)[^?]*\.tsx$/

// Each exact-path cohort had the same static reachability from all original
// client/auth/workspace entry roots. Keep bootstrap separate from workspace
// data/state: a workspace-union comparison alone cannot establish that boundary.
// Dependencies are never included recursively; requalify individual entries
// and actual auth/guest requests when changing these pinned module cohorts.
export const entryFoundationGroups = [
  {
    name: 'boot',
    modules: [
      /\/apps\/web\/src\/lib\/desktop-bridge\.ts$/,
      // Not client.tsx: the entry module stays in the entry chunk, so boot is never the entry itself
      // and the chunks that import boot never import the entry back.
      /\/apps\/web\/src\/start\/(?:routeTree\.gen\.ts|router\.tsx|search-codec\.ts)$/,
      // The desktop build's own route tree (vite.desktop.config.ts).
      /\/apps\/web\/\.checks\/routeTree\.desktop\.gen\.ts$/,
      BOOT_PAGE_ROUTE_MODULES,
      // The root route's own imports. Left out, they stay in the entry chunk, which imports boot
      // while boot imports them back.
      /\/apps\/web\/src\/lib\/(?:desktop-color-scheme-script|native-history|product|theme-stylesheets)\.ts$/,
      /\/apps\/web\/src\/start\/root-state-page\.tsx$/,
      // The document head the root route renders: Solid Router 2's HeadContent and the theme script.
      /\/node_modules\/@adea-ai\/ui\/src\/lib\/safe-script\.ts$/,
      /\/node_modules\/@adea-ai\/ui\/src\/components\/theme\/(?:script-projection|theme-script)\.ts$/,
      /\/node_modules\/@adea-ai\/themes\/dist\/theme-token-projection-script\.js$/,
      /\/node_modules\/@adea-ai\/app-framework\/src\/appearance\/legacy-imported-theme-token-projection\.ts$/,
      /\/apps\/web\/src\/start\/globals\.css$/,
      /\/node_modules\/@adea-ai\/ui\/src\/styles\/fonts\.css$/,
      /\/node_modules\/@adea-ai\/ui\/src\/components\/ui\/text-link\/text-link\.tsx$/,
      /\/node_modules\/@adea-ai\/ui\/src\/components\/ui\/typography\/typography\.tsx$/,
      /\/node_modules\/@solidjs\/meta\/dist\/index\.jsx$/,
      /\/node_modules\/@tanstack\/history\/dist\/esm\/index\.js$/,
      /\/node_modules\/@tanstack\/router-core\/dist\/esm\/(?:await-signal\.js|invariant\.js|link\.js|load-client\.js|load-server\.js|new-process-route-tree\.js|not-found\.js|path\.js|qss\.js|redirect\.js|rewrite\.js|root\.js|route\.js|router\.js|manifest\.js|scroll-restoration\.js|searchParams\.js|sieve-cache\.js|stores\.js|utils\.js)$/,
      /\/node_modules\/@tanstack\/router-core\/dist\/esm\/scroll-restoration-script\/client\.js$/,
      /\/node_modules\/@tanstack\/router-core\/dist\/esm\/ssr\/(?:bodyScripts\.js|ssr-match-id\.js)$/,
      /\/node_modules\/@tanstack\/router-core\/dist\/esm\/ssr\/serializer\/(?:RawStream\.js|RawStreamJSONPlugin\.js|RawStreamRPCPlugin\.js|ShallowErrorPlugin\.js|makeSerovalPlugin\.js|rawStreamCodec\.js|seroval-plugins\.js|transformer\.js)$/,
      /\/node_modules\/@tanstack\/solid-router\/dist\/source\/(?:Asset\.jsx|CatchBoundary\.jsx|ClientOnly\.jsx|HeadContent\.jsx|flightData\.js|headContentUtils\.jsx|observe\.js|registryTransfer\.js|Match\.jsx|Matches\.jsx|RouterProvider\.jsx|SafeFragment\.jsx|ScriptOnce\.jsx|Scripts\.jsx|Transitioner\.jsx|fileRoute\.js|lazyRouteComponent\.jsx|link\.jsx|matchContext\.jsx|nonRouteComponentContext\.jsx|not-found\.jsx|renderRouteNotFound\.jsx|route\.jsx|router\.js|routerContext\.jsx|routerStores\.js|scroll-restoration\.jsx|useLoaderData\.jsx|useLoaderDeps\.jsx|useMatch\.jsx|useNavigate\.jsx|useParams\.jsx|useRouteContext\.js|useRouter\.jsx|useSearch\.jsx|utils\.js)$/,
      /\/node_modules\/@tanstack\/solid-start-client\/dist\/esm\/(?:StartClient\.js|hydrateStart\.js)$/,
      /\/node_modules\/@tanstack\/start-client-core\/dist\/esm\/(?:constants\.js|empty-plugin-adapters\.js|getDefaultSerovalPlugins\.js|getStartOptions\.js)$/,
      /\/node_modules\/@tanstack\/start-client-core\/dist\/esm\/client\/(?:ServerFunctionSerializationAdapter\.js|hydrateStart\.js)$/,
      /\/node_modules\/@tanstack\/start-client-core\/dist\/esm\/client-rpc\/(?:createClientRpc\.js|frame-decoder\.js|serverFnFetcher\.js)$/,
      /\/node_modules\/seroval-plugins\/dist\/(?:dev\/)?web(?:-[\w-]+)?\.js$/,
      /\/node_modules\/seroval\/dist\/(?:dev\/)?[\w-]+\.js$/,
      /\/packages\/spatial\/(?:dist\/(?:index|manifests|telemetry)\.js|src\/(?:index|manifests|telemetry)\.ts)$/,
    ],
  },
  {
    name: 'tooltip',
    modules: [
      /\/node_modules\/@adea-ai\/ui\/src\/components\/ui\/tooltip\/tooltip\.tsx$/,
      /\/node_modules\/@adea-ai\/ui\/src\/lib\/(?:overlay\.ts|tooltip-focus-gate\.ts)$/,
      /\/node_modules\/@corvu\/utils\/dist\/chunk\/U42ECMND\.jsx$/,
      /\/node_modules\/@floating-ui\/core\/dist\/floating-ui\.core\.mjs$/,
      /\/node_modules\/@floating-ui\/dom\/dist\/floating-ui\.dom\.mjs$/,
      /\/node_modules\/@floating-ui\/utils\/dist\/(?:floating-ui\.utils\.dom\.mjs|floating-ui\.utils\.mjs)$/,
      /\/node_modules\/@internationalized\/number\/dist\/private\/NumberFormatter\.mjs$/,
      /\/node_modules\/@kobalte\/core\/dist\/chunk\/(?:3DLZMX4Z\.jsx|5WXHJDCZ\.jsx|AAA75RJW\.jsx|E53DB7BS\.jsx|FN6EICGO\.jsx|IARUYOQZ\.jsx|IGYOA2ZZ\.jsx|JNCCF6MP\.jsx|LP6E37CW\.jsx|OGE3DKII\.jsx|V3Y2TT5R\.jsx)$/,
      /\/node_modules\/@kobalte\/utils\/dist\/index\.js$/,
      /\/node_modules\/@solid-primitives\/props\/dist\/combineProps\.js$/,
      /\/node_modules\/solid-presence\/dist\/index\.jsx$/,
    ],
  },
  {
    name: 'theme',
    modules: [
      /\/node_modules\/@adea-ai\/themes\/dist\/(?:accents\.js|derive\.js|oklch\.js|policy\.js|render\.js|schema\.js|step-search\.js)$/,
      /\/node_modules\/@adea-ai\/themes\/dist\/adapters\/shadcn\.js$/,
      /\/node_modules\/@adea-ai\/ui\/src\/lib\/(?:accent-roles\.ts|contrast-tokens\.ts|theme-accents\.ts|theme-css\.ts|theme-defaults\.generated\.ts|theme-defaults\.ts|theme-records\.ts)$/,
    ],
  },
  {
    name: 'mount',
    // The root route's theme script and provider only. The desktop mount, its audio and scene code
    // and the workspace-entry warm-up stay out: this group loads with boot, and the warm-up runs
    // when its module is evaluated, which would fetch the workspace before first paint.
    modules: [
      /\/node_modules\/@adea-ai\/app-framework\/src\/appearance\/(?:appearance-host\.tsx|appearance-preferences\.ts|custom-theme-library\.ts)$/,
      /\/node_modules\/@adea-ai\/ui\/src\/components\/theme\/(?:theme-catalogue-source\.ts|theme-context\.ts|theme-document-core\.ts|theme-persistence\.ts|theme-provider-core\.tsx|theme-provider-lazy\.tsx|theme-provider-value\.ts|theme-state-core\.ts)$/,
      /\/node_modules\/@adea-ai\/ui\/src\/lib\/(?:accent-presets\.ts|appearance-font-settings\.ts|font-catalog\.ts|font-zoom\.ts|preference-store\.ts|theme-engine-light\.ts|theme-engine\.ts|theme-surface\.ts)$/,
    ],
  },
] as const

export function protectClientGraph(): Plugin {
  // Evidence follows the configured output directory, so a build with another
  // outDir (the auth fixture build) never rewrites the production dist/.checks.
  let checksDirectory = ''
  return {
    name: 'adea-start-client-boundary',
    apply: 'build',
    // The top-level outDir, not an environment's (dist/client), so the evidence
    // stays where the production artifact check reads it.
    config(userConfig) {
      checksDirectory = resolve(root, userConfig.build?.outDir ?? 'dist', '.checks')
    },
    configResolved() {
      rmSync(join(checksDirectory, 'client-modules.json'), { force: true })
      rmSync(join(checksDirectory, 'client-rendered-modules.json'), { force: true })
      rmSync(join(checksDirectory, 'client-rendered-chunks.json'), { force: true })
    },
    generateBundle(_options, bundle) {
      if (this.environment.name !== 'client') return
      const modules = new Set<string>()
      const renderedModules = new Set<string>()
      const renderedChunks: Record<string, string[]> = {}
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        const renderedInChunk: string[] = []
        for (const [id, module] of Object.entries(output.modules)) {
          if (forbiddenClientModule(id))
            this.error(`Server-only or framework-server module in client: ${id}`)
          // Keep portable evidence, not absolute build-machine paths.
          const portableId = id
            .replaceAll('\\', '/')
            .replace(repositoryRoot, '<repository>/')
            .replace(/^.*\/node_modules\//, '<dependencies>/')
          modules.add(portableId)
          // Rolldown also records wholly tree-shaken modules with zero bytes.
          if (module.renderedLength > 0) {
            renderedModules.add(portableId)
            renderedInChunk.push(portableId)
          }
        }
        renderedChunks[output.fileName] = renderedInChunk.toSorted()
      }
      const cycle = entryChunkCycle(bundle)
      if (cycle) this.error(`A chunk imports the entry chunk back: ${cycle.join(' -> ')}`)
      mkdirSync(checksDirectory, { recursive: true })
      writeFileSync(
        join(checksDirectory, 'client-modules.json'),
        JSON.stringify([...modules].toSorted())
      )
      writeFileSync(
        join(checksDirectory, 'client-rendered-modules.json'),
        JSON.stringify([...renderedModules].toSorted())
      )
      writeFileSync(
        join(checksDirectory, 'client-rendered-chunks.json'),
        JSON.stringify(renderedChunks)
      )
    },
  }
}

type BundleChunk = {
  type: 'chunk' | 'asset'
  fileName: string
  isEntry?: boolean
  imports?: readonly string[]
  exports?: readonly string[]
}

/**
 * A cycle of static imports through an entry chunk, or `undefined`. A chunk
 * group that captures some of the entry's static graph (the `boot` group and
 * the page routes `routeTree.gen.ts` imports) but not all of it leaves the rest
 * in the entry chunk; the group chunk then imports the entry back, evaluates
 * first, and reads its bindings before they exist. That is a blank page, not a
 * build error, so the build checks for it. An import of a chunk that exports
 * nothing (the entry facade that only carries the global stylesheet) reads no
 * binding and cannot close such a cycle.
 */
export function entryChunkCycle(
  bundle: Readonly<Record<string, BundleChunk>>
): string[] | undefined {
  const chunks = Object.values(bundle).filter((output) => output.type === 'chunk')
  const exporting = new Set(
    chunks.filter((chunk) => (chunk.exports?.length ?? 0) > 0).map((chunk) => chunk.fileName)
  )
  const imports = new Map(
    chunks.map((chunk) => [
      chunk.fileName,
      (chunk.imports ?? []).filter((target) => exporting.has(target)),
    ])
  )
  for (const entry of chunks.filter((chunk) => chunk.isEntry)) {
    // Breadth-first from the entry; the first path that returns to it is the cycle.
    const previous = new Map<string, string>()
    const queue = [...(imports.get(entry.fileName) ?? [])]
    for (const next of queue) previous.set(next, entry.fileName)
    while (queue.length > 0) {
      const chunk = queue.shift()!
      if (chunk === entry.fileName) {
        const cycle = [chunk]
        for (let at = previous.get(chunk)!; at !== entry.fileName; at = previous.get(at)!)
          cycle.unshift(at)
        return [entry.fileName, ...cycle]
      }
      for (const next of imports.get(chunk) ?? []) {
        if (previous.has(next)) continue
        previous.set(next, chunk)
        queue.push(next)
      }
    }
  }
  return undefined
}

// better-auth pulls `z` in wholesale, and zod v4's barrel re-exports ~1.2MB of
// per-language error catalogues via `export * as locales` — dead weight the
// namespace import makes un-shakeable. Nothing configures a non-English
// locale, so the barrel serves only `en` and the other ~50 locale modules
// leave the module graph entirely.
export function trimZodLocales(): Plugin {
  return {
    name: 'adea-trim-zod-locales',
    enforce: 'pre',
    load(id) {
      if (!id.replaceAll('\\', '/').endsWith('/zod/v4/locales/index.js')) return null
      return 'export { default as en } from "./en.js"'
    },
  }
}

// Better Auth's browser URL helper imports the shared environment module,
// whose server-only env map includes AUTH_SECRET. The browser client uses the
// current window origin and same-origin /api/auth path, so give only the
// client environment an empty public env map. The Worker keeps the real module.
export function betterAuthBrowserEnv(): Plugin {
  const shim = fileURLToPath(new URL('./better-auth-browser-env.ts', import.meta.url))
  return {
    name: 'adea-better-auth-browser-env',
    enforce: 'pre',
    resolveId(source) {
      if (source === '@better-auth/core/env' && this.environment.name === 'client') return shim
      return null
    },
  }
}

export const clientCodeSplitting = {
  // These small shared navigation glyphs otherwise each cost a
  // request. Leave feature components and their dependencies to
  // automatic splitting instead of grouping a whole icon catalogue.
  groups: [
    ...entryFoundationGroups.map(({ name, modules }) => ({
      name,
      priority: 100,
      test: (id: string) => modules.some((pattern) => pattern.test(id.replaceAll('\\', '/'))),
      includeDependenciesRecursively: false,
    })),
    // Saying that something failed takes all of these: the toast, the notice every surface
    // reports through, and the surface that could not load. The workspace starts with them.
    // One chunk replaces three names in every import and preload list that asks for them.
    {
      name: 'notice',
      test: /(@adea-ai\/ui\/src\/(?:components\/ui\/toast\/toast\.tsx|lib\/toast-notice\.ts)|@ui-sdk\/(?:core\/dist\/components\/toast\/[\w-]+\.js|solid\/dist\/solid\/toast-parts\.jsx)|packages\/ui\/src\/lib\/(?:notify\.ts|lazy-surface\.tsx))$/,
      includeDependenciesRecursively: false,
    },
    {
      name: 'lazy-ui',
      test: /@adea-ai\/ui\/src\/components\/ui\/(label\/label|skeleton\/skeleton|status-chip\/status-chip|badge\/badge|empty\/empty)\.tsx$/,
      includeDependenciesRecursively: false,
      minShareCount: 2,
    },
    // Small dialog and form controls that only lazy surfaces load, often
    // together. As ten requests each compresses alone; one chunk shares the
    // Solid template and prop boilerplate they repeat.
    {
      name: 'lazy-ui-controls',
      test: /@adea-ai\/ui\/src\/components\/ui\/(dialog|modal-dialog|sheet|tabs|switch|toggle-group|native-select|item|avatar|field)\/\1.tsx$/,
      includeDependenciesRecursively: false,
    },
    // zod builds every schema as its module loads, so the code that declares
    // schemas runs zod the moment it is evaluated. Sharing a chunk with any of
    // those callers lets the chunks import each other, and whichever the
    // browser reaches second runs before zod exists ("is not a constructor"):
    // the relay's sync schemas did, so no sealed message opened and no message
    // could be sent. In a chunk of its own, zod imports nothing of the app and
    // is always evaluated first. check-client.ts holds it to that.
    {
      name: 'zod',
      priority: 50,
      test: /\/zod\//,
      includeDependenciesRecursively: false,
    },
    // The device relay's encryption code (HPKE, envelope schemas) loads only
    // when a browser first uses the relay. Keeping it in its own chunk stops
    // shared bundler helpers from landing beside it and pulling it into startup.
    {
      name: 'device-relay',
      test: /(@adea-ai\/runtime-gateway-protocol|@hpke|api-client\/(?:src|dist)\/relay-)/,
      includeDependenciesRecursively: false,
    },
    // The Connections section loads its device, host and model panes
    // together; one chunk replaces five requests that each carry their
    // own import and preload boilerplate.
    {
      name: 'connections-section',
      test: /packages\/workspace-ui\/src\/(connections-pane|connections-model|runtime-nodes-pane|runtime-inventory-model|lead-model-pane|control-plane-hosts)\.tsx?$/,
      includeDependenciesRecursively: false,
    },
    // A group's mentions and the code that tells two Agents of one name apart. Chat reads the
    // first as it opens, and the mention list, the group's turns and its people read the second.
    {
      name: 'group-mentions',
      test: /packages\/workspace-ui\/src\/(agent-code|group-mentions)\.ts$/,
      includeDependenciesRecursively: false,
    },
    // Keep the lean browser envelope/CBOR helpers together. The public
    // wire facade also re-exports complete admission; leave that
    // facade outside this group so its cold dependencies stay lazy.
    {
      name: 'dev-runtime-contract',
      test: /packages\/types\/dist\/dev-runtime-(browser|cbor|envelope|event-kinds|follow-up-event|unicode|usage|cbor-length|validation-internal)\.js$/,
      includeDependenciesRecursively: false,
    },
    // The contextual host and its lazy panes share this small command
    // helper and lazy status models. Co-locate their wrappers without hoisting
    // eager context or runtime decoder dependencies across boundaries.
    {
      name: 'utility-host',
      test: /packages\/dev-view\/src\/(?:utility-(?:host\.tsx|command\.ts)|agents\/harness-status-model\.ts|files\/status-cache\.ts)$/,
      includeDependenciesRecursively: false,
    },
    // The shared appearance editor reaches Kobalte's radio internals
    // directly, which would otherwise split them from the radio
    // group into a second request for the same panel.
    {
      name: 'radio-group',
      test: /(@kobalte\/core\/dist\/chunk\/H7BK6JF7\.jsx|@adea-ai\/ui\/src\/components\/ui\/radio-group\/radio-group\.tsx)$/,
      includeDependenciesRecursively: false,
    },
    // arrow-down, plus and sliders-horizontal are imported by the
    // startup entries and by terminal, App Library and Chat code;
    // left alone each is a request of a few hundred bytes. Folding
    // them into this startup-loaded group frees three files for the
    // lazy terminal addon chunks without moving any bytes out of
    // the measured graphs. The runtime scope check is two small functions
    // that startup and most Dev View panes share, so it rides along too.
    {
      name: 'nav',
      test: /(packages\/types\/dist\/dev-runtime-scope\.js|@lucide\/solid\/dist\/source\/icons\/(check|chevron-down|chevron-right|chevron-up|square|arrow-left|arrow-right|arrow-down|plus|sliders-horizontal)\.jsx)$/,
      minShareCount: 2,
    },
    // These glyphs already load in every desktop startup graph. Compress their
    // shared icon scaffolding once instead of paying a separate chunk for each.
    {
      name: 'startup-shell-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(archive-arrow-up|audio-lines|bell|blocks|box|boxes|chart-column|circle-question-mark|eighth-notes|gauge|git-branch|house|inbox|key-round|keyboard|layout-grid|list-todo|message-square-text|messages-square|network|palette|plug|rotate-ccw-clock|server|settings-2|target|triangle-exclamation-point|user-round|brain|camera|circle|circle-check|circle-exclamation-point|cloud|code|cpu|folder|folder-git-2|globe|info|layers|log-in|map|package|refresh-cw|search|settings|smartphone|sparkles|terminal|users|wrench|x)\.jsx$/,
      includeDependenciesRecursively: false,
      minShareCount: 2,
    },
    // Each group follows an existing lazy view cohort. Sharing the icon factory
    // within that cohort avoids separate tiny chunks without adding startup imports.
    {
      name: 'workspace-action-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(check-check|dot|folder-plus|git-fork|mail-open|share-2)\.jsx$/,
      includeDependenciesRecursively: false,
    },
    // The terminal's panes draw these, and opening a terminal loads all of them.
    {
      name: 'dev-terminal-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(calendar|circle-stop|clock|eye|git-merge)\.jsx$/,
      includeDependenciesRecursively: false,
    },
    // The panes beside a session draw these, and opening the first pane loads all of them.
    {
      name: 'dev-utility-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(corner-left-up|message-square-plus|monitor-smartphone|square-pen)\.jsx$/,
      includeDependenciesRecursively: false,
    },
    {
      name: 'workspace-device-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(folder-open|laptop|link|rotate-cw|server-off)\.jsx$/,
      includeDependenciesRecursively: false,
    },
    // The Dev view's sidebar, layout and project screens draw these, and every way into the Dev
    // view loads those screens together.
    {
      name: 'dev-shell-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(columns-2|image-up|list-filter)\.jsx$/,
      includeDependenciesRecursively: false,
    },
    // These shared cold-pane glyphs can share their factory and
    // module boilerplate while remaining outside the startup graph.
    {
      name: 'shared-lazy-icons',
      test: /@lucide\/solid\/dist\/source\/icons\/(archive|arrow-up|pin|pin-off|folder-input|book-open|bot|download|external-link|file-text|message-square|lock-keyhole|mic|pencil|play|rotate-ccw|square-terminal|upload|copy|file|trash|eye-off|shield-check|git-commit-horizontal|git-pull-request|grip-vertical|monitor|ellipsis|file-down|file-image|mouse-pointer-click|minimize-2|maximize-2|panel-right-open|panel-right-close)\.jsx$/,
      includeDependenciesRecursively: false,
      minShareCount: 2,
    },
  ],
}
