// Builds the `orch:*` Vite Task graph for the workspace from its manifests, so it cannot drift from them.
//
// The graph replaces `turbo.json` (`build`, `typecheck`, `lint`, `test`) and runs the same package scripts, so Bun
// keeps running the tests. Its rules are the Turbo ones:
//
//   build      after the `build` of every workspace dependency (`^build`); outputs `dist/**`
//   typecheck  after the `build` of every workspace dependency (`^build`)
//   lint       no dependencies
//   test       after the package's own `build` (`dependsOn: ["build"]`)
//
// Vite Task fingerprints a task's command, its declared `env`, and the files it reads. It sees only what `node`
// (`tsc`, `vite`) reads on its own. What `bun` loads (the script it starts, its imports, a test file, `bunfig.toml`
// and its preload) is not seen, so every task lists those as explicit `input` globs.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { PUBLIC_ENV_NAMES } from '../../apps/web/start/client-policy.ts'

const WORKSPACE_ROOTS = ['apps', 'packages']

/** The parts of a workspace manifest this graph reads. */
export interface WorkspaceManifest {
  name: string
  exports?: unknown
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  scripts?: Record<string, string>
}

/** One workspace: where it lives, and the manifest facts a task is built from. */
export interface Workspace {
  dir: string
  short: string
  name: string
  manifest: WorkspaceManifest
  /** The workspace dependencies of this package, by name, sorted. */
  dependencies: string[]
  scripts: Record<string, string | undefined>
}

/** A per-package fact the manifest cannot express. */
export interface PackageRule {
  /** The whole suite runs under `orch:coverage`, so `orch:test` leaves it out. */
  testedByCoverage?: boolean
  /** Files this package's `build` reads, beyond its own directory. */
  build?: string[]
  /** Files this package's `test` reads, beyond its own directory. */
  test?: string[]
  /** Products of a run that must not be inputs, beyond the default set. */
  generated?: string[]
  /** Build-time variables the build reads and a cached task must therefore declare. */
  buildEnv?: string[]
  /** Whether the build's output embeds the checkout's own absolute paths. */
  pathSensitive?: boolean
  /** Variables the build unsets so Vite reports no environment dependency. */
  buildUnsetEnv?: string[]
  /** Whether the suite must run uncached (it asserts on a scrubbed child environment). */
  uncachedTest?: boolean
}

/** What a cached task declares to Vite Task. */
export interface TaskCache {
  input: (string | { auto: boolean })[]
  output?: string[]
  env?: string[]
  untrackedEnv?: string[]
}

/** One task in the graph. */
export interface TaskDefinition {
  command: string
  dependsOn?: string[]
  cache: false | TaskCache
}

/** Use Vite+'s supported uncached mode without skipping any task or dependency. */
export function taskCacheSetting(
  env: Readonly<Record<string, string | undefined>> = process.env
): false | undefined {
  if (env.ADEA_TASK_CACHE === undefined || env.ADEA_TASK_CACHE === 'default') return undefined
  if (env.ADEA_TASK_CACHE === 'off') return false
  throw new Error('ADEA_TASK_CACHE must be default or off')
}

/** Files every task depends on that no package directory contains. */
export const GLOBAL_INPUTS = [
  'bun.lock',
  'bunfig.toml',
  'tsconfig.base.json',
  // `tsconfig.base.json` extends this one. `tsc` reports the read to the runner; `bun check` would not.
  'packages/config/tsconfig.base.json',
  'tsconfig.json',
  'bunfig.toml',
]

/**
 * Vite's config loader writes the config it bundled to `<nearest node_modules>/.vite-temp/<name>.timestamp-<ms>-<hash>.mjs`
 * and deletes the file, but not the directory. Run under `vp`, Vite reports that directory to the runner as an ignored
 * input (`ignoreInput`); the web build unsets the runner's client address (see `buildUnsetEnv`), so the report never
 * arrives and the runner tracks the paths itself. The root `node_modules` directory is not an input (its listing gained
 * `.vite-temp` while a task ran), nor are `node_modules/.vite-temp` and the temporary file in it. The saved web-build
 * entry of the hosted cold run recorded both of those paths, and the fresh runner of the next run had neither
 * ("'.vite-temp' removed from 'node_modules'"). The exclusions are exact: the dependency files below `node_modules`
 * stay inputs, as do `bun.lock` and the toolchain id.
 */
export const VOLATILE_INPUTS = [
  '!node_modules',
  '!node_modules/.vite-temp',
  '!node_modules/.vite-temp/**',
]

/** `bunfig.toml` preloads these into every `bun test`; only the test tasks run them. */
export const TEST_INPUTS = [
  'scripts/orchestration/test-target-preload.ts',
  'scripts/orchestration/test-target-guard.ts',
]

/** Generated or volatile paths below a package. They are products of a run, never inputs. */
const GENERATED = [
  'node_modules',
  '.turbo',
  '.vite',
  '.wrangler',
  '.cache',
  'coverage',
  'test-results',
  'playwright-report',
]

/**
 * Per-package facts the manifests cannot express. Each entry is something a task reads (or writes) that the
 * package directory glob does not already cover or must not include.
 */
export const PACKAGE_RULES: Record<string, PackageRule> = {
  // `test:coverage` (orch:coverage) runs these packages' whole test suites (tests/unit) under coverage,
  // so orch:test leaves them out and `test:unit` runs each suite once. Their own test task stays for
  // `vp run orch:auth:test` and the like.
  'packages/auth': { testedByCoverage: true },
  'packages/db': { testedByCoverage: true },
  // The relay poll test checks the task ID convention shared with leadJobTaskId.
  'packages/api-client': { test: ['packages/db/src/tasks.ts'] },
  'packages/app-sdk': { build: ['scripts/build/solid-library-vite-config.mts'] },
  'packages/apps': { build: ['scripts/build/solid-library-vite-config.mts'] },
  'packages/audio': { build: ['scripts/build/solid-library-vite-config.mts'] },
  // `ai-elements-composition.test.ts` checks the AI Elements coverage record.
  'packages/dev-view': {
    test: [
      'docs/evidence/ai-elements-coverage.md',
      'scripts/ci/dev-view-test-junit.ts',
      'scripts/evidence/evidence-manifest.ts',
      'scripts/evidence/junit.ts',
    ],
  },
  'packages/workspace-nav': { build: ['scripts/build/solid-library-vite-config.mts'] },
  'packages/workspace-ui': {
    build: ['scripts/build/solid-library-vite-config.mts'],
    // The rail and App Library tests register the real built-in apps from their source
    // (`tests/unit/built-in-apps.ts`); the package cannot depend on @adea-ai/apps, which depends on it.
    // The account storage inventory enumerates packages and scans application source for storage keys.
    test: ['packages/apps/src/**', 'apps/web/src/**', 'packages', 'packages/*/src/**'],
  },
  'apps/desktop': {
    // Its tests spawn children with a scrubbed environment and assert that no loader variable reaches them
    // (supervision-env-contract, worktree-bootstrap-leases-templates). Vite Task tracks a cached task's file reads
    // with an `LD_PRELOAD` shim that it re-injects into every descendant process, so those two assertions fail
    // under a cached task. The suite runs uncached; Turbo cached it.
    uncachedTest: true,
  },
  'apps/web': {
    // `dist/` is the build output; `public/assets` is staged by `scripts/build/assets/sync-assets.ts` on every build;
    // `cloudflare-env.d.ts` is written by `wrangler types`; `dist-desktop` is the desktop build's output.
    generated: ['dist', 'dist-desktop', 'public/assets', 'cloudflare-env.d.ts', '.assets.*'],
    // `bun ../../scripts/build/assets/sync-assets.ts` copies these into `public/assets`, which `vite build` then reads.
    build: [
      'scripts/build/assets/sync-assets.ts',
      'scripts/tooling/host-effect.ts',
      'packages/spatial/data/**',
      // The build creates `.wrangler`, `dist`, `cloudflare-env.d.ts` and `public/assets` itself, so the directory
      // listings of `apps/web` and `apps/web/public` differ between the run that built them and a fresh checkout
      // ("'.wrangler' removed from 'apps/web'", "'assets' removed from 'apps/web/public'"). Only those two listings
      // are excluded; the files in them stay tracked.
      '!apps/web',
      '!apps/web/public',
    ],
    // Build-time values the web build reads. `vite.config.ts` substitutes the four `ADEA_PUBLIC_*` names
    // (`PUBLIC_ENV_NAMES`) into the browser code.
    // A cached task is given only the variables it declares, so an undeclared name would never reach the build.
    buildEnv: [...PUBLIC_ENV_NAMES],
    // `dist` embeds the absolute paths of the checkout that built it, so its cache entry is keyed by that checkout's
    // canonical path too (`ORCH_CHECKOUT`, see `checkoutIdentity`). It then misses in every other checkout instead of
    // replaying a path that is not its own. The other packages' outputs are portable and are shared across checkouts.
    pathSensitive: true,
    // TanStack Start's `loadEnvPlugin` calls `loadEnv(mode, root, '')`, and under `vp run` Vite reports that to the
    // runner as a dependency on EVERY environment variable (`getEnvs({ prefix: '' })`), so any ambient variable
    // (`OLDPWD`, a CI run id) would be a cache miss. Without the runner's client address Vite reports nothing; the
    // build still reads the variables it needs (`VITE_*` is declared above), and the runner still tracks file reads.
    buildUnsetEnv: ['VP_RUN_NODE_CLIENT_PATH'],
    test: [
      'scripts/orchestration/setup-source-contract-tests.ts',
      // boot-route-chunk reads the installed UI sources and the theme modules beside them.
      'node_modules/@adea-ai/ui',
      'node_modules/@adea-ai/ui/src/lib/**',
      'node_modules/.bun/@adea-ai+themes@*/node_modules/@adea-ai/themes/dist/**/*.js',
      // `desktop-local-content.test.ts` reads the desktop shell source;
      // `cloudflare-config.test.ts` reads the production workflow.
      'apps/desktop/shell/src/**',
      'scripts/fixtures/retired-github-workflows/cloudflare-production.yml',
    ],
  },
  'packages/data': {
    build: ['scripts/build/solid-library-vite-config.mts'],
    // `controller-audience.test.ts` reads the workspace controller source; `workspace-event-provider.test.ts`
    // reads the workspace navigation and desktop entry that mount the principal query provider.
    test: [
      'packages/workspace-ui/src/**',
      'apps/web/src/components/workspace-navigation.tsx',
      'apps/web/src/components/desktop-workspace-entry.tsx',
    ],
  },
  'packages/ui': {
    build: ['scripts/build/solid-library-vite-config.mts'],
    // UI boundary tests read the app shells and scan package TSX for button variants.
    test: [
      'apps/web/src/**',
      'apps/desktop/shell/src/**',
      'packages/**/*.tsx',
      'packages/workspace-nav/src/**',
      'packages/workspace-ui/src/**',
    ],
  },
}

export function discoverWorkspaces(root: string): Workspace[] {
  const found: Workspace[] = []
  for (const group of WORKSPACE_ROOTS) {
    const groupDir = join(root, group)
    if (!existsSync(groupDir)) continue
    // The array is built by `readdirSync`, so sorting it is the same result as
    // `toSorted`; the ES2022 library target has no `toSorted`.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    for (const entry of readdirSync(groupDir).sort()) {
      const manifestPath = join(groupDir, entry, 'package.json')
      if (!existsSync(manifestPath)) continue
      const manifest: WorkspaceManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      found.push({
        dir: `${group}/${entry}`,
        short: entry,
        name: manifest.name,
        manifest,
        dependencies: [],
        scripts: {},
      })
    }
  }
  const names = new Set(found.map((workspace) => workspace.name))
  for (const workspace of found) {
    const { manifest } = workspace
    workspace.dependencies = Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
      ...manifest.optionalDependencies,
    })
      .filter((name) => names.has(name))
      // The array is built by this call, so sorting it in place is the same
      // result as `toSorted`; the ES2022 library target has no `toSorted`.
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
      .sort()
    workspace.scripts = manifest.scripts ?? {}
  }
  return found
}

function closure(
  byName: ReadonlyMap<string, Workspace>,
  workspace: Workspace,
  seen = new Set<string>()
): Set<string> {
  for (const name of workspace.dependencies) {
    if (seen.has(name)) continue
    seen.add(name)
    closure(byName, byName.get(name)!, seen)
  }
  return seen
}

const generatedGlobs = (dir: string, extra: readonly string[] = []): string[] =>
  [...GENERATED, ...extra].map((path) => `!${dir}/${path.includes('*') ? path : `${path}/**`}`)

/** The package's own files, without what a run generates. */
function own(workspace: Workspace, { includeDist }: { includeDist: boolean }): string[] {
  const rule = PACKAGE_RULES[workspace.dir] ?? {}
  const generated = [...(rule.generated ?? ['dist'])]
  const kept = includeDist ? generated.filter((path) => path !== 'dist') : generated
  return [`${workspace.dir}/**`, ...generatedGlobs(workspace.dir, kept)]
}

/** A dependency as `tsc`, `vite` and `bun` see it: the built `dist` and its manifest. */
const builtDependency = (dir: string): string[] => [`${dir}/dist/**`, `${dir}/package.json`]

/** Everything of a dependency that its dependents' tests can load (`dist`, and `src` through relative imports). */
const wholeDependency = (workspace: Workspace): string[] => [
  `${workspace.dir}/**`,
  ...generatedGlobs(
    workspace.dir,
    PACKAGE_RULES[workspace.dir]?.generated?.filter((p) => p !== 'dist') ?? []
  ),
]

const taskName = (workspace: { short: string }, task: string): string =>
  `orch:${workspace.short}:${task}`
const has = (workspace: Workspace, script: string): boolean =>
  typeof workspace.scripts[script] === 'string'
const run = (workspace: Workspace, script: string): string =>
  `bun run --cwd ${workspace.dir} ${script}`
/**
 * Every workspace's `test` script is a `bun test` invocation, and `bun run` appends these arguments to it. With
 * ADEA_JUNIT_DIR set (an absolute folder; the CI unit job sets it) each suite writes its own JUnit file, so a fleet
 * qualification run can count the tests that really ran. Unset, the expansion is empty and nothing changes.
 */
const junit = (workspace: { short: string }): string =>
  '${ADEA_JUNIT_DIR:+--reporter=junit --reporter-outfile=$ADEA_JUNIT_DIR/unit-' +
  workspace.short +
  '.xml}'
const runTests = (workspace: Workspace): string => `${run(workspace, 'test')} ${junit(workspace)}`

/**
 * A task that only orders others: `vp` has no command-less tasks, so the command is a no-op that is never cached.
 * Its dependencies run concurrently, up to the concurrency limit.
 */
const group = (dependsOn: string[]): TaskDefinition => ({
  command: 'node -e 0',
  cache: false,
  dependsOn,
})

/**
 * The canonical path of the checkout, hashed: the identity a path-sensitive task carries in its command, so that its
 * cache entry is valid for this checkout only. Changing the checkout's location changes the identity.
 */
export function checkoutIdentity(root: string): string {
  return createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 16)
}

const hasViteBuild = (workspace: Workspace): boolean =>
  /\bvite build\b/.test(workspace.scripts.build ?? '')

/** One cached task and what it declares beyond the graph's defaults. */
interface CachedSpec {
  unsetEnv?: string[]
  prefix?: string
  input: string[]
  rest: Omit<TaskCache, 'input'>
}

/**
 * `toolchainId` names Node, Bun and the platform (the framework's `toolchain-identity`): it is written into every cached command so
 * a different toolchain is a different key. `orch:toolchain` checks it on every invocation.
 */
export function buildTasks(
  root: string,
  toolchainId: string,
  platform: NodeJS.Platform = process.platform
): Record<string, TaskDefinition> {
  const workspaces = discoverWorkspaces(root)
  const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]))
  const cached = (command: string, dependsOn: string[], cache: CachedSpec): TaskDefinition => {
    const unset = ['FORCE_COLOR', ...(cache.unsetEnv ?? [])]
    const launch =
      platform === 'win32'
        ? `node scripts/orchestration/orch-clean-env.ts ${unset.join(' ')} -- ${command}`
        : `env ${unset.map((name) => `-u ${name}`).join(' ')} ${command}`
    return {
      // `vp` sets `FORCE_COLOR=1` for every cached task, which colours the stderr a test parses from a child
      // process (packages/db's factory-process test). Turbo passes no such variable, so it is removed.
      command: `ORCH_TOOLCHAIN=${toolchainId}${cache.prefix ? ` ${cache.prefix}` : ''} ${launch}`,
      dependsOn: ['orch:toolchain', ...dependsOn],
      cache: {
        input: [
          { auto: true },
          ...GLOBAL_INPUTS,
          ...(platform === 'win32' ? ['scripts/orchestration/orch-clean-env.ts'] : []),
          ...VOLATILE_INPUTS,
          ...cache.input,
        ],
        ...cache.rest,
      },
    }
  }
  const buildsOf = (names: string[]): Workspace[] =>
    names
      .map((name) => byName.get(name))
      .filter((dep): dep is Workspace => dep !== undefined && has(dep, 'build'))

  const tasks: Record<string, TaskDefinition> = {
    // Not cached: it runs on every invocation with the PATH the tasks get, and fails unless that PATH holds the
    // `node`, `bun` and platform named in the other tasks' commands. Then no dependent task runs or touches the cache.
    'orch:toolchain': {
      command: `node node_modules/@adea-ai/app-framework/dist/cli/toolchain-identity-cli.js --expect ${toolchainId}`,
      cache: false,
    },
  }
  const all: Record<string, string[]> = { build: [], typecheck: [], lint: [], test: [] }

  for (const workspace of workspaces) {
    const direct = buildsOf(workspace.dependencies)
    const transitive = [...closure(byName, workspace)].map((name) => byName.get(name)!)
    const rule = PACKAGE_RULES[workspace.dir] ?? {}
    const buildDeps = direct.map((dep) => taskName(dep, 'build'))
    const builtInputs = transitive.flatMap((dep) => builtDependency(dep.dir))
    const viteEnv = hasViteBuild(workspace) || workspace.dir === 'apps/web' ? ['VITE_*'] : []

    if (has(workspace, 'build')) {
      const name = taskName(workspace, 'build')
      tasks[name] = cached(run(workspace, 'build'), buildDeps, {
        unsetEnv: rule.buildUnsetEnv,
        prefix: rule.pathSensitive ? `ORCH_CHECKOUT=${checkoutIdentity(root)}` : '',
        input: [...own(workspace, { includeDist: false }), ...builtInputs, ...(rule.build ?? [])],
        rest: {
          output: [`${workspace.dir}/dist/**`],
          env: [...viteEnv, ...(rule.buildEnv ?? [])],
        },
      })
      all.build.push(name)
    }
    if (has(workspace, 'typecheck')) {
      const name = taskName(workspace, 'typecheck')
      tasks[name] = cached(run(workspace, 'typecheck'), buildDeps, {
        input: [...own(workspace, { includeDist: false }), ...builtInputs],
        rest: { env: viteEnv },
      })
      all.typecheck.push(name)
    }
    if (has(workspace, 'lint')) {
      const name = taskName(workspace, 'lint')
      // Turbo's `lint` has no dependencies and its hash holds only the package's files, so a dependency's
      // `dist` is neither an ordering nor an input here.
      tasks[name] = cached(run(workspace, 'lint'), [], {
        input: [
          ...own(workspace, { includeDist: false }),
          '!packages/*/dist/**',
          '!apps/*/dist/**',
        ],
        rest: {},
      })
      all.lint.push(name)
    }
    if (has(workspace, 'test')) {
      const name = taskName(workspace, 'test')
      // Turbo's `test` follows the package's own `build`. A package without one (apps/desktop) still imports its
      // dependencies' `dist` through their `exports`, so it waits for every build in its dependency closure rather
      // than racing them, including builds behind a dependency that has no build script itself.
      const selfBuild = has(workspace, 'build')
        ? [taskName(workspace, 'build')]
        : buildsOf([...closure(byName, workspace)]).map((dep) => taskName(dep, 'build'))
      if (workspace.dir === 'apps/desktop') {
        // This latency-sensitive watcher proof must run before coverage puts
        // load on the runner. The remaining desktop tests still run exactly
        // once and can overlap with coverage.
        tasks['orch:desktop-watcher'] = {
          command:
            'cd apps/desktop && bun test --timeout=${ADEA_TEST_TIMEOUT_MS:-5000} tests/git-status-watcher.test.ts ' +
            junit({ short: 'desktop-watcher' }),
          dependsOn: ['orch:toolchain', ...selfBuild],
          cache: false,
        }
        // Desktop tests import apps/web source (`../../web/src/lib/...`), which resolves the web app's
        // own dependencies through their built `exports`. Without those builds a test file fails to
        // load (`Cannot find module '@adea-ai/workspace-ui/preferences'`, adea job 18065227815), so
        // the suite also waits for every build in the web app's dependency closure.
        const web = workspaces.find((candidate) => candidate.dir === 'apps/web')
        const webBuilds = web
          ? buildsOf([...closure(byName, web)]).map((dep) => taskName(dep, 'build'))
          : []
        const desktopBuilds = [...new Set([...selfBuild, ...webBuilds])]
        // Real Pi host suites stay in adea:desktop-tools, where the exact current bundle
        // and the pinned historic checkout are staged and missing or skipped cases fail.
        tasks[name] = {
          command:
            `${runTests(workspace)} --path-ignore-patterns="**/git-status-watcher.test.ts"` +
            ' --path-ignore-patterns="**/local-agent-live.test.ts"' +
            ' --path-ignore-patterns="**/local-agent-pi-agents-live.test.ts"' +
            ' --path-ignore-patterns="**/pi-store-transition-live.test.ts"',
          dependsOn: ['orch:toolchain', ...desktopBuilds, 'orch:desktop-watcher'],
          cache: false,
        }
        all.test.push(name)
        continue
      }
      tasks[name] = rule.uncachedTest
        ? {
            command: runTests(workspace),
            dependsOn: ['orch:toolchain', ...selfBuild],
            cache: false,
          }
        : cached(runTests(workspace), selfBuild, {
            input: [
              ...own(workspace, { includeDist: true }),
              ...transitive.flatMap((dep) => wholeDependency(dep)),
              ...(rule.test ?? []),
              ...TEST_INPUTS,
            ],
            // Vite Task passes a cached task only its declared and default variables. The test scripts read
            // ADEA_TEST_TIMEOUT_MS (CI sets 30s); it changes how long a test may run, not what a pass means.
            // A cached task sees only the environment it declares. ADEA_JUNIT_DIR must reach the suite or it
            // writes no report (the first qualification proof run got one JUnit file out of 24 tasks). It is
            // untracked: where the report goes does not change what the suite proves. BUN_OPTIONS carries the
            // release run's one repeat of a failed test (test-suite, bin/t.ts).
            rest: { untrackedEnv: ['ADEA_TEST_TIMEOUT_MS', 'ADEA_JUNIT_DIR', 'BUN_OPTIONS'] },
          })
      if (!rule.testedByCoverage) all.test.push(name)
    }
  }

  for (const kind of Object.keys(all)) tasks[`orch:${kind}`] = group(all[kind])
  // Coverage imports built workspace outputs. Wait for every build and for
  // the web test, which rewrites the source-contract fixture, and the
  // latency-sensitive desktop watcher proof, before running it alongside the
  // remaining independent package tests.
  const coveragePrerequisites = workspaces
    .filter((workspace) => has(workspace, 'test') && workspace.dir === 'apps/web')
    .map((workspace) => taskName(workspace, 'test'))
  tasks['orch:coverage'] = {
    command: `bun run test:coverage ${junit({ short: 'coverage' })}`,
    dependsOn: [
      'orch:build',
      ...(tasks['orch:desktop-watcher'] ? ['orch:desktop-watcher'] : []),
      ...coveragePrerequisites,
    ],
    cache: false,
  }
  tasks['orch:unit'] = group(['orch:test', 'orch:coverage'])
  // `turbo run build --filter=@adea-ai/web^...`: everything a package depends on, without the package.
  for (const workspace of workspaces) {
    const deps = buildsOf([...closure(byName, workspace)]).map((dep) => taskName(dep, 'build'))
    if (deps.length > 0) tasks[`orch:deps-of-${workspace.short}:build`] = group(deps)
  }
  // What a Vite bundle of the web app reads: Vite resolves a workspace package that exports a `solid`
  // condition to its source, so only the `dist` of the others (and, through their own `dependsOn`, the
  // declarations their `tsc` build needs) is read. The Cloudflare and desktop client builds wait for these
  // alone; the Solid packages' library builds serve tests and typechecks, not the bundle.
  const web = workspaces.find((workspace) => workspace.dir === 'apps/web')
  if (web) {
    const bundled = bundledDependencies(byName, web).map((dep) => taskName(dep, 'build'))
    tasks['orch:bundle-deps-of-web:build'] = group(bundled)
    // The desktop lane bundles the web client and then the Bun shell, which reads its own dependencies'
    // `dist` (and the shell typecheck their declarations).
    const desktop = workspaces.find((workspace) => workspace.dir === 'apps/desktop')
    const shell = desktop
      ? buildsOf([...closure(byName, desktop)]).map((dep) => taskName(dep, 'build'))
      : []
    // The array is built by this call, so sorting it in place is the same
    // result as `toSorted`; the ES2022 library target has no `toSorted`.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    tasks['orch:desktop-client-deps:build'] = group([...new Set([...bundled, ...shell])].sort())
  }
  return tasks
}

/** True when a manifest exports a `solid` condition anywhere: Vite (@solidjs/vite-plugin) then bundles its source. */
export function exportsSolidSource(manifest: { exports?: unknown }): boolean {
  return hasSolidCondition(manifest.exports)
}

const hasSolidCondition = (value: unknown): boolean =>
  value !== null &&
  typeof value === 'object' &&
  Object.entries(value).some(([key, inner]) => key === 'solid' || hasSolidCondition(inner))

/** The built dependencies a Vite bundle of `workspace` reads: its closure minus packages bundled from source. */
export function bundledDependencies(
  byName: ReadonlyMap<string, Workspace>,
  workspace: Workspace
): Workspace[] {
  return (
    [...closure(byName, workspace)]
      .map((name) => byName.get(name)!)
      .filter((dep) => has(dep, 'build') && !exportsSolidSource(dep.manifest))
      // The array is built by this call, so sorting it in place is the same
      // result as `toSorted`; the ES2022 library target has no `toSorted`.
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
      .sort((left, right) => left.dir.localeCompare(right.dir))
  )
}
