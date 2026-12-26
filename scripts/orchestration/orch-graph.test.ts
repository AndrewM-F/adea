import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

import { PUBLIC_ENV_NAMES } from '../../apps/web/start/client-policy.ts'
import {
  buildTasks,
  checkoutIdentity,
  discoverWorkspaces,
  taskCacheSetting,
  GLOBAL_INPUTS,
  PACKAGE_RULES,
  TEST_INPUTS,
  VOLATILE_INPUTS,
} from './orch-graph.ts'

const root = resolve(import.meta.dir, '../..')
test('uncached validation is explicit', () => {
  expect(taskCacheSetting({})).toBeUndefined()
  expect(taskCacheSetting({ ADEA_TASK_CACHE: 'default' })).toBeUndefined()
  expect(taskCacheSetting({ ADEA_TASK_CACHE: 'off' })).toBe(false)
  expect(() => taskCacheSetting({ ADEA_TASK_CACHE: 'skip' })).toThrow()
})
const toolchain = 'test-toolchain'
const tasks = buildTasks(root, toolchain) as Record<
  string,
  {
    command: string
    dependsOn?: string[]
    cache: false | { input: unknown[]; output?: string[]; env?: string[]; untrackedEnv?: string[] }
  }
>
const workspaces = discoverWorkspaces(root)
const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]))

/** The manifests' own workspace dependencies, read independently of the generator. */
function directDependencies(dir: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
  return Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  }).filter((name) => byName.has(name))
}

function transitive(name: string, seen = new Set<string>()): Set<string> {
  for (const dependency of directDependencies(byName.get(name)!.dir)) {
    if (seen.has(dependency)) continue
    seen.add(dependency)
    transitive(dependency, seen)
  }
  return seen
}

const scripted = (script: string) => workspaces.filter((workspace) => workspace.scripts[script])
const task = (workspace: { short: string }, name: string) => `orch:${workspace.short}:${name}`
const inputsOf = (name: string) => {
  const cache = tasks[name]!.cache
  if (!cache) throw new Error(`${name} is uncached`)
  return cache.input.filter((entry): entry is string => typeof entry === 'string')
}

const junit = (name: string) =>
  '${ADEA_JUNIT_DIR:+--reporter=junit --reporter-outfile=$ADEA_JUNIT_DIR/unit-' + name + '.xml}'

describe('orch task graph mirrors the package manifests', () => {
  test('unit requires package tests and uncached coverage after shared outputs are ready', () => {
    expect(tasks['orch:unit'].dependsOn).toEqual(['orch:test', 'orch:coverage'])
    // auth and db run once, inside coverage, which runs their whole tests/unit suites.
    expect(tasks['orch:test'].dependsOn).not.toContain('orch:auth:test')
    expect(tasks['orch:test'].dependsOn).not.toContain('orch:db:test')
    expect(tasks['orch:auth:test']).toBeDefined()
    expect(tasks['orch:db:test']).toBeDefined()
    expect(tasks['orch:coverage']).toMatchObject({
      command:
        'bun run test:coverage ${ADEA_JUNIT_DIR:+--reporter=junit --reporter-outfile=$ADEA_JUNIT_DIR/unit-coverage.xml}',
      cache: false,
    })
    // Every unit suite can write its own JUnit file; the expansion is empty unless ADEA_JUNIT_DIR is set.
    expect(tasks['orch:desktop-watcher'].command).toEndWith(junit('desktop-watcher'))
    expect(tasks['orch:desktop:test'].command).toContain(junit('desktop'))
    const suites = (tasks['orch:test'].dependsOn ?? []).filter((name: string) =>
      name.endsWith(':test')
    )
    expect(suites.length).toBeGreaterThan(5)
    for (const name of suites) {
      expect(tasks[name].command).toContain(junit(name.split(':')[1]))
    }
    expect(tasks['orch:coverage'].dependsOn).toContain('orch:build')
    expect(tasks['orch:coverage'].dependsOn).toContain('orch:web:test')
    expect(tasks['orch:coverage'].dependsOn).toContain('orch:desktop-watcher')
    expect(tasks['orch:desktop:test'].dependsOn).toContain('orch:desktop-watcher')
    // The watcher has its own task and the real Pi host files run in adea:desktop-tools.
    // No other desktop test may disappear from the unit report.
    expect(byName.get('@adea-ai/desktop')!.scripts.test).not.toContain('--path-ignore-patterns')
    expect(tasks['orch:desktop:test'].command.match(/--path-ignore-patterns=\S+/g)).toEqual([
      '--path-ignore-patterns="**/git-status-watcher.test.ts"',
      '--path-ignore-patterns="**/local-agent-live.test.ts"',
      '--path-ignore-patterns="**/local-agent-pi-agents-live.test.ts"',
      '--path-ignore-patterns="**/pi-store-transition-live.test.ts"',
    ])
    expect(tasks['orch:desktop-watcher'].command).toContain('tests/git-status-watcher.test.ts')
  })

  test('has a build, typecheck, lint and test task for exactly the packages that define the script', () => {
    for (const script of ['build', 'typecheck', 'lint', 'test']) {
      const expected = scripted(script).map((workspace) => task(workspace, script))
      const actual = Object.keys(tasks).filter((name) =>
        new RegExp(`^orch:(?!(?:bundle-)?deps-of-|desktop-client-deps:)[^:]+:${script}$`).test(name)
      )
      expect(actual.toSorted(), script).toEqual(expected.toSorted())
      expect(tasks[`orch:${script}`], script).toMatchObject({ command: 'node -e 0', cache: false })
      // orch:test leaves out the packages whose whole suite test:coverage runs (PACKAGE_RULES.testedByCoverage).
      const grouped =
        script === 'test'
          ? expected.filter((name) => !['orch:auth:test', 'orch:db:test'].includes(name))
          : expected
      expect(tasks[`orch:${script}`]!.dependsOn!.toSorted(), script).toEqual(grouped.toSorted())
    }
  })

  test('build and typecheck wait for the build of every workspace dependency (^build)', () => {
    for (const script of ['build', 'typecheck']) {
      for (const workspace of scripted(script)) {
        const expected = directDependencies(workspace.dir)
          .map((name) => byName.get(name)!)
          .filter((dependency) => dependency.scripts.build)
          .map((dependency) => task(dependency, 'build'))
        const dependsOn = tasks[task(workspace, script)]!.dependsOn!
        expect(
          dependsOn.filter((name) => name !== 'orch:toolchain').toSorted(),
          workspace.name
        ).toEqual(expected.toSorted())
      }
    }
  })

  test('lint has no dependencies; test waits for the own build, or the dependency builds when there is none', () => {
    for (const workspace of scripted('lint')) {
      expect(tasks[task(workspace, 'lint')]!.dependsOn, workspace.name).toEqual(['orch:toolchain'])
    }
    for (const workspace of scripted('test')) {
      // apps/desktop has no build but imports its dependencies' dist, so the race with their builds is closed.
      const expected = workspace.scripts.build
        ? [task(workspace, 'build')]
        : [...transitive(workspace.name)]
            .map((name) => byName.get(name)!)
            .filter((dep) => dep.scripts.build)
            .map((dep) => task(dep, 'build'))
            .toSorted()
      const dependsOn = tasks[task(workspace, 'test')]!.dependsOn!
      if (workspace.dir === 'apps/desktop') {
        expected.push('orch:desktop-watcher')
        // Desktop tests import apps/web source, so they also wait for the web app's dependency builds.
        const web = [...byName.values()].find((candidate) => candidate.dir === 'apps/web')!
        for (const name of transitive(web.name)) {
          const dep = byName.get(name)!
          if (dep.scripts.build && !expected.includes(task(dep, 'build'))) {
            expected.push(task(dep, 'build'))
          }
        }
      }
      expect(
        dependsOn.filter((name) => name !== 'orch:toolchain').toSorted(),
        workspace.name
      ).toEqual(expected.toSorted())
    }
  })

  test('every cached task is gated by the toolchain check and carries its id', () => {
    expect(tasks['orch:toolchain']).toMatchObject({ cache: false })
    for (const [name, definition] of Object.entries(tasks)) {
      if (!definition.cache || name === 'orch:toolchain') continue
      expect(definition.dependsOn, name).toContain('orch:toolchain')
      const clean =
        process.platform === 'win32'
          ? 'node scripts/orch-clean-env\\.mjs FORCE_COLOR'
          : 'env -u FORCE_COLOR'
      expect(definition.command, name).toMatch(
        new RegExp(`^ORCH_TOOLCHAIN=${toolchain}( ORCH_CHECKOUT=[0-9a-f]{16})? ${clean} `)
      )
    }
  })

  test('Windows cached tasks use the native environment launcher and fingerprint its source', () => {
    const windows = buildTasks(root, toolchain, 'win32') as typeof tasks
    const posix = buildTasks(root, toolchain, 'linux') as typeof tasks
    for (const [name, definition] of Object.entries(windows)) {
      if (!definition.cache) continue
      expect(definition.command, name).toContain(
        'node scripts/orchestration/orch-clean-env.ts FORCE_COLOR'
      )
      expect(definition.command, name).not.toContain(' env -u ')
      expect(definition.cache.input, name).toContain('scripts/orchestration/orch-clean-env.ts')
      expect(definition.dependsOn, name).toContain('orch:toolchain')
      expect(posix[name]!.command, name).toContain('env -u FORCE_COLOR')
    }
    expect(windows['orch:web:build']!.command).toContain('VP_RUN_NODE_CLIENT_PATH -- bun run')
  })

  test('builds restore dist, and the desktop suite stays uncached for its loader assertions', () => {
    for (const workspace of scripted('build')) {
      const cache = tasks[task(workspace, 'build')]!.cache
      expect(cache && cache.output, workspace.name).toEqual([`${workspace.dir}/dist/**`])
    }
    expect(tasks['orch:desktop:test']!.cache).toBe(false)
    expect(tasks['orch:desktop:test']!.dependsOn).toContain('orch:dev-view:build')
    // Desktop tests import apps/web source, so the web app's dependency builds come first too.
    expect(tasks['orch:desktop:test']!.dependsOn).toContain('orch:workspace-ui:build')
    expect(PACKAGE_RULES['apps/desktop']!.uncachedTest).toBe(true)
  })

  test('a test script that preloads the shared Solid transform keys its cache on the lockfile', () => {
    // The transform ships in `@adea-ai/ui`, so the installed version (pinned in bun.lock) is its input.
    let preloading = 0
    for (const workspace of scripted('test')) {
      if (!workspace.scripts.test!.includes('@adea-ai/ui/testing/solid-transform')) continue
      preloading++
      const cache = tasks[task(workspace, 'test')]!.cache
      if (cache) expect(cache.input, workspace.name).toContain('bun.lock')
    }
    expect(preloading).toBeGreaterThan(0)
  })

  test('a build-less test consumer waits for builds behind a build-less dependency', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'orch-buildless-'))
    try {
      const write = (dir: string, manifest: object) => {
        mkdirSync(join(fixture, dir), { recursive: true })
        writeFileSync(join(fixture, dir, 'package.json'), JSON.stringify(manifest))
      }
      write('packages/lib', { name: '@fixture/lib', scripts: { build: 'true', test: 'true' } })
      write('packages/glue', { name: '@fixture/glue', dependencies: { '@fixture/lib': '*' } })
      write('apps/shell', {
        name: '@fixture/shell',
        dependencies: { '@fixture/glue': '*' },
        scripts: { test: 'true' },
      })
      const graph = buildTasks(fixture, toolchain) as typeof tasks
      expect(graph['orch:shell:test']!.dependsOn).toContain('orch:lib:build')
      expect(graph['orch:shell:test']!.dependsOn).toContain('orch:toolchain')
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  test('deps-of tasks build exactly the transitive workspace dependencies', () => {
    for (const workspace of workspaces) {
      const expected = [...transitive(workspace.name)]
        .map((name) => byName.get(name)!)
        .filter((dependency) => dependency.scripts.build)
        .map((dependency) => task(dependency, 'build'))
      const aggregate = tasks[`orch:deps-of-${workspace.short}:build`]
      if (expected.length === 0) expect(aggregate, workspace.name).toBeUndefined()
      else expect(aggregate!.dependsOn!.toSorted(), workspace.name).toEqual(expected.toSorted())
    }
    // The set `turbo run build --filter=@adea-ai/web^...` selected, which the lanes still build first.
    expect(tasks['orch:deps-of-web:build']!.dependsOn).not.toContain('orch:web:build')
  })

  test('the web bundle waits only for the builds Vite reads, never a Solid source package', () => {
    const web = byName.get('@adea-ai/web')!
    const solidSource = (name: string) =>
      JSON.stringify(byName.get(name)!.manifest.exports ?? {}).includes('"solid"')
    const expected = [...transitive(web.name)]
      .filter((name) => byName.get(name)!.scripts.build && !solidSource(name))
      .map((name) => task(byName.get(name)!, 'build'))
      .toSorted()
    const bundle = tasks['orch:bundle-deps-of-web:build']!
    expect(bundle.cache).toBe(false)
    expect(bundle.dependsOn!.toSorted()).toEqual(expected)
    // The Solid packages compile from source in the bundle; their library builds would be wasted work.
    for (const name of [
      'dev-view',
      'workspace-ui',
      'data',
      'ui',
      'audio',
      'workspace-nav',
      'state',
    ])
      expect(bundle.dependsOn).not.toContain(`orch:${name}:build`)
    // Each bundled build still orders after the builds its own declarations need.
    for (const name of bundle.dependsOn!)
      for (const dep of tasks[name]!.dependsOn!.filter((entry) => entry !== 'orch:toolchain'))
        expect(bundle.dependsOn, `${name} needs ${dep}`).toContain(dep)
  })

  test('the desktop client lane builds the web bundle inputs plus the shell dependencies', () => {
    const desktop = tasks['orch:desktop-client-deps:build']!.dependsOn!
    const union = new Set([
      ...tasks['orch:bundle-deps-of-web:build']!.dependsOn!,
      ...tasks['orch:deps-of-desktop:build']!.dependsOn!,
    ])
    expect(desktop.toSorted()).toEqual([...union].toSorted())
    expect(desktop).not.toContain('orch:workspace-ui:build')
  })

  test('a solid condition is found at any depth of the exports map', async () => {
    const { exportsSolidSource } = await import('./orch-graph.ts')
    expect(exportsSolidSource({ exports: { '.': { solid: './src/index.ts' } } })).toBe(true)
    expect(exportsSolidSource({ exports: { './a': { types: 'x', import: 'y' } } })).toBe(false)
    expect(exportsSolidSource({})).toBe(false)
  })

  test('the Bun-loaded files every test depends on are inputs of every cached task', () => {
    for (const path of ['bunfig.toml', 'bun.lock']) expect(GLOBAL_INPUTS).toContain(path)
    expect(TEST_INPUTS).toContain('scripts/orchestration/test-target-preload.ts')
    for (const workspace of scripted('test')) {
      const name = task(workspace, 'test')
      if (!tasks[name]!.cache) continue
      for (const path of TEST_INPUTS) expect(inputsOf(name), name).toContain(path)
    }
    for (const [name, definition] of Object.entries(tasks)) {
      if (!definition.cache || name === 'orch:toolchain') continue
      for (const path of GLOBAL_INPUTS) expect(inputsOf(name), name).toContain(path)
    }
  })

  test('each shared Solid library build keys its cache on the shared Vite config', () => {
    for (const name of ['audio', 'data', 'ui', 'workspace-nav', 'workspace-ui']) {
      expect(inputsOf(`orch:${name}:build`), name).toContain(
        'scripts/build/solid-library-vite-config.mts'
      )
    }
    expect(inputsOf('orch:dev-view:build')).not.toContain(
      'scripts/build/solid-library-vite-config.mts'
    )
  })

  test('the web build leaves out only the listings of the directories it generates into', () => {
    const inputs = inputsOf('orch:web:build')
    // Exact directory paths only; the `/**` exclusions are the generated files below them.
    const exact = inputs.filter((input) => input.startsWith('!') && !input.includes('*'))
    expect(exact.toSorted()).toEqual([
      '!apps/web',
      '!apps/web/public',
      '!node_modules',
      '!node_modules/.vite-temp',
    ])
    // The files stay inputs: only the exact directory paths are excluded.
    for (const path of ['scripts/build/assets/sync-assets.ts', 'bun.lock'])
      expect(inputs).toContain(path)
    expect(inputsOf('orch:ui:build').some((input) => input.startsWith('!apps/web'))).toBe(false)
  })

  test('the volatile node_modules paths are excluded from every cached task, and nothing else is', () => {
    expect(VOLATILE_INPUTS).toEqual([
      '!node_modules',
      '!node_modules/.vite-temp',
      '!node_modules/.vite-temp/**',
    ])
    for (const [name, definition] of Object.entries(tasks)) {
      if (!definition.cache || name === 'orch:toolchain') continue
      for (const path of VOLATILE_INPUTS) expect(inputsOf(name), name).toContain(path)
      expect(inputsOf(name), name).toContain('bun.lock')
    }
  })
})

function testFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
    if (entry === 'node_modules' || entry === 'dist') continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) found.push(...testFiles(path))
    else if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry)) found.push(path)
  }
  return found
}

describe('a package test task lists what its tests read outside the package', () => {
  // Bun's reads are invisible to Vite Task's tracking, so a relative path that leaves the package must be
  // covered by the test task's explicit inputs, or an edit there would replay a stale result.
  test('relative paths out of a package are covered by its test inputs', () => {
    const uncovered: string[] = []
    for (const workspace of scripted('test')) {
      if (!tasks[task(workspace, 'test')]!.cache) continue
      const globs = inputsOf(task(workspace, 'test')).filter((entry) => !entry.startsWith('!'))
      const excluded = inputsOf(task(workspace, 'test'))
        .filter((entry) => entry.startsWith('!'))
        .map((entry) => new Bun.Glob(entry.slice(1)))
      const included = globs.map((entry) => new Bun.Glob(entry))
      const covered = (path: string) =>
        included.some((glob) => glob.match(path)) && !excluded.some((glob) => glob.match(path))
      for (const dirName of ['test', 'tests', 'start']) {
        for (const file of testFiles(join(root, workspace.dir, dirName))) {
          // Integration suites need a database and are not part of the `test` script.
          if (file.includes('/integration/')) continue
          const source = readFileSync(file, 'utf8')
          const targets = new Set<string>()
          // `../x` from the test file, and `apps/x`, `packages/x`, ... from the repository root.
          for (const [, literal] of source.matchAll(/['"`](\.\.\/[^'"`\s$]*)['"`]/g)) {
            const resolved = resolve(dirname(file), literal!)
            if (existsSync(resolved)) targets.add(relative(root, resolved))
          }
          for (const [, literal] of source.matchAll(
            /['"`]((?:apps|packages|scripts|docs|infra|\.github)\/[\w./@-]*)/g
          )) {
            if (existsSync(resolve(root, literal!))) targets.add(literal!.replace(/\/$/, ''))
          }
          for (const target of targets) {
            if (target === '' || target.startsWith('..') || target.startsWith(`${workspace.dir}/`))
              continue
            // A directory target is covered when a file below it is.
            const probe = /\.[a-z]+$/.test(target) ? target : `${target}/x`
            if (!covered(probe) && !covered(target))
              uncovered.push(`${relative(root, file)} -> ${target}`)
          }
        }
      }
    }
    expect(uncovered).toEqual([])
  })

  test('the ui boundary test sources are explicit inputs', () => {
    const inputs = inputsOf('orch:ui:test')
    for (const path of PACKAGE_RULES['packages/ui']!.test!) expect(inputs).toContain(path)
  })
})

test('cached test tasks receive the CI test timeout', () => {
  // Vite Task gives a cached task only declared and default variables, so without this the package test scripts'
  // --timeout=${ADEA_TEST_TIMEOUT_MS:-5000} fall back to 5 seconds in CI.
  const cachedTests = Object.entries(tasks).filter(
    ([name, definition]) => name.endsWith(':test') && definition.cache !== false
  )
  expect(cachedTests.length).toBeGreaterThan(0)
  for (const [name, definition] of cachedTests) {
    if (definition.cache === false) continue
    expect(definition.cache.untrackedEnv ?? [], name).toContain('ADEA_TEST_TIMEOUT_MS')
    expect(definition.cache.untrackedEnv ?? [], name).toContain('BUN_OPTIONS')
    expect(definition.cache.env ?? [], name).not.toContain('ADEA_TEST_TIMEOUT_MS')
  }
})

describe('the web build declares everything it reads that no glob can see', () => {
  const web = 'orch:web:build'
  const declaredEnv = () => {
    const cache = tasks[web]!.cache
    if (!cache) throw new Error('uncached')
    return cache.env ?? []
  }

  test('every build-time public value is declared env', () => {
    for (const name of PUBLIC_ENV_NAMES) expect(declaredEnv(), name).toContain(name)
  })

  test('every module the asset staging scripts import is an input of the web build', () => {
    const inputs = new Set(inputsOf(web))
    const seen = new Set<string>()
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const source = readFileSync(join(root, file), 'utf8')
      for (const match of source.matchAll(/(?:from\s+|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
        visit(relative(root, resolve(root, dirname(file), match[1]!)))
      }
    }
    visit('scripts/build/assets/sync-assets.ts')
    for (const file of seen) expect(inputs.has(file), file).toBe(true)
  })

  test('only the path-sensitive web build carries its checkout identity in its cached command', () => {
    const graph = buildTasks(root, toolchain) as typeof tasks
    expect(PACKAGE_RULES['apps/web']!.pathSensitive).toBe(true)
    expect(graph[web]!.command).toContain(`ORCH_CHECKOUT=${checkoutIdentity(root)} `)
    for (const [name, definition] of Object.entries(graph)) {
      if (name === web || !definition.cache) continue
      expect(definition.command, name).not.toContain('ORCH_CHECKOUT')
    }
  })

  test('the checkout identity is the canonical path: an alias of the checkout has the same identity, another path does not', () => {
    const base = mkdtempSync(join(tmpdir(), 'orch-identity-'))
    try {
      const alias = join(base, 'alias')
      const other = join(base, 'other')
      symlinkSync(root, alias)
      mkdirSync(other)
      expect(checkoutIdentity(alias)).toBe(checkoutIdentity(root))
      expect(checkoutIdentity(other)).not.toBe(checkoutIdentity(root))
      expect(checkoutIdentity(root)).toMatch(/^[0-9a-f]{16}$/)
      expect(buildTasks(alias, toolchain)[web]!.command).toBe(
        buildTasks(root, toolchain)[web]!.command
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

const stripJsonc = (text: string) => text.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')
// The tsconfig each workspace's `typecheck` script names (`-p` or the package default).
const configOf = (workspace: { dir: string; scripts: Record<string, string | undefined> }) => {
  const project = /-p\s+(\S+)/.exec(workspace.scripts.typecheck ?? '')?.[1]
  return join(workspace.dir, project ?? 'tsconfig.json')
}

const chain = (file: string, seen = new Set<string>()): Set<string> => {
  if (seen.has(file)) return seen
  seen.add(file)
  const parsed = JSON.parse(stripJsonc(readFileSync(join(root, file), 'utf8'))) as {
    extends?: string | string[]
  }
  for (const parent of [parsed.extends ?? []].flat()) {
    if (!parent.startsWith('.')) continue
    chain(relative(root, resolve(root, dirname(file), parent)), seen)
  }
  return seen
}

describe('every tsconfig a typecheck loads is an explicit input (a Bun-run checker does not report its reads)', () => {
  test('the extends chain of each typechecked workspace is covered by the task inputs', () => {
    for (const workspace of scripted('typecheck')) {
      const config = configOf(workspace)
      if (!existsSync(join(root, config))) continue
      const inputs = new Set(inputsOf(task(workspace, 'typecheck')))
      for (const file of chain(config)) {
        const inPackage = file.startsWith(`${workspace.dir}/`)
        expect(inPackage || inputs.has(file), `${workspace.name}: ${file}`).toBe(true)
      }
    }
  })
})
