import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

const root = resolve(import.meta.dir, '..')
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}
type ReleaseWorkflow = {
  jobs: Record<
    string,
    {
      needs?: string | string[]
      if?: string
      steps?: { run?: string; uses?: string; 'continue-on-error'?: boolean }[]
    }
  >
}

describe('test suite boundaries', () => {
  test('builds the data consumer state dependency before integration route-flow tests', () => {
    const runner = readFileSync(resolve(root, 'scripts/test-integration.mjs'), 'utf8')
    const routeFlow = runner.slice(runner.indexOf('if (plan.routeFiles.length > 0)'))
    const stateBuild = routeFlow.indexOf(
      "run('bun', ['run', '--cwd', 'packages/state', 'build'], process.env)"
    )
    const routeTests = routeFlow.indexOf('...plan.routeFiles.map((file) => resolve(root, file))')
    expect(stateBuild).toBeGreaterThanOrEqual(0)
    expect(routeTests).toBeGreaterThan(stateBuild)
  })

  test('loads the Solid test transform for the integration route-flow run', () => {
    const runner = readFileSync(resolve(root, 'scripts/test-integration.mjs'), 'utf8')
    const routeFlow = runner.slice(runner.indexOf('if (plan.routeFiles.length > 0)'))
    const routeRun = routeFlow.slice(0, routeFlow.indexOf('environment\n      )'))
    // Route modules reach `.tsx`; Bun 1.4.3 links those as dev JSX that solid-js cannot export, so the
    // run needs the same CLI preload as the package `test` scripts (the root bunfig line is guard-pinned).
    expect(routeRun).toContain("'--preload',")
    expect(routeRun).toContain("resolve(root, 'scripts', 'test-solid-transform.ts')")
    expect(routeRun.indexOf("'--preload',")).toBeLessThan(
      routeRun.indexOf('...plan.routeFiles.map((file) => resolve(root, file))')
    )
  })

  test('installs locked Playwright before downloading browsers for the Start host', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/workflows/tanstack-start.yml'), 'utf8')
    ) as {
      jobs: { verify: { steps: { run?: string; id?: string; wait?: string[] }[] } }
    }
    const steps = workflow.jobs.verify.steps
    const dependencies = steps.findIndex((step) => step.run === 'bun install --frozen-lockfile')
    const browser = steps.findIndex((step) => step.id === 'playwright-install')
    const suite = steps.findIndex((step) => step.run?.includes('start:test:local'))
    const join = steps.findIndex((step) => step.wait?.includes('playwright-install'))

    expect(dependencies).toBeGreaterThanOrEqual(0)
    expect(browser).toBeGreaterThan(dependencies)
    expect(join).toBeGreaterThan(browser)
    expect(suite).toBeGreaterThan(join)
  })

  test('exposes Code Foundry entry points for every test category', () => {
    expect(packageJson.scripts.test).toBe('bun run test:unit')
    expect(packageJson.scripts['test:unit']).toBe('vp run orch:unit')
    expect(packageJson.scripts['test:integration']).toBe('bun scripts/integration-shard-entry.mjs')
    const localValidation = readFileSync(resolve(root, '.github/code-foundry.yml'), 'utf8')
    expect(localValidation).toContain('features: validation,release')
    const localRunner = readFileSync(resolve(root, 'scripts/test-integration.mjs'), 'utf8')
    expect(localRunner).toContain(
      "import {\n  captureProvisioningDatabaseUrlVariable,\n  startCaptureProvisioning,\n} from './capture-provisioning.mjs'"
    )
    expect(localRunner).toMatch(
      /captureProvisioning = startCaptureProvisioning\(\s*\(handle\) => \{/
    )
    expect(localRunner).toContain(
      'environment[captureProvisioningDatabaseUrlVariable] = captureProvisioning.databaseUrl'
    )
    const captureProvisioning = readFileSync(
      resolve(root, 'scripts/capture-provisioning.mjs'),
      'utf8'
    )
    expect(captureProvisioning).toContain(
      "export const captureProvisioningDatabaseUrlVariable = 'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL'"
    )
    const integrationRunner = readFileSync(resolve(root, 'scripts/test-integration.mjs'), 'utf8')
    expect(integrationRunner).toContain('DATABASE_MIGRATION_URL')
    expect(integrationRunner).toContain("spawnSync('docker'")
    expect(integrationRunner).toContain("'compose'")
    // The package and route-flow locations live in the inventory module the runner imports.
    const integrationInventory = readFileSync(
      resolve(root, 'scripts/integration-inventory.mjs'),
      'utf8'
    )
    expect(integrationRunner).toContain("from './integration-inventory.mjs'")
    expect(integrationInventory).toContain("'tests', 'integration'")
    expect(integrationInventory).toContain("'apps', 'web', 'test', 'integration'")
    expect(packageJson.scripts['test:e2e']).toBe('bun scripts/e2e-run.mjs')
    expect(packageJson.scripts['test:e2e:dev-view-terminal']).toContain(
      'bun scripts/e2e-setup.mjs &&'
    )
    const e2eRunner = readFileSync(resolve(root, 'scripts/e2e-run.mjs'), 'utf8')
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
      'node scripts/check-dev-view-bundle.mjs'
    )
    const bundleCheck = readFileSync(resolve(root, 'scripts/check-dev-view-bundle.mjs'), 'utf8')
    expect(bundleCheck).toContain('112 * 1024')
    expect(bundleCheck).toContain('34 * 1024')
    expect(bundleCheck).not.toContain('70 * 1024')
    // The visual pixel lane is a durable gate: the CI workflow must keep
    // running the workstation command against the committed baselines, and the
    // route/asset gate must keep booting the production build.
    expect(packageJson.scripts['test:e2e:visual']).toContain('conventional-workspace.spec.ts')
    const visualLane = readFileSync(resolve(root, '.github/workflows/visual-lane.yml'), 'utf8')
    expect(visualLane).toContain('bun run test:e2e:visual')
    expect(visualLane).toContain('mcr.microsoft.com/playwright:v1.63.0-noble')
    const startHostLane = readFileSync(
      resolve(root, '.github/workflows/tanstack-start.yml'),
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
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args })
        return { status: 0 }
      },
      process: { env: { CI: 'true', E2E_SHARD_INDEX: '2', E2E_TOTAL_SHARDS: '8' } },
      console,
    })
    expect(calls[0].args).toContain('--reporter=github,list')
    expect(calls[0].args).not.toContain('--shard')
  })

  test('executes inventory and settings product coverage in the normal E2E shard', () => {
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    const callsFor = (index: number, total: number) => {
      const calls: { command: string; args: string[] }[] = []
      runInNewContext(runner, {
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
    expect(unsharded).toContain('apps/web/e2e/runtime-inventory.spec.ts')
    expect(unsharded).toContain('apps/web/e2e/workspace-settings.spec.ts')
    const selected: string[] = []
    let listenerCalls = 0
    for (let index = 1; index <= 8; index++) {
      const calls = callsFor(index, 8)
      expect(calls[0].args).not.toContain('--shard')
      const slice = calls[0].args.filter((arg) => arg.startsWith('apps/web/e2e/'))
      expect(slice.length).toBeGreaterThan(0)
      selected.push(...slice)
      listenerCalls += calls
        .slice(1)
        .filter(({ args }) =>
          args.includes('repeated Chat and Library transitions release workspace event listeners')
        ).length
    }
    expect(selected.toSorted()).toEqual(unsharded.toSorted())
    expect(new Set(selected).size).toBe(unsharded.length)
    expect(listenerCalls).toBe(1)
  })

  test('keeps the direct-session handoff journey (#1177) in the normal E2E shard', () => {
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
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
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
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
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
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

  test('keeps the workspace creation-draft browser specs in the normal E2E shard exactly once', () => {
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    const calls: { command: string; args: string[] }[] = []
    runInNewContext(runner, {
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
    const runner = readFileSync(resolve(root, 'scripts/e2e-playwright.mjs'), 'utf8').replace(
      "import { spawnSync } from 'node:child_process'",
      ''
    )
    for (const [index, total] of [
      [1, 1],
      [2, 2],
    ]) {
      const calls: { command: string; args: string[] }[] = []
      runInNewContext(runner, {
        spawnSync: (command: string, args: string[]) => {
          calls.push({ command, args })
          return { status: 0 }
        },
        process: { env: { E2E_SHARD_INDEX: String(index), E2E_TOTAL_SHARDS: String(total) } },
        console,
      })
      const main = calls.find(
        ({ command, args }) =>
          command === 'playwright' && args.includes('apps/web/e2e/workspace-guest.spec.ts')
      )
      expect(main).toBeDefined()
      expect(main!.args).toContain('apps/web/e2e/lead-role-choices.spec.ts')
      expect(main!.args).toContain('apps/web/e2e/lead-payer-journey.spec.ts')
      expect(main!.args).not.toContain('apps/web/e2e/lead-role-choices-connected.spec.ts')
    }
    for (const spec of ['lead-role-choices', 'lead-payer-journey', 'lead-role-choices-connected']) {
      expect(existsSync(resolve(root, `apps/web/e2e/${spec}.spec.ts`))).toBeTrue()
    }
    const connected = readFileSync(
      resolve(root, 'apps/web/e2e/lead-role-choices-connected.spec.ts'),
      'utf8'
    )
    expect(connected).toContain("process.env.PI_ROLE_CONNECTED_PROOF !== '1'")
  })

  test('keeps the lead E2E fixture servers off the managed dev server cache', () => {
    // A second Vite instance that shares node_modules/.vite rewrites the dependency hashes the
    // running app already requested, and the app then fails with a 504 Outdated Optimize Dep.
    for (const spec of [
      'lead-role-choices',
      'lead-payer-journey',
      'lead-role-choices-connected',
      'lead-turn-controls',
      'message-composer',
    ]) {
      const source = readFileSync(resolve(root, `apps/web/e2e/${spec}.spec.ts`), 'utf8')
      expect(source).toContain('    cacheDir,\n')
      expect(source).toContain('cacheDir = mkdtempSync(join(tmpdir(), ')
      expect(source).toContain('rmSync(cacheDir, { recursive: true, force: true })')
    }
  })

  test('pins the named M12 evidence lanes (#426) to durable harnesses', () => {
    // #426 requires named packaged/perf/security/soak evidence commands; the
    // release report cites these exact entry points, so package.json cannot
    // rename or drop them silently. This is the documented-raise surface for
    // them (package.json itself carries no comments).
    expect(packageJson.scripts['test:packaged']).toBe('bun scripts/test-dev-runtime-packaged.mjs')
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
    const soak = readFileSync(resolve(root, 'scripts/test-dev-runtime-soak.mjs'), 'utf8')
    expect(soak).toContain('ADEA_DEV_RUNTIME_SOAK_ROUNDS ?? 20')
    expect(soak).toContain('rounds > 1000')
    expect(soak).toContain("writeLaneSummary('soak'")
    // The #424 scale lane is a named durable harness: it seeds the production
    // registrar seams at 100 sessions / 1,000 processes and pins the issue's
    // measured budgets (one fixed-argv ps per pull within the named PID cap,
    // the 16 ms UI-task pipeline budget, the named 720-point metrics cap).
    // The budgets live in exactly one place, so relaxing one is a deliberate
    // edit to the harness plus this pin.
    expect(packageJson.scripts['test:scale']).toBe('bun run test:scale:dev-runtime')
    const scale = readFileSync(resolve(root, 'scripts/test-dev-runtime-scale.mjs'), 'utf8')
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
      'bun test scripts/desktop-auth-boundary.test.ts scripts/desktop-ipc-boundary.test.ts scripts/desktop-origin-boundary.test.ts'
    )
    const unwiredSecurity = readdirSync(resolve(root, 'scripts')).filter(
      (entry) =>
        /^security-.+\.mjs$/.test(entry) && !packageJson.scripts['test:security']?.includes(entry)
    )
    expect(unwiredSecurity).toEqual([])
  })

  test('enforces the repository coverage goal on durable core code', () => {
    expect(packageJson.scripts['test:coverage']).toBe(
      'bun test packages/auth/tests/unit packages/db/tests/unit packages/auth/tests/integration/adapter.test.ts apps/web/test/client-policy.test.ts packages/types/tests/workspace-primitives.test.ts apps/web/test/cloudflare-config.test.ts packages/types/tests/execution-location.test.ts packages/types/tests/migration-snapshot.test.ts packages/types/tests/artifact-reference.test.ts packages/types/tests/desktop-permissions.test.ts packages/types/tests/group-participation.test.ts packages/types/tests/management.test.ts packages/types/tests/retained-child-observation.test.ts packages/types/tests/agent-profile-execution.test.ts scripts/*.test.ts --coverage'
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

  test('keeps full PostgreSQL integration local and the pull-request proof disposable', () => {
    const databaseWorkflow = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/workflows/database-proof.yml'), 'utf8')
    ) as {
      jobs: Record<
        string,
        {
          name?: string
          needs?: string | string[]
          'timeout-minutes': number
          strategy?: unknown
          steps: { name?: string; run?: string }[]
        }
      >
    }
    const proof = databaseWorkflow.jobs.disposable_postgres_proof!
    const commands = proof.steps.map((step) => step.run ?? '').join('\n')

    expect(packageJson.scripts['test:integration']).toBe('bun scripts/integration-shard-entry.mjs')
    expect(proof.strategy).toBeUndefined()
    expect(proof['timeout-minutes']).toBe(15)
    expect(commands).not.toContain('bun run test:integration')
    expect(commands).not.toContain('ADEA_INTEGRATION_SHARD')
    // The pull-request lane proves a disposable loopback instance and nothing
    // else: no hosted branch, no provider API and no secret. The fresh-account
    // acceptance job is a second disposable loopback proof: it provisions its
    // own instance and reaches no hosted database.
    expect(Object.keys(databaseWorkflow.jobs).toSorted()).toEqual([
      'built_worker_desktop_auth_proof',
      'disposable_postgres_gate',
      'disposable_postgres_proof',
      'fresh_account_acceptance_proof',
    ])
    expect(databaseWorkflow.jobs.disposable_postgres_gate!.name).toBe('Prove Disposable PostgreSQL')
    // The aggregate covers every disposable proof: the boundary proof, the
    // fresh-account acceptance proof and the built-Worker desktop auth proof,
    // which also prove a disposable loopback instance and nothing else.
    expect(databaseWorkflow.jobs.disposable_postgres_gate!.needs).toEqual([
      'disposable_postgres_proof',
      'fresh_account_acceptance_proof',
      'built_worker_desktop_auth_proof',
    ])
  })

  test('scans every main push, including release commits, for CodeQL', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/workflows/validation.yml'), 'utf8')
    ) as {
      on: { push: { branches: string[] } }
      jobs: { 'default-branch-codeql': { if: string } }
    }
    expect(workflow.on.push.branches).toEqual(['main'])
    // No commit-message filter: Release Please pushes need results too.
    expect(workflow.jobs['default-branch-codeql'].if).toBe(
      "vars.CI_BILLING_PAUSED != 'true' && github.event_name == 'push'"
    )
  })

  test('uses eight E2E shards in the required pull-request validation lane', () => {
    const config = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/code-foundry.yml'), 'utf8')
    ) as { e2e_shards: number }
    const workflow = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/workflows/validation.yml'), 'utf8')
    ) as {
      jobs: {
        validation: {
          with: { 'e2e-shard-list': string; 'e2e-total-shards': number }
        }
      }
    }
    expect(config.e2e_shards).toBe(8)
    expect(workflow.jobs.validation.with['e2e-shard-list']).toBe('1,2,3,4,5,6,7,8')
    expect(workflow.jobs.validation.with['e2e-total-shards']).toBe(8)
  })

  test('partitions the integration inventory explicitly instead of delegating to Bun --shard', () => {
    const runner = readFileSync(resolve(root, 'scripts/test-integration.mjs'), 'utf8')
    expect(runner).toContain("from './integration-inventory.mjs'")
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

    for (const [file, gateName, laneJob] of [
      ['visual-lane.yml', 'Visual gate', 'visual'],
      ['tanstack-start.yml', 'Host gate', 'verify'],
    ] as const) {
      const source = readFileSync(resolve(root, `.github/workflows/${file}`), 'utf8')
      const workflow = Bun.YAML.parse(source) as Workflow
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
      expect(workflow.jobs.changes!.if).toContain('github.event.pull_request.draft == false')
      expect(workflow.jobs.gate!.if).toContain('github.event.pull_request.draft == false')
      expect(workflow.jobs.gate!.name).toBe(gateName)
      expect(workflow.jobs.gate!.needs).toEqual(['changes', laneJob])
      expect(workflow.jobs.gate!.if).toContain('always()')
      expect(workflow.jobs[laneJob]!.needs).toBe('changes')
      expect(source).toContain(
        `node scripts/ci-lane-selection.mjs ${laneJob === 'visual' ? 'visual' : 'host'}`
      )
      expect(required).toContain(gateName)
    }
    expect(required).toContain('Validation / Gate')

    // The pixel suites are chosen from the change, never by pull-request number parity.
    const visualLane = readFileSync(resolve(root, '.github/workflows/visual-lane.yml'), 'utf8')
    expect(visualLane).not.toContain('PR_NUMBER')
    expect(visualLane).not.toContain('% 2')
    expect(visualLane).toContain('RUN_WORKSPACE: ${{ needs.changes.outputs.workspace }}')
    expect(visualLane).toContain('RUN_CHAT: ${{ needs.changes.outputs.chat }}')
  })

  test('selects the native release proof for Windows extractor changes', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/workflows/release-assets.yml'), 'utf8')
    ) as ReleaseWorkflow & {
      on: { pull_request: { paths: string[]; types: string[] } }
    }
    expect(workflow.on.pull_request.paths).toContain(
      'scripts/build-windows-electrobun-extractor.mjs'
    )
    expect(workflow.on.pull_request.paths).toContain(
      'scripts/build-windows-electrobun-extractor.test.ts'
    )
    // The paired Hutch pins the Linux release preflight enforces.
    expect(workflow.on.pull_request.paths).toContain('scripts/hutch-cottontail-preflight.mjs')
    expect(workflow.on.pull_request.paths).toContain(
      'scripts/fixtures/hutch-preflight-electrobun-resolver.cjs'
    )
    expect(workflow.on.pull_request.types).toContain('ready_for_review')
    expect(workflow.on.pull_request.types).toContain('synchronize')
    expect(workflow.jobs['validate-release']!.if).toContain(
      'github.event.pull_request.draft == false'
    )
    expect(workflow.jobs['validate-release']!.if).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository'
    )
    expect(workflow.jobs.native!.needs).toBe('validate-release')
    expect(workflow.jobs.native!.if).toContain("needs.validate-release.outputs.native == 'true'")
    expect(workflow.jobs.publish!.if).not.toContain("github.event_name == 'pull_request'")
  })

  test('builds desktop releases entirely on GitHub-hosted runners', () => {
    const workflow = readFileSync(resolve(root, '.github/workflows/release-assets.yml'), 'utf8')
    expect(workflow).not.toContain('self-hosted')
    expect(workflow).not.toContain('self_hosted')
    expect(workflow).not.toContain('CI_BILLING_PAUSED')
    expect(workflow).not.toContain('cargo-xwin')
    expect(workflow).not.toContain('CI_BILLING_GATE_BACKUP')
    // Bash-syntax steps must not fall back to the Windows default shell.
    expect(workflow).toContain('defaults:')
    expect(workflow).toContain('shell: bash')
    // Every public daily requires real installers on matching hosted operating systems.
    expect(workflow).toContain('runs-on: macos-14')
    expect(workflow).toContain('runner: ubuntu-24.04')
    expect(workflow).toContain('runner: windows-2025')
    expect(workflow).toContain('node ../../../scripts/build-windows-electrobun-extractor.mjs')
    expect(workflow).toContain('if [[ "${{ runner.os }}" == Windows ]]; then')
    expect(workflow).toContain('test-desktop-release-install.mjs')
    expect(workflow).toContain('max-parallel: 2')
    expect(workflow).toContain('bun run --cwd packages/types build')
    expect(workflow).toContain('bun run shell:client:build')
    const releaseVersionStep = workflow.indexOf('name: Set desktop version from release tag')
    const installDependenciesStep = workflow.indexOf('name: Install dependencies')
    const installShellDependenciesStep = workflow.indexOf('name: Install shell dependencies')
    const buildBundleStep = workflow.indexOf('name: Build shell bundle (unsigned, stable)')
    expect(releaseVersionStep).toBeGreaterThan(workflow.indexOf('name: Checkout release'))
    expect(installDependenciesStep).toBeLessThan(installShellDependenciesStep)
    expect(installShellDependenciesStep).toBeLessThan(releaseVersionStep)
    expect(releaseVersionStep).toBeLessThan(buildBundleStep)
    expect(workflow).toContain("if: steps.reuse.outputs.reused != 'true'")
    expect(workflow).toContain(
      'RELEASE_VERSION: ${{ needs.validate-release.outputs.release_version }}'
    )
    expect(workflow).toContain('node scripts/set-desktop-release-version.mjs "$RELEASE_VERSION"')
    expect(workflow).toContain('packaged_version')
    expect(workflow).toContain(
      'node ../../../scripts/check-desktop-payload-version.mjs "$payload" "$RELEASE_VERSION"'
    )
    expect(workflow).not.toContain('readFileSync(process.argv[1], "utf8")')
    const electrobunConfig = readFileSync(
      resolve(root, 'apps/desktop/shell/electrobun.config.ts'),
      'utf8'
    )
    expect(electrobunConfig).toContain("import desktopPackage from '../package.json'")
    expect(electrobunConfig).toContain('version: desktopPackage.version')
    // Release bundles build in stable mode; the default dev env only ever
    // produces build/dev-* bundles, which must never reach a release.
    expect(workflow).toContain('bunx --bun electrobun build --env=stable')
    // The supervised terminal sidecar is a bundled component: the release
    // build must stage its bundle before electrobun's copy stage picks it up
    // (apps/desktop/scripts/shell.mjs is the dev-side source of truth), and
    // the verify gate must assert the staged artifact reached the payload —
    // without it the packaged shell boots truthfully without supervision.
    expect(workflow).toContain('bun build src/dev-runtime/terminal/sidecar/entry.ts')
    expect(workflow).toContain(
      "grep -qx 'Adea.app/Contents/Resources/app/dev-runtime-sidecar/entry.js'"
    )
    expect(workflow).toContain('apps/desktop/shell/artifacts/')
    // The payload must keep rejecting Electrobun's own unsigned
    // `*-update.json`; the update channel is the signed `latest.json` this
    // lane publishes beside the archives, so the gate is the contract rather
    // than any TODO marker.
    expect(workflow).toContain('The bundle payload must not carry an updater manifest')
    // A failed shell build fails the lane; no retry-and-continue pattern may
    // soften it back into shipping asset-free releases.
    const jobs = (Bun.YAML.parse(workflow) as ReleaseWorkflow).jobs
    for (const job of [jobs.desktop!, jobs.native!]) {
      for (const step of job.steps ?? []) {
        if (step['continue-on-error']) expect(step.uses).toContain('actions/download-artifact@')
        if (step.run?.includes('electrobun build'))
          expect(step['continue-on-error']).toBeUndefined()
      }
    }
    expect(workflow).not.toContain('Retry desktop bundle build')
    // The verify gate asserts the bundle structure, not just an asset count.
    expect(workflow).toContain('Chromium Embedded Framework.framework/Chromium Embedded Framework')
    expect(workflow).toContain('Adea.app/Contents/Resources/app/client/index.html')
    expect(workflow).toContain('Adea.app/Contents/Resources/AppIcon.icns')
    expect(workflow).toContain('Verify the signed update feed is published')
    // The Rust lane is gone: no tauri action, signing secrets, or updater
    // channel may come back. The lane publishes and signs the latest.json
    // feed, but it must not poll it (the shell does that at runtime).
    expect(workflow).not.toContain('tauri')
    expect(workflow).not.toContain('cargo')
    expect(workflow).not.toContain('Verify updater channel')
    expect(workflow).not.toContain('releases/latest/download/latest.json')
    expect(workflow).not.toContain('r2.cloudflarestorage.com')
    expect(workflow).not.toContain('updates.adea.dev')
    expect(workflow).not.toContain('name: desktop-updater-pages')
    expect(workflow).not.toContain('deploy-pages')
    expect(workflow).not.toContain('name: github-pages')
    expect(workflow).not.toContain('brew install awscli')
    expect(workflow).not.toContain('release-runner')
    expect(existsSync(resolve(root, '.github/release-runner'))).toBeFalse()
    expect(existsSync(resolve(root, 'scripts/manual-release.mjs'))).toBeFalse()
    expect(existsSync(resolve(root, 'scripts/release-runners.mjs'))).toBeFalse()
    expect(existsSync(resolve(root, 'scripts/native-smoke.mjs'))).toBeFalse()
  })

  test('publishes only after native jobs succeed and verifies both daily and dev uploads', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(resolve(root, '.github/workflows/release-assets.yml'), 'utf8')
    ) as ReleaseWorkflow
    const publish = workflow.jobs.publish!
    const nativeJob = workflow.jobs.native!
    expect(nativeJob.needs).toBe('validate-release')
    const nativeGuard = nativeJob.if!.replaceAll(
      'needs.validate-release',
      "needs['validate-release']"
    )
    const nativeAllowed = (result: string, native: string) =>
      runInNewContext(nativeGuard, {
        needs: { 'validate-release': { result, outputs: { native } } },
      })
    expect(nativeAllowed('success', 'true')).toBe(true)
    expect(nativeAllowed('failure', 'true')).toBe(false)
    expect(nativeAllowed('success', 'false')).toBe(false)
    const guard = publish
      .if!.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
      .replaceAll('needs.validate-release', "needs['validate-release']")
    const allowed = (
      event: string,
      ref = 'refs/heads/main',
      tag = 'v2026.10.26',
      nativeResult = 'success',
      native = 'true',
      desktopResult = 'success',
      isCancelled = false
    ) =>
      runInNewContext(guard, {
        cancelled: () => isCancelled,
        github: { event_name: event, ref },
        inputs: { tag },
        needs: {
          'validate-release': { outputs: { publish: 'true', native } },
          desktop: { result: desktopResult },
          native: { result: nativeResult },
        },
      })
    expect(allowed('pull_request')).toBe(false)
    expect(allowed('workflow_dispatch', 'refs/heads/unreviewed')).toBe(false)
    expect(allowed('workflow_dispatch', 'refs/heads/main', '')).toBe(false)
    expect(allowed('release')).toBe(true)
    expect(allowed('workflow_dispatch')).toBe(true)
    expect(allowed('workflow_dispatch', 'refs/heads/main', 'v2026.10.26', 'failure')).toBe(false)
    expect(allowed('workflow_dispatch', 'refs/heads/main', 'v2026.10.26', 'skipped')).toBe(false)
    expect(allowed('release', 'refs/heads/main', 'v2026.10.26', 'success', 'true', 'failure')).toBe(
      false
    )
    expect(
      allowed('release', 'refs/heads/main', 'v2026.10.26', 'success', 'true', 'success', true)
    ).toBe(false)
    expect(
      allowed('workflow_dispatch', 'refs/heads/main', 'v2026.10.26-dev.900', 'skipped', 'false')
    ).toBe(true)
    expect(publish.needs).toEqual(['validate-release', 'desktop', 'native'])
    expect(publish.if).toContain("needs.desktop.result == 'success'")
    expect(publish.if).toContain("needs.native.result == 'success'")
    expect(publish.if).toContain("needs.validate-release.outputs.native == 'false'")
    expect(workflow.jobs['verify-assets']!.needs).toEqual(['validate-release', 'publish'])
    expect(workflow.jobs['verify-assets']!.if).toBe("needs.publish.result == 'success'")
    expect(
      publish.steps!.find((step: any) => step.run?.includes('release-control.mjs publish'))
    ).toBeDefined()
  })

  test('every main commit uses immutable SHA identity and never prunes history', () => {
    const source = readFileSync(resolve(root, '.github/workflows/dev-build.yml'), 'utf8')
    const workflow = Bun.YAML.parse(source)
    expect(workflow.on.push.branches).toEqual(['main'])
    expect(workflow.concurrency['cancel-in-progress']).toBe(false)
    expect(workflow.concurrency.group).toContain('github.sha')
    expect(source).toContain('fetch-depth: 0')
    expect(source).toContain('SOURCE_SHA: ${{ github.sha }}')
    expect(source).toContain('node scripts/release-control.mjs cut dev')
    expect(source).not.toContain('chore(main): release')
    expect(source).not.toContain('gh release delete')
    const helper = readFileSync(resolve(root, 'scripts/release-control.mjs'), 'utf8')
    expect(helper).toContain("'--first-parent'")
    expect(helper).toContain("'release-assets.yml'")
    expect(helper).toContain('qualificationFor')
    expect(helper).not.toContain('--clobber')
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
    const shellScript = readFileSync(resolve(root, 'apps/desktop/scripts/shell.mjs'), 'utf8')
    expect(shellScript).not.toContain('stampAppIcons')
  })

  test('keeps one canonical changelog and versions every private workspace in lockstep', () => {
    const releaseConfig = JSON.parse(
      readFileSync(resolve(root, 'release-please-config.json'), 'utf8')
    )
    const extraFiles = new Set(
      releaseConfig['extra-files'].map((entry: { path: string }) => entry.path)
    )

    // The previous Rust crate's Cargo manifests are gone; a release-please
    // updater that still points at them would silently stop versioning a file.
    expect([...extraFiles].filter((path: string) => path.includes('src-tauri'))).toEqual([])
    expect([...extraFiles].filter((path: string) => /Cargo\.(toml|lock)$/.test(path))).toEqual([])

    for (const workspaceGroup of ['apps', 'packages']) {
      for (const workspace of readdirSync(resolve(root, workspaceGroup))) {
        const packagePath = `${workspaceGroup}/${workspace}/package.json`
        if (!existsSync(resolve(root, packagePath))) continue
        expect(extraFiles.has(packagePath)).toBeTrue()
        expect(existsSync(resolve(root, workspaceGroup, workspace, 'CHANGELOG.md'))).toBeFalse()
      }
    }
  })
})
