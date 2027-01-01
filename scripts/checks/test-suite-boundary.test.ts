import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext as vmRunInNewContext } from 'node:vm'
import { Effect } from 'effect'

import { E2E_DEV_SERVER_SPECS } from '../e2e/e2e-dev-server-specs.ts'
import { E2E_NOT_IN_LANE, e2eLaneSpecs, e2eSpecFiles } from '../e2e/e2e-inventory.ts'
import { hostSync, runHostSync } from '../tooling/host-effect.ts'

const runInNewContext = (script: string, context: Record<string, unknown>) =>
  vmRunInNewContext(script, { Effect, hostSync, runHostSync, ...context })

const root = resolve(import.meta.dir, '../..')
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
  devDependencies: Record<string, string>
}

// scripts/e2e/e2e-playwright.ts as a script for runInNewContext: its imports become context values
// (spawnSync is the test's own; readFileSync reads from the repository root, as the runner does).
function e2eRunnerScript() {
  const source = readFileSync(resolve(root, 'scripts/e2e/e2e-playwright.ts'), 'utf8')
    .replace("import { spawnSync } from 'node:child_process'", '')
    .replace("import { readFileSync } from 'node:fs'", '')
    .replace("import { Effect } from 'effect'", '')
    .replace("import { hostSync, runHostSync } from '../tooling/host-effect.ts'", '')
    .replace(
      "import { E2E_DEV_SERVER_SPECS } from './e2e-dev-server-specs.ts'",
      `const E2E_DEV_SERVER_SPECS = ${JSON.stringify(E2E_DEV_SERVER_SPECS)}`
    )
    .replace(
      "import { e2eLaneSpecs } from './e2e-inventory.ts'",
      `const e2eLaneSpecs = () => ${JSON.stringify(e2eLaneSpecs(root))}`
    )
  // The runner is TypeScript and runInNewContext executes JavaScript: strip the types last.
  return new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
}
const runnerReadFileSync = (path: string, encoding: BufferEncoding) =>
  readFileSync(resolve(root, path), encoding)

// A Vite instance that writes its optimizer cache into a private temporary directory.
function expectPrivateViteCache(source: string) {
  expect(source).toContain('    cacheDir,\n')
  expect(source).toMatch(/cacheDir = mkdtempSync\(join\(tmpdir\(\), /)
  expect(source).toContain('rmSync(cacheDir, { recursive: true, force: true })')
}

describe('test suite boundaries', () => {
  test('pulls every CI PostgreSQL service through the Dependency Proxy, pinned by digest', () => {
    const ci = readFileSync(resolve(root, '.gitlab-ci.yml'), 'utf8')
    const images = [...ci.matchAll(/name: (\S*postgres:\S+)/g)].map((match) => match[1]!)
    expect(images.length).toBeGreaterThanOrEqual(3)
    for (const image of images) {
      expect(image).toMatch(
        /^\$\{CI_DEPENDENCY_PROXY_GROUP_IMAGE_PREFIX\}\/postgres:[\w.-]+@sha256:[0-9a-f]{64}$/
      )
    }
  })

  test('builds the data consumer state dependency before integration route-flow tests', () => {
    const runner = readFileSync(resolve(root, 'scripts/ci/test-integration.ts'), 'utf8')
    const routeFlow = runner.slice(runner.indexOf('if (plan.routeFiles.length > 0)'))
    const stateBuild = routeFlow.indexOf(
      "run('bun', ['run', '--cwd', 'packages/state', 'build'], process.env)"
    )
    const routeTests = routeFlow.indexOf('...plan.routeFiles.map((file) => resolve(root, file))')
    expect(stateBuild).toBeGreaterThanOrEqual(0)
    expect(routeTests).toBeGreaterThan(stateBuild)
  })

  test('loads the Solid test transform for the integration route-flow run', () => {
    const runner = readFileSync(resolve(root, 'scripts/ci/test-integration.ts'), 'utf8')
    const routeFlow = runner.slice(runner.indexOf('if (plan.routeFiles.length > 0)'))
    const routeRun = routeFlow.slice(0, routeFlow.indexOf('environment\n      )'))
    // Route modules reach `.tsx`; Bun's default JSX transform links those as dev JSX that solid-js cannot export, so the
    // run needs the same CLI preload as the package `test` scripts (the root bunfig line is guard-pinned).
    expect(routeRun).toContain("'--preload',")
    expect(routeRun).toContain("'@adea-ai/ui/testing/solid-transform'")
    expect(routeRun.indexOf("'--preload',")).toBeLessThan(
      routeRun.indexOf('...plan.routeFiles.map((file) => resolve(root, file))')
    )
  })

  test('installs locked Playwright before downloading browsers for the Start host', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(
        resolve(root, 'scripts/fixtures/retired-github-workflows/tanstack-start.yml'),
        'utf8'
      )
    ) as {
      jobs: {
        gate: {
          steps: {
            name?: string
            run?: string
            id?: string
            background?: boolean
            'wait-all'?: boolean
          }[]
        }
      }
    }
    const steps = workflow.jobs.gate.steps
    const dependencies = steps.findIndex((step) => step.run === 'bun install --frozen-lockfile')
    const browser = steps.findIndex((step) => step.id === 'playwright-install')
    const fixture = steps.findIndex((step) => step.id === 'stream-disconnect')
    const suite = steps.findIndex((step) => step.run?.includes('start:test:browser'))
    const joins = steps.flatMap((step, index) => (step['wait-all'] === true ? [index] : []))

    expect(dependencies).toBeGreaterThanOrEqual(0)
    expect(browser).toBeGreaterThan(dependencies)
    expect(steps[browser]!.background).toBe(true)
    expect(steps[fixture]!.background).toBe(true)
    // The first join closes the browser download before the fixture starts, so it only ever waits
    // for Playwright; the second joins the fixture after the suite, before the evidence upload.
    expect(joins).toHaveLength(2)
    expect(joins[0]).toBeGreaterThan(browser)
    expect(joins[0]).toBeLessThan(fixture)
    expect(suite).toBeGreaterThan(joins[0]!)
    expect(joins[1]).toBeGreaterThan(suite)
  })

  test('runs every start:verify check and both local suites in the Start host lane', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(
        resolve(root, 'scripts/fixtures/retired-github-workflows/tanstack-start.yml'),
        'utf8'
      )
    ) as {
      jobs: { gate: { steps: { run?: string; id?: string; 'wait-all'?: boolean }[] } }
    }
    const steps = workflow.jobs.gate.steps
    const web = JSON.parse(readFileSync(resolve(root, 'apps/web/package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    // The lane splits these scripts into steps; a check added to them must be added here too.
    expect(web.scripts['start:verify']).toBe(
      'bun run start:test && bun run build && bun run typecheck && bun run start:check-bundle'
    )
    expect(web.scripts['start:test:local']).toBe(
      'bun run start:test:browser && bun run start:test:disconnect'
    )
    const index = (run: string) => steps.findIndex((step) => step.run === run)
    const build = index('bun run build:cloudflare')
    expect(build).toBeGreaterThanOrEqual(0)
    for (const script of ['start:test', 'typecheck', 'start:check-bundle', 'start:test:browser'])
      expect(index(`bun run --cwd apps/web ${script}`)).toBeGreaterThan(build)
    const disconnect = steps.findIndex((step) => step.id === 'stream-disconnect')
    expect(steps[disconnect]?.run).toBe('bun run --cwd apps/web start:test:disconnect')
    expect(disconnect).toBeGreaterThan(build)
    // The fixture is joined (wait-all) after every foreground check, right before the evidence
    // upload, so its failure fails the lane.
    expect(steps.findLastIndex((step) => step['wait-all'] === true)).toBe(steps.length - 2)
    expect(steps.findLastIndex((step) => step['wait-all'] === true)).toBeGreaterThan(disconnect)
  })

  test('exposes Code Foundry entry points for every test category', () => {
    expect(packageJson.scripts.test).toBe('bun run test:unit')
    // CI caps how many suites run at once to the unit container's CPUs (ADEA_TEST_CONCURRENCY). The
    // web bundle goes first, on its own, and orch:unit replays it: bundling beside the workspace-ui
    // suite took more than the container's 4 GB and the suite was killed (adea job 19455858048).
    expect(packageJson.scripts['test:unit']).toBe(
      'vp run orch:web:build && bun scripts/orchestration/run-with-defaults.ts ADEA_TEST_CONCURRENCY=4 -- vp run --concurrency-limit {ADEA_TEST_CONCURRENCY} orch:unit'
    )
    expect(packageJson.scripts['test:integration']).toBe(
      'bun scripts/ci/integration-shard-entry.ts'
    )
    const localValidation = readFileSync(resolve(root, '.github/code-foundry.yml'), 'utf8')
    expect(localValidation).toContain('features: validation,release')
    const localRunner = readFileSync(resolve(root, 'scripts/ci/test-integration.ts'), 'utf8')
    const captureImports =
      /import\s*\{([^}]+)\}\s*from ['"]\.\.\/smoke\/capture-provisioning\.ts['"]/u.exec(
        localRunner
      )?.[1]
    const captureMembers = captureImports?.split(',').map((member) => member.trim()) ?? []
    expect(captureMembers).toContain('captureProvisioningDatabaseUrlVariable')
    expect(captureMembers).toContain('startCaptureProvisioning')
    expect(localRunner).toMatch(
      /captureProvisioning = startCaptureProvisioning\(\s*\(handle\) => \{/
    )
    expect(localRunner).toContain(
      'environment[captureProvisioningDatabaseUrlVariable] = captureProvisioning.databaseUrl'
    )
    const captureProvisioning = readFileSync(
      resolve(root, 'scripts/smoke/capture-provisioning.ts'),
      'utf8'
    )
    expect(captureProvisioning).toContain(
      "export const captureProvisioningDatabaseUrlVariable = 'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL'"
    )
    const integrationRunner = readFileSync(resolve(root, 'scripts/ci/test-integration.ts'), 'utf8')
    expect(integrationRunner).toContain('DATABASE_MIGRATION_URL')
    expect(integrationRunner).toContain("spawnSync('docker'")
    expect(integrationRunner).toContain("'compose'")
    // The package and route-flow locations live in the inventory module the runner imports.
    const integrationInventory = readFileSync(
      resolve(root, 'scripts/ci/integration-inventory.ts'),
      'utf8'
    )
    expect(integrationRunner).toContain("from './integration-inventory.ts'")
    expect(integrationInventory).toContain("'tests', 'integration'")
    expect(integrationInventory).toContain("'apps', 'web', 'test', 'integration'")
    expect(packageJson.scripts['test:e2e']).toBe('bun scripts/e2e/e2e-run.ts')
    expect(packageJson.scripts['test:e2e:dev-view-terminal']).toContain(
      'bun scripts/e2e/e2e-setup.ts &&'
    )
    const e2eRunner = readFileSync(resolve(root, 'scripts/e2e/e2e-run.ts'), 'utf8')
    const prepare = e2eRunner.indexOf('await Promise.allSettled(')
    const rejectFailures = e2eRunner.indexOf('if (failures.length) throw')
    const execute = e2eRunner.indexOf('await runInheritedCommand(')
    expect(prepare).toBeGreaterThanOrEqual(0)
    expect(rejectFailures).toBeGreaterThan(prepare)
    expect(execute).toBeGreaterThan(rejectFailures)
    // The Dev View chunk budget is a documented-raise ratchet, not a silent
    // dial: the check script carries the raise rationale, and this pin makes
    // any further raise a deliberate test edit.
    expect(packageJson.scripts['test:bundle:dev-view']).toContain(
      'node scripts/checks/check-dev-view-bundle.ts'
    )
    const bundleCheck = readFileSync(
      resolve(root, 'scripts/checks/check-dev-view-bundle.ts'),
      'utf8'
    )
    expect(bundleCheck).toContain('112 * 1024')
    expect(bundleCheck).toContain('34 * 1024')
    expect(bundleCheck).not.toContain('70 * 1024')
    // The visual pixel lane is a durable gate: the CI workflow must keep
    // running the workstation command against the committed baselines, and the
    // route/asset gate must keep booting the production build.
    expect(packageJson.scripts['test:e2e:visual']).toContain('conventional-workspace.spec.ts')
    const visualLane = readFileSync(
      resolve(root, 'scripts/fixtures/retired-github-workflows/visual-lane.yml'),
      'utf8'
    )
    expect(visualLane).toContain('bun run test:e2e:visual')
    expect(visualLane).toContain(
      'mcr.microsoft.com/playwright:v' + packageJson.devDependencies['@playwright/test'] + '-noble'
    )
    const startHostLane = readFileSync(
      resolve(root, 'scripts/fixtures/retired-github-workflows/tanstack-start.yml'),
      'utf8'
    )
    expect(startHostLane).toContain('start:check-routes')
    const playwrightConfig = readFileSync(resolve(root, 'playwright.config.ts'), 'utf8')
    expect(playwrightConfig).toContain("'--use-angle=metal'")
    expect(playwrightConfig).toContain('const headless = process.env.PLAYWRIGHT_HEADLESS')
    expect(playwrightConfig).toContain('headless,')
    expect(packageJson.scripts.release).toBeUndefined()
    expect(packageJson.scripts['test:smoke']).toBeUndefined()
    expect(packageJson.scripts['native:smoke']).toBeUndefined()
  })

  test('retains GitHub annotations and emits per-test E2E timing in CI', () => {
    const runner = e2eRunnerScript()
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      readFileSync: runnerReadFileSync,
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: { CI: 'true', E2E_SHARD_INDEX: '2', E2E_TOTAL_SHARDS: '4' } },
      console,
    })
    expect(calls[0].args).toContain('--reporter=github,list')
    expect(calls[0].args).not.toContain('--shard')
  })

  test('executes inventory and settings product coverage in the normal E2E shard', () => {
    const runner = e2eRunnerScript()
    const callsFor = (index: number, total: number) => {
      const calls: { command: string; args: string[] }[] = []
      runInNewContext(runner, {
        readFileSync: runnerReadFileSync,
        spawnSync: (command: string, args: string[]) => {
          calls.push({ command, args })
          return { status: 0 }
        },
        process: { env: { E2E_SHARD_INDEX: String(index), E2E_TOTAL_SHARDS: String(total) } },
        console,
      })
      return calls
    }
    const unsharded = callsFor(1, 1)[0].args.filter((arg) => arg.startsWith('apps/web/e2e/'))
    // conventional-workspace runs whole, never as a line-selected probe.
    const conventional = 'apps/web/e2e/conventional-workspace.spec.ts'
    expect(unsharded.filter((arg) => arg.startsWith(conventional))).toEqual([conventional])
    expect(unsharded).toContain('apps/web/e2e/runtime-inventory.spec.ts')
    expect(unsharded).toContain('apps/web/e2e/workspace-settings.spec.ts')
    for (let total = 2; total <= 8; total++) {
      const selected: string[] = []
      let conventionalCalls = 0
      for (let index = 1; index <= total; index++) {
        const calls = callsFor(index, total)
        expect(calls[0].args).not.toContain('--shard')
        const slice = calls[0].args.filter((arg) => arg.startsWith('apps/web/e2e/'))
        expect(slice.length).toBeGreaterThan(0)
        selected.push(...slice)
        expect(calls).toHaveLength(1)
        conventionalCalls += slice.filter((arg) => arg.startsWith(conventional)).length
      }
      expect(selected.toSorted()).toEqual(unsharded.toSorted())
      expect(new Set(selected).size).toBe(unsharded.length)
      expect(conventionalCalls).toBe(1)
    }
  })

  test('keeps the direct-session handoff journey (#1177) in the normal E2E shard', () => {
    const runner = e2eRunnerScript()
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      readFileSync: runnerReadFileSync,
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: {} },
      console,
    })
    const journeys = calls.find(
      ({ command, args }) =>
        command === 'playwright' && args.includes('apps/web/e2e/direct-session-handoff.spec.ts')
    )
    expect(journeys).toBeDefined()
  })

  test('keeps the cross-product session journeys (#1223) in the normal E2E shard', () => {
    const runner = e2eRunnerScript()
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      readFileSync: runnerReadFileSync,
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: {} },
      console,
    })
    const journeys = calls.find(
      ({ command, args }) =>
        command === 'playwright' && args.includes('apps/web/e2e/chat-continuity.spec.ts')
    )
    expect(journeys).toBeDefined()
    expect(journeys!.args).toContain('apps/web/e2e/workspace-project-placement.spec.ts')
  })

  test('keeps the archive lifecycle coverage (#1175) in the normal E2E shard', () => {
    const runner = e2eRunnerScript()
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      readFileSync: runnerReadFileSync,
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: {} },
      console,
    })
    const main = calls.find(
      ({ command, args }) =>
        command === 'playwright' &&
        args.includes('apps/web/e2e/workspace-archive-lifecycle.spec.ts')
    )
    expect(main).toBeDefined()
    expect(main!.args).toContain('apps/web/e2e/workspace-archive-settings.spec.ts')
  })

  test('keeps the Home readiness, lead readiness and same-session specs (#1214, #1211, #1173) in the normal E2E shard', () => {
    const runner = e2eRunnerScript()
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      readFileSync: runnerReadFileSync,
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: {} },
      console,
    })
    const main = calls.find(
      ({ command, args }) =>
        command === 'playwright' && args.includes('apps/web/e2e/home-readiness-real.spec.ts')
    )
    expect(main).toBeDefined()
    for (const spec of [
      'apps/web/e2e/home-readiness-real.spec.ts',
      'apps/web/e2e/workspace-lead-entry.spec.ts',
      'apps/web/e2e/agent-dev-same-session.spec.ts',
      'apps/web/e2e/dev-child-cancel.spec.ts',
    ]) {
      expect(main!.args.filter((arg) => arg === spec)).toHaveLength(1)
      expect(existsSync(resolve(root, spec))).toBeTrue()
    }
  })

  test('keeps the workspace creation-draft browser specs in the normal E2E shard exactly once', () => {
    const runner = e2eRunnerScript()
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      readFileSync: runnerReadFileSync,
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: {} },
      console,
    })
    const suite = calls.find(
      ({ command, args }) =>
        command === 'playwright' && args.includes('apps/web/e2e/workspace-nav.spec.ts')
    )
    expect(suite).toBeDefined()
    for (const spec of [
      'apps/web/e2e/workspace-nav.spec.ts',
      'apps/web/e2e/workspace-creation-owner.spec.ts',
    ]) {
      expect(suite!.args.filter((arg) => arg === spec)).toHaveLength(1)
    }
  })

  test('requires the lead role and payer specs in the normal E2E selection, connected proof opt-in', () => {
    const runner = e2eRunnerScript()
    // The main suite is the first Playwright call of each shard; across all
    // shards of a run it must select both lead specs.
    for (const total of [1, 2, 4]) {
      const selected: string[] = []
      for (let index = 1; index <= total; index++) {
        const calls: { command: string; args: string[] }[] = []
        runInNewContext(runner, {
          readFileSync: runnerReadFileSync,
          spawnSync: (command: string, args: string[]) => {
            calls.push({ command, args })
            return { status: 0 }
          },
          process: { env: { E2E_SHARD_INDEX: String(index), E2E_TOTAL_SHARDS: String(total) } },
          console,
        })
        expect(calls[0].command).toBe('playwright')
        selected.push(...calls[0].args)
      }
      expect(selected).toContain('apps/web/e2e/workspace-guest.spec.ts')
      expect(selected).toContain('apps/web/e2e/lead-role-choices.spec.ts')
      expect(selected).toContain('apps/web/e2e/lead-payer-journey.spec.ts')
    }
    for (const spec of ['lead-role-choices', 'lead-payer-journey']) {
      expect(existsSync(resolve(root, `apps/web/e2e/${spec}.spec.ts`))).toBeTrue()
    }
  })

  test('keeps the lead E2E fixture servers off the managed dev server cache', () => {
    // A second Vite instance that shares node_modules/.vite rewrites the dependency hashes the
    // running app already requested, and the app then fails with a 504 Outdated Optimize Dep.
    for (const spec of ['lead-turn-controls', 'message-composer']) {
      expectPrivateViteCache(readFileSync(resolve(root, `apps/web/e2e/${spec}.spec.ts`), 'utf8'))
    }
    // These fixtures are built once per file by the bundled harness server, which keeps its own
    // private cache directory.
    for (const spec of ['lead-role-choices', 'lead-payer-journey', 'direct-session-handoff']) {
      const source = readFileSync(resolve(root, `apps/web/e2e/${spec}.spec.ts`), 'utf8')
      expect(source).toContain('await startBundledHarnessServer({')
      expect(source).not.toContain("from 'vite'")
    }
    expectPrivateViteCache(
      readFileSync(resolve(root, 'apps/web/e2e/helpers/bundled-harness-server.ts'), 'utf8')
    )
  })

  test('the E2E lane runs every spec, and none may be left out', () => {
    // A hand-written allowlist once left 58 specs out of every lane without anyone noticing. The lane
    // now finds its specs, so leaving one out takes an entry here, with the reason.
    const files = e2eSpecFiles(root)
    const lane = e2eLaneSpecs(root)
    const left = Object.keys(E2E_NOT_IN_LANE)
    for (const spec of left)
      expect({ spec, exists: files.includes(spec) }).toEqual({ spec, exists: true })
    for (const [spec, reason] of Object.entries(E2E_NOT_IN_LANE))
      expect({ spec, reason: reason.length > 20 }).toEqual({ spec, reason: true })
    expect(lane.filter((spec) => left.includes(spec))).toEqual([])
    expect([...lane, ...left].toSorted()).toEqual(files)
    // 42 when the list was written (Nov 18 2026), empty since every one was fixed. A failing spec
    // is fixed, never moved out of the lane.
    expect(left).toEqual([])
    // The runner reads the inventory instead of listing specs itself.
    const runner = readFileSync(resolve(root, 'scripts/e2e/e2e-playwright.ts'), 'utf8')
    expect(runner).toContain('const specs = e2eLaneSpecs()')
    expect(runner.match(/^ {2}'apps\/web\/e2e\/[\w./-]+\.spec\.ts',$/gm)).toBeNull()
  })

  test('E2E lane specs load their dev-server harnesses from the bundled build', () => {
    // A harness served by the app's dev server costs thousands of module requests per page load;
    // app-harness-test.ts answers that request with a harness built once per worker instead.
    // These keep the dev server: dev-add-project and workspace-updates count the dev server's own
    // module requests, and the other four still fail on the bundled build (font loads, a duplicate
    // Source control region, a missing branch tree item) until each is looked at on its own.
    // machines-and-sessions swaps one module for a simulated machine by its dev-server URL, which a
    // bundled build has no request for.
    const devServerOnly = new Set([
      'apps/web/e2e/dev-add-project.spec.ts',
      'apps/web/e2e/machines-and-sessions.spec.ts',
      'apps/web/e2e/workspace-updates.spec.ts',
      'apps/web/e2e/chat-transcript-composition.spec.ts',
      'apps/web/e2e/source-control-app.spec.ts',
      'apps/web/e2e/source-control-shell.spec.ts',
      'apps/web/e2e/workspace-navigation-presentation.spec.ts',
    ])
    // They need the dev server, so the e2e build's runs keep them in its dev-server project.
    for (const spec of devServerOnly) expect(E2E_DEV_SERVER_SPECS).toContain(spec)
    const laneSpecs = e2eLaneSpecs(root)
    const devServerHarness = laneSpecs.filter((spec) => {
      const source = readFileSync(resolve(root, spec), 'utf8')
      return source.includes("'/@fs") && source.includes('-app.tsx')
    })
    expect(devServerHarness.length).toBeGreaterThan(20)
    for (const spec of devServerHarness) {
      const source = readFileSync(resolve(root, spec), 'utf8')
      const bundled = /import \{[^}]*\btest\b[^}]*\} from '\.\/helpers\/app-harness-test'/.test(
        source
      )
      expect({ spec, bundled }).toEqual({
        spec,
        bundled: !devServerOnly.has(spec),
      })
    }
  })

  test('against the e2e build, one shard runs every dev-server spec and no spec is lost', () => {
    const runner = e2eRunnerScript()
    const shardSpecs = (index: number, env: Record<string, string> = {}) => {
      const calls: { command: string; args: string[] }[] = []
      runInNewContext(runner, {
        readFileSync: runnerReadFileSync,
        spawnSync: (command: string, args: string[]) => {
          calls.push({ command, args })
          return { status: 0 }
        },
        process: {
          env: { E2E_SHARD_INDEX: String(index), E2E_TOTAL_SHARDS: '4', ...env },
        },
        console,
      })
      return calls[0]!.args.filter((arg) => /^apps\/web\/e2e\/[\w./-]+\.spec\.ts$/.test(arg))
    }
    const shards = [1, 2, 3, 4].map((index) => shardSpecs(index, { E2E_SERVER: 'build' }))
    const withDevServerSpecs = shards.filter((specs) =>
      specs.some((spec) => E2E_DEV_SERVER_SPECS.includes(spec))
    )
    expect(withDevServerSpecs).toHaveLength(1)
    expect(withDevServerSpecs[0]).toEqual(expect.arrayContaining(E2E_DEV_SERVER_SPECS))
    const devServerShards = [1, 2, 3, 4].map((index) => shardSpecs(index))
    expect(shards.flat().toSorted()).toEqual(devServerShards.flat().toSorted())
  })

  test('keeps the e2e build apart from every build that ships', () => {
    const web = (path: string) => readFileSync(resolve(root, 'apps/web', path), 'utf8')
    // Only the e2e config opens the Worker's root to the workspace, and only for its server build.
    expect(web('vite.config.ts')).toContain("__ADEA_E2E_WORKSPACE_LANE__: 'false',")
    expect(web('vite.desktop.config.ts')).toContain('__ADEA_E2E_WORKSPACE_LANE__: false,')
    for (const config of ['vite.config.ts', 'vite.desktop.config.ts'])
      expect(web(config).match(/__ADEA_E2E_WORKSPACE_LANE__/g)).toHaveLength(1)
    const e2eConfig = web('vite.e2e.config.ts')
    expect(e2eConfig).toContain("ssr: { define: { __ADEA_E2E_WORKSPACE_LANE__: 'true' } }")
    expect(e2eConfig).toContain('localWorkerName: E2E_WORKER_NAME')
    expect(e2eConfig).toContain("environment.mode !== 'development'")
    // The app's build, deploy and Cloudflare scripts never name the e2e config or its output.
    const scripts = JSON.parse(web('package.json')).scripts as Record<string, string>
    for (const [name, command] of Object.entries(scripts)) {
      if (name === 'build:e2e') continue
      expect({ name, command }).not.toEqual({
        name,
        command: expect.stringContaining('e2e.config'),
      })
      expect({ name, command }).not.toEqual({
        name,
        command: expect.stringContaining('.e2e-build'),
      })
    }
    expect(scripts['build:e2e']).toBe('node start/build-e2e.ts')
    const cloudflareBuild = readFileSync(resolve(root, 'scripts/build/build-cloudflare.ts'), 'utf8')
    expect(cloudflareBuild).not.toContain('e2e')
    // The build restores the deploy redirect and refuses a Worker that could reach octy.ink.
    const build = web('start/build-e2e.ts')
    expect(build).toContain('the deploy redirect was not restored after the e2e build')
    expect(build).toContain('worker.name !== E2E_WORKER_NAME || routes.length > 0')
    expect(web('start/e2e-build-paths.ts')).not.toContain("'octy-web'")
  })

  test('pins the named M12 evidence lanes (#426) to durable harnesses', () => {
    // #426 requires named packaged/perf/security/soak evidence commands; the
    // release report cites these exact entry points, so package.json cannot
    // rename or drop them silently. This is the documented-raise surface for
    // them (package.json itself carries no comments).
    expect(packageJson.scripts['test:packaged']).toBe(
      'bun scripts/dev-runtime/test-dev-runtime-packaged.ts'
    )
    expect(packageJson.scripts['test:packaged:owner-journey']).toBe(
      'bun apps/desktop/shell/scripts/packaged-owner-journey.ts'
    )
    expect(
      existsSync(resolve(root, 'apps/desktop/shell/scripts/packaged-owner-journey.ts'))
    ).toBeTrue()
    // The umbrella names stay stable while the Dev Runtime lanes own the
    // harnesses: perf and soak delegate to the dev-runtime lane scripts, so
    // round counts (ADEA_DEV_RUNTIME_SOAK_ROUNDS) and budgets stay defined in
    // exactly one place.
    expect(packageJson.scripts['test:perf']).toBe('bun run test:performance:dev-runtime')
    expect(packageJson.scripts['test:soak']).toBe('bun run test:soak:dev-runtime')
    // Soak stays a bounded loop: rounds are parameterized through the
    // environment (default 20, hard-capped), the first failing round exits
    // nonzero, and every run retains its lane summary artifact.
    const soak = readFileSync(resolve(root, 'scripts/dev-runtime/test-dev-runtime-soak.ts'), 'utf8')
    expect(soak).toContain('ADEA_DEV_RUNTIME_SOAK_ROUNDS ?? 20')
    expect(soak).toContain('rounds > 1000')
    expect(soak).toContain("writeLaneSummary('soak'")
    expect(soak).toContain("if (laneStatus !== 'passed') process.exit(1)")
    // The chat phase (#536) runs beside the terminal phase and can fail the lane.
    expect(soak).toContain('scripts/performance/chat-multi-conversation-soak.ts')
    expect(soak).toContain('chatExitCode !== 0')
    // The #424 scale lane is a named durable harness: it seeds the production
    // registrar seams at 100 sessions / 1,000 processes and pins the issue's
    // measured budgets (one fixed-argv ps per pull within the named PID cap,
    // the 16 ms UI-task pipeline budget, the named 720-point metrics cap).
    // The budgets live in exactly one place, so relaxing one is a deliberate
    // edit to the harness plus this pin.
    expect(packageJson.scripts['test:scale']).toBe('bun run test:scale:dev-runtime')
    const scale = readFileSync(
      resolve(root, 'scripts/dev-runtime/test-dev-runtime-scale.ts'),
      'utf8'
    )
    expect(scale).toContain("writeLaneSummary('scale'")
    expect(scale).toContain('SAMPLE_MAX_PIDS')
    expect(scale).toContain('MAX_POINTS_PER_OWNER')
    expect(scale).toContain('HISTORY_WINDOW_MS')
    expect(scale).toContain('PULL_BUDGET_MS = 16')
    // The umbrella security entry runs the three desktop boundary scanners
    // (PKCE/callback, IPC surface, loopback origin) directly. There is no
    // scripts/security-* helper today; if one lands it must be wired into
    // this entry — an unwired file fails the sweep below.
    expect(packageJson.scripts['test:security']).toBe(
      'bun test scripts/checks/desktop-auth-boundary.test.ts scripts/checks/desktop-ipc-boundary.test.ts scripts/checks/desktop-origin-boundary.test.ts'
    )
    const unwiredSecurity = readdirSync(resolve(root, 'scripts')).filter(
      (entry) =>
        /^security-.+\.mjs$/.test(entry) && !packageJson.scripts['test:security']?.includes(entry)
    )
    expect(unwiredSecurity).toEqual([])
  })

  test('enforces the repository coverage goal on durable core code', () => {
    expect(packageJson.scripts['test:coverage']).toBe(
      'bun scripts/orchestration/run-with-defaults.ts ADEA_TEST_TIMEOUT_MS=5000 -- bun test --conditions=react-server --timeout={ADEA_TEST_TIMEOUT_MS} packages/auth/tests/unit packages/db/tests/unit packages/auth/tests/integration/adapter.test.ts packages/auth/tests/integration/better-auth-server.test.ts packages/auth/tests/integration/server-auth-delivery.test.ts apps/web/test/background-task.test.ts apps/web/test/bounded-json-body.test.ts apps/web/test/bounded-request-body.test.ts apps/web/test/client-policy.test.ts apps/web/test/promise-boundary.test.ts apps/web/test/remote-navigation.test.ts apps/web/test/repeatable-token.test.ts apps/web/test/desktop-workspace.test.ts apps/web/test/effect-runtime-config.test.ts apps/web/test/guest-share-request.test.ts apps/web/test/temporary-session.test.ts apps/web/test/workspace-response.test.ts packages/types/tests/workspace-primitives.test.ts packages/types/tests/identifiers.test.ts apps/web/test/cloudflare-config.test.ts apps/web/test/guest-document-policy.test.ts apps/web/test/start-http-policy.test.ts packages/types/tests/execution-location.test.ts packages/types/tests/migration-snapshot.test.ts packages/types/tests/artifact-reference.test.ts packages/types/tests/desktop-permissions.test.ts packages/types/tests/dev-runtime-scope.test.ts packages/types/tests/dev-runtime-validation-internal.test.ts packages/types/tests/dev-runtime-video.test.ts packages/types/tests/cpu-time.test.ts packages/types/tests/content-synchronization-policy.test.ts packages/types/tests/message-body-status.test.ts packages/types/tests/peer-dev.test.ts packages/types/tests/peer-usage-limits.test.ts packages/types/tests/group-participation.test.ts packages/types/tests/management.test.ts packages/types/tests/retained-child-observation.test.ts packages/types/tests/agent-profile-execution.test.ts packages/types/tests/device-lead-profile.test.ts packages/types/tests/harness-catalog.test.ts packages/types/tests/harness-launch-options.test.ts packages/types/tests/notification-preferences.test.ts packages/types/tests/external-agent-reference.test.ts packages/types/tests/task-lead-job.test.ts packages/types/tests/octy-proactive.test.ts packages/types/tests/sealed-text.test.ts packages/types/tests/task-follow-up.test.ts packages/ui/tests/app-icon.test.ts scripts/orchestration/test-target-guard.test.ts scripts/tooling/zstd-shim.test.ts scripts/*.test.ts scripts/*.test.mjs scripts/build/*.test.ts scripts/build/*.test.mjs scripts/build/cache/*.test.ts scripts/checks/*.test.ts scripts/checks/*.test.mjs scripts/checks/auth/*.test.ts scripts/ci/*.test.ts scripts/ci/*.test.mjs scripts/database/*.test.ts scripts/database/fresh-postgres-acceptance/fresh-postgres-acceptance-modules.test.ts scripts/database/fresh-postgres-acceptance/fresh-postgres-acceptance-policy.test.ts scripts/database/fresh-postgres-acceptance/fresh-postgres-acceptance-scanner.test.ts scripts/desktop/*.test.ts scripts/dev-runtime/*.test.ts scripts/diagnostics/*.test.ts scripts/e2e/*.test.ts scripts/e2e/*.test.mjs scripts/evidence/*.test.ts scripts/installed-app/installed-app-acceptance-evidence.test.ts scripts/installed-app/installed-app-acceptance-host.test.ts scripts/installed-app/installed-app-acceptance.test.ts scripts/installed-app/installed-app-native-descriptors.test.ts scripts/installed-app/installed-app-native-run.test.ts scripts/installed-app/installed-app-optional-view-verdicts.test.ts scripts/installed-app/installed-app-ui-rows.test.ts scripts/orchestration/*.test.ts scripts/performance/*.test.ts scripts/release/changelog-history.test.ts scripts/release/desktop-release.test.ts scripts/release/package-channel-proof.test.ts scripts/release/package-channels.test.ts scripts/release/package-pin-matrix.test.ts scripts/release/prepare-local-release-version.test.ts scripts/release/publish-build-plan.test.ts scripts/release/publish-packages.test.ts scripts/release/release-target-verifier.test.ts scripts/release/sync-release-package-pins.test.ts scripts/release/windows-channel-qualification.test.ts scripts/smoke/capture-provisioning-smoke-faults.test.ts scripts/smoke/capture-provisioning.test.ts scripts/tooling/*.test.ts --coverage'
    )

    const bunfig = readFileSync(resolve(root, 'bunfig.toml'), 'utf8')
    expect(bunfig).toContain('coverageThreshold = { lines = 0.8, functions = 0.8 }')
    expect(bunfig).toContain('coverageSkipTestFiles = true')
    const coverageIgnores = (
      Bun.TOML.parse(bunfig) as { test: { coveragePathIgnorePatterns: string[] } }
    ).test.coveragePathIgnorePatterns
    // The aggregate must measure this lane's own scope: generated build output
    // and desktop-shell sources (covered by the desktop suite, only imported
    // here by boundary scanners) would make the gate count unexecuted
    // darwin-only branches on Linux and drift under the threshold.
    expect(coverageIgnores).toEqual(
      expect.arrayContaining([
        '**/dist/**',
        'apps/desktop/**',
        '**/sim-host-build-*/dist-sim-host/sim-host-deployment.js',
      ])
    )
    expect(bunfig).toContain('coverageReporter = ["text", "lcov"]')
    expect(bunfig).toContain('coverageDir = "coverage"')

    const codeFoundry = readFileSync(resolve(root, '.github/code-foundry.yml'), 'utf8')
    expect(codeFoundry).toContain('coverage_minimum: 80')
  })

  test('keeps full PostgreSQL integration local and the merge request proof disposable', () => {
    type Job = {
      extends?: string | string[]
      script?: string[]
      services?: { alias?: string }[]
      variables?: Record<string, string>
      rules?: unknown[]
      parallel?: number
    }
    const pipeline = Bun.YAML.parse(
      readFileSync(resolve(root, '.gitlab-ci.yml'), 'utf8')
    ) as Record<string, Job>
    const proofs = ['db-proof-disposable', 'db-proof-fresh-account', 'db-proof-built-worker']

    expect(packageJson.scripts['test:integration']).toBe(
      'bun scripts/ci/integration-shard-entry.ts'
    )
    const base = pipeline['.adea-db-proof']!
    // The full proof is excluded from MR pipelines and retained for qualification.
    expect(base.rules![0]).toEqual({
      if: '$CI_PIPELINE_SOURCE == "merge_request_event"',
      when: 'never',
    })
    expect(base.rules![1]).toEqual(['.adea-rules', 'skip-main-push'])
    // A fleet qualification run reports on every suite: the proofs run whatever changed, and a
    // failed unit job does not skip them (only the build artifacts are needed).
    expect(base.rules![2]).toEqual({
      if: '$SHADOW_EXPECTED_SHA',
      needs: [{ job: 'build', optional: true }],
    })
    // Otherwise only a change that can reach a proof runs it; the list must keep covering every input.
    const changes = (base.rules![3] as { changes: string[] }).changes
    for (const path of [
      '.gitlab-ci.yml',
      'bun.lock',
      'tsconfig.base.json',
      'vite.config.ts',
      'infra/postgres/**/*',
      'fixtures/**/*',
      'packages/**/*',
      'apps/web/**/*',
      'scripts/ci/**',
      'scripts/tsconfig.*',
      'scripts/database/fresh-postgres-acceptance/**/*',
      'scripts/database/db-proof-service.ts',
    ]) {
      expect(changes).toContain(path)
    }
    // Inputs a narrower list once missed: the web build helpers outside src, the base tsconfig the
    // proof tsconfigs extend, and the lane-selection scripts. Each must match a pattern.
    const matches = (file: string) => changes.some((pattern) => new Bun.Glob(pattern).match(file))
    for (const file of [
      'apps/web/start/solid-compile.ts',
      'tsconfig.base.json',
      'scripts/ci/ci-lane-selection.ts',
      'scripts/ci/ci-changed-paths.ts',
      'packages/ui/src/index.ts',
      'scripts/database/disposable-postgres-signal/child.ts',
    ]) {
      expect(matches(file)).toBe(true)
    }
    for (const file of ['apps/desktop/src/bun/index.ts', 'docs/guide.md', 'apps/mobile/app.json']) {
      expect(matches(file)).toBe(false)
    }
    expect(base.rules).toHaveLength(4)
    expect(pipeline['.adea-db-proof-selection']!.script!.join('\n')).toContain(
      'node scripts/ci/ci-lane-selection.ts database'
    )
    // Every proof gets its own disposable service on loopback and no hosted database or secret.
    expect(base.services!.map((service) => service.alias)).toEqual(['postgres'])
    expect(base.variables).toMatchObject({ ADEA_DB_PROOF_SERVICE: '1' })
    for (const name of proofs) {
      const job = pipeline[name]!
      expect(job.extends).toBe('.adea-db-proof')
      expect(job.parallel).toBeUndefined()
      const commands = job.script!.join('\n')
      expect(commands).not.toContain('bun run test:integration')
      expect(commands).not.toContain('ADEA_INTEGRATION_SHARD')
      expect(commands).not.toContain('DATABASE_URL')
    }
  })

  test('retains four E2E and two integration shards for qualification', () => {
    const config = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/code-foundry.yml'), 'utf8')
    ) as { e2e_shards: number }
    const pipeline = Bun.YAML.parse(
      readFileSync(resolve(root, '.gitlab-ci.yml'), 'utf8')
    ) as Record<
      string,
      { parallel?: number; variables?: Record<string, string>; rules?: unknown[] }
    >
    expect(config.e2e_shards).toBe(4)
    expect(pipeline.e2e!.parallel).toBe(4)
    expect(pipeline.e2e!.variables).toMatchObject({
      E2E_SHARD_INDEX: '$CI_NODE_INDEX',
      E2E_TOTAL_SHARDS: '4',
    })
    expect(pipeline.integration!.parallel).toBe(2)
    expect(pipeline.integration!.variables).toMatchObject({
      INTEGRATION_SHARD_INDEX: '$CI_NODE_INDEX',
      INTEGRATION_TOTAL_SHARDS: '2',
    })
    for (const job of ['integration', 'e2e']) {
      expect(pipeline[job]!.rules![0]).toEqual({
        if: '$CI_PIPELINE_SOURCE == "merge_request_event"',
        when: 'never',
      })
      expect(pipeline[job]!.rules![1]).toEqual(['.adea-rules', 'skip-main-push'])
    }
    for (const job of ['sim-frame-host', 'cloudflare-preview-guard']) {
      expect(pipeline[job]!.rules![0]).toEqual({
        if:
          '$CI_PIPELINE_SOURCE == "merge_request_event" && ' +
          '$CI_MERGE_REQUEST_EVENT_TYPE != "merge_train" && ' +
          '($CI_MERGE_REQUEST_EVENT_TYPE != "detached" || ' +
          '$CI_MERGE_REQUEST_SOURCE_PROJECT_ID != $CI_PROJECT_ID || ' +
          '$CI_MERGE_REQUEST_PROJECT_ID != $CI_PROJECT_ID || ' +
          '$CI_MERGE_REQUEST_TARGET_BRANCH_NAME != $CI_DEFAULT_BRANCH || ' +
          '$CI_MERGE_REQUEST_DRAFT == "true")',
        when: 'never',
      })
      expect(pipeline[job]!.rules![1]).toEqual(['.adea-rules', 'skip-main-push'])
    }
  })

  test('partitions the integration inventory explicitly instead of delegating to Bun --shard', () => {
    const runner = readFileSync(resolve(root, 'scripts/ci/test-integration.ts'), 'utf8')
    expect(runner).toContain("from './integration-inventory.ts'")
    expect(runner).not.toContain('--shard=')
    expect(runner).toContain('...plan.packageFiles')
    expect(runner).toContain('plan.routeFiles.length > 0')
  })

  test('reports the visual and host lanes on every ready pull request through required gates', () => {
    type Workflow = {
      on: { pull_request: { paths?: string[]; types: string[] } }
      jobs: Record<string, { name?: string; needs?: string | string[]; if?: string }>
    }
    const ruleset = JSON.parse(
      readFileSync(resolve(root, '.github/rulesets/code-foundry-main.json'), 'utf8')
    ) as {
      rules: {
        type: string
        parameters?: { required_status_checks: { context: string }[] }
      }[]
    }
    const required = ruleset.rules
      .find((rule) => rule.type === 'required_status_checks')!
      .parameters!.required_status_checks.map((check) => check.context)

    const triggerContract = (workflow: Workflow) => {
      // A path filter never reports on an unrelated pull request, so a required check cannot have
      // one; applicability is decided inside the run instead.
      expect(workflow.on.pull_request.paths).toBeUndefined()
      // Never-draft pull requests (release automation) emit only opened/reopened, so the required
      // gate must trigger on them; drafts are still kept off the runners by the draft guard below.
      expect(workflow.on.pull_request.types).toEqual([
        'opened',
        'reopened',
        'synchronize',
        'ready_for_review',
      ])
    }

    // The visual lane fans out into shards, so a selection job feeds them and an aggregate gate
    // reports the verdict.
    const visualSource = readFileSync(
      resolve(root, 'scripts/fixtures/retired-github-workflows/visual-lane.yml'),
      'utf8'
    )
    const visual = Bun.YAML.parse(visualSource) as Workflow
    triggerContract(visual)
    expect(visual.jobs.changes!.if).toContain('github.event.pull_request.draft == false')
    expect(visual.jobs.gate!.if).toContain('github.event.pull_request.draft == false')
    expect(visual.jobs.gate!.name).toBe('Visual gate')
    expect(visual.jobs.gate!.needs).toEqual(['changes', 'visual'])
    expect(visual.jobs.gate!.if).toContain('always()')
    expect(visual.jobs.visual!.needs).toBe('changes')
    expect(visualSource).toContain('node scripts/ci/ci-lane-selection.ts visual')
    expect(required).toContain('Visual gate')

    // The host lane is one runner: the required job selects, verifies and reports itself, so it
    // pays one queue wait instead of three. Every verification step is conditioned on the
    // selection, and nothing may swallow a failure.
    type Step = {
      id?: string
      name?: string
      run?: string
      uses?: string
      if?: string
      'continue-on-error'?: boolean
      'wait-all'?: boolean
    }
    const hostSource = readFileSync(
      resolve(root, 'scripts/fixtures/retired-github-workflows/tanstack-start.yml'),
      'utf8'
    )
    const host = Bun.YAML.parse(hostSource) as Workflow & {
      jobs: Record<string, { steps: Step[]; 'continue-on-error'?: boolean }>
    }
    triggerContract(host)
    expect(Object.keys(host.jobs)).toEqual(['gate'])
    const hostGate = host.jobs.gate!
    expect(hostGate.name).toBe('Host gate')
    expect(hostGate.needs).toBeUndefined()
    expect(hostGate.if).toContain('github.event.pull_request.draft == false')
    expect(hostGate['continue-on-error']).toBeUndefined()
    const selection = hostGate.steps.findIndex((step) => step.id === 'select')
    expect(hostGate.steps[selection]!.run).toBe('node scripts/ci/ci-lane-selection.ts host')
    expect(hostGate.steps[selection]!.if).toBeUndefined()
    const applicable = "steps.select.outputs.applicable == 'true'"
    for (const [index, step] of hostGate.steps.entries()) {
      expect(step['continue-on-error']).toBeUndefined()
      if (index <= selection || step['wait-all'] === true) continue
      if (step.name === 'Report an inapplicable change') {
        expect(step.if).toBe("steps.select.outputs.applicable != 'true'")
        continue
      }
      expect(step.if === applicable || step.if === `always() && ${applicable}`).toBe(true)
    }
    expect(required).toContain('Host gate')
    expect(required).toContain('Validation / Gate')

    // The pixel suites are chosen from the change, never by pull-request number parity.
    const visualLane = readFileSync(
      resolve(root, 'scripts/fixtures/retired-github-workflows/visual-lane.yml'),
      'utf8'
    )
    expect(visualLane).not.toContain('PR_NUMBER')
    expect(visualLane).not.toContain('% 2')
    expect(visualLane).toContain('RUN_WORKSPACE: ${{ needs.changes.outputs.workspace }}')
    expect(visualLane).toContain('RUN_CHAT: ${{ needs.changes.outputs.chat }}')
  })

  test('releases the desktop app from GitLab tag pipelines, not GitHub workflows', () => {
    // The GitHub release workflows (dev, daily and stable cuts) are gone: releases
    // run from GitLab tag pipelines in the framework's local release mode, and
    // development uses the live desktop (`bun run desktop:live`). The release
    // config still names the old workflow paths because the framework's config
    // schema requires them as identifiers; no workflow file backs them.
    const releaseConfig = JSON.parse(
      readFileSync(resolve(root, 'apps/desktop/release-config.json'), 'utf8')
    )
    expect(releaseConfig.releaseWorkflows).toEqual({
      control: '.github/workflows/desktop-release-control.yml',
      assets: '.github/workflows/desktop-release-assets.yml',
    })
    for (const name of [
      'desktop-release-control.yml',
      'desktop-release-assets.yml',
      'desktop-release-finalize.yml',
    ])
      expect(existsSync(resolve(root, '.github/workflows', name))).toBeFalse()
    expect(Object.keys(releaseConfig.releaseSigningKeys)).toEqual(['adea-desktop-2026b'])
  })

  test('loads desktop staging from the Node qualification entry point', () => {
    const staging = spawnSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import { resolve } from 'node:path';
         import { shellRoot, stagePiHostBundle } from './apps/desktop/scripts/stage-shell.ts';
         assert.equal(shellRoot, resolve('apps/desktop/shell'));
         assert.equal(typeof stagePiHostBundle, 'function');`,
      ],
      { cwd: root, encoding: 'utf8', timeout: 10_000 }
    )
    expect(staging.error?.message ?? '').toBe('')
    expect(staging.status, staging.stderr).toBe(0)
  })

  test('builds release bundles in stable mode at the planned release version', () => {
    const build = readFileSync(resolve(root, 'apps/desktop/scripts/build-release.ts'), 'utf8')
    const desktopScripts = (
      JSON.parse(readFileSync(resolve(root, 'apps/desktop/package.json'), 'utf8')) as {
        scripts: Record<string, string>
      }
    ).scripts
    expect(desktopScripts['build:release']).toBe('bun scripts/build-release.ts')
    expect(desktopScripts['release:finalize']).toBeUndefined()
    // Release bundles build in stable mode; the default dev env only ever
    // produces build/dev-* bundles, which must never reach a release.
    expect(build).toContain("'build', '--env=stable'")
    expect(build).toContain('ADEA_APP_RELEASE_VERSION')
    expect(build).toContain('build-windows-electrobun-extractor.ts')
    expect(build).toContain('hutch-cottontail-preflight.ts')
    expect(build).toContain('verify-release-toolchain.ts')
    // Herdr Core, the framework's update helper and the pinned Voice helpers are
    // staged before Electrobun's copy stage picks them up; a release stages the
    // Voice helpers in release mode, which fails instead of falling back.
    expect(build).toContain(
      "stageShellBuildInputs({ ...process.env, ADEA_DESKTOP_RELEASE_BUILD: 'true' })"
    )
    const stage = readFileSync(resolve(root, 'scripts/desktop/stage-shell.ts'), 'utf8')
    expect(stage).toContain('stageHerdrCore')
    expect(stage).toContain('@adea-ai/app-framework/update-helper.js')
    // The device Pi host is staged only at its pinned release and digest.
    expect(stage).toContain('pi-host-pin.json')
    expect(stage).toContain('does not match its pinned sha256')
    // The Voice helpers come only from the lock; no swiftc fallback remains.
    expect(stage).toContain('stageAppVoiceHelpers')
    expect(stage).not.toContain('swiftc')
    expect(stage).not.toContain('ADEA_VOICE_PACKAGE')
    const electrobunConfig = readFileSync(
      resolve(root, 'apps/desktop/shell/electrobun.config.ts'),
      'utf8'
    )
    expect(electrobunConfig).toContain("'build/pi-host': 'pi-host'")
    expect(electrobunConfig).toContain("'build/roam-bridge': 'roam-bridge'")
    expect(electrobunConfig).toContain("'build/herdr-core': 'herdr-core'")
    expect(electrobunConfig).toContain("import desktopPackage from '../package.json'")
    expect(electrobunConfig).toContain(
      'process.env.ADEA_APP_RELEASE_VERSION ?? desktopPackage.version'
    )
    expect(electrobunConfig).toContain("'build/update-helper.js': 'update-helper.js'")
    // The licences the app's own and bundled code asks to travel with it.
    expect(electrobunConfig).toContain("'../../../LICENSE': 'LICENSE'")
    expect(electrobunConfig).toContain("'../../../NOTICE': 'NOTICE'")
  })

  test('keeps the Electrobun icon source the release lane builds from', () => {
    // Hutch converts `apps/desktop/shell/icon.iconset` into the bundle's
    // AppIcon.icns while packing, so the icon reaches the app archive and the
    // disk image instead of being stamped onto the bundle after packing.
    // Removing the iconset silently ships an icon-less bundle again.
    const iconset = resolve(root, 'apps/desktop/shell/icon.iconset')
    expect(existsSync(iconset)).toBeTrue()
    expect(existsSync(resolve(iconset, 'icon_512x512@2x.png'))).toBeTrue()
    // The old post-build stamp workaround must not come back: it cannot reach
    // the already-packed artifacts.
    const shellScript = readFileSync(resolve(root, 'scripts/desktop/shell.ts'), 'utf8')
    expect(shellScript).not.toContain('stampAppIcons')
  })

  test('keeps one canonical changelog and versions every private workspace in lockstep', () => {
    const releaseConfig = JSON.parse(
      readFileSync(resolve(root, 'release-please-config.json'), 'utf8')
    )
    const extraFiles = new Set<string>(
      releaseConfig['extra-files'].map((entry: { path: string }) => entry.path)
    )

    // Adea is Bun-only: no release-please updater may point at a Cargo manifest.
    expect([...extraFiles].filter((path: string) => /Cargo\.(toml|lock)$/.test(path))).toEqual([])

    for (const workspaceGroup of ['apps', 'packages']) {
      for (const workspace of readdirSync(resolve(root, workspaceGroup))) {
        const packagePath = `${workspaceGroup}/${workspace}/package.json`
        if (!existsSync(resolve(root, packagePath))) continue
        const manifest = JSON.parse(readFileSync(resolve(root, packagePath), 'utf8'))
        expect(extraFiles.has(packagePath)).toBe(manifest.private === true)
        expect(existsSync(resolve(root, workspaceGroup, workspace, 'CHANGELOG.md'))).toBeFalse()
      }
    }
  })
})

test('the exact Playwright dependency, lock and browser images stay aligned', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const version = manifest.devDependencies['@playwright/test']
  expect(version).toMatch(/^\d+\.\d+\.\d+$/)
  const lock = runInNewContext('(' + readFileSync(resolve(root, 'bun.lock'), 'utf8') + ')')
  expect(lock.workspaces[''].devDependencies['@playwright/test']).toBe(version)
  for (const name of ['@playwright/test', 'playwright', 'playwright-core']) {
    expect(lock.packages[name][0]).toBe(name + '@' + version)
  }
  expect(lock.packages['@playwright/test'][2].dependencies.playwright).toBe(version)
  expect(lock.packages.playwright[2].dependencies['playwright-core']).toBe(version)
  const digests = new Set<string>()
  for (const [path, count] of [
    ['.gitlab-ci.yml', 1],
    ['scripts/fixtures/retired-github-workflows/visual-lane.yml', 2],
    ['scripts/e2e/e2e-browser-server.ts', 1],
  ] as const) {
    const source = readFileSync(resolve(root, path), 'utf8')
    const images = [
      ...source.matchAll(
        /mcr\.microsoft\.com\/playwright:v([^\s'"@]+)-noble(?:@sha256:([a-f0-9]{64}))?/g
      ),
    ]
    expect(images).toHaveLength(count)
    for (const [, tag, digest] of images) {
      expect(tag).toBe(version)
      expect(digest).toMatch(/^[a-f0-9]{64}$/)
      digests.add(digest)
    }
  }
  expect(digests.size).toBe(1)
  const browserServer = readFileSync(resolve(root, 'scripts/e2e/e2e-browser-server.ts'), 'utf8')
  expect(browserServer).toContain("installed.version !== '" + version + "'")
})
