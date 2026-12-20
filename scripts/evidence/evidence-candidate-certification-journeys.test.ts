import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  repositoryCheckout,
  runCleanCheckoutJourney,
  runDisposableIntegrationJourney,
  runPackageConsumerJourney,
  runCertificationCommand,
  type CertificationCheckout,
  type CertificationCommandOperations,
  type CleanCheckoutJourneyOptions,
  type DeclaredPackage,
  type Journey,
} from './evidence-candidate-certification.ts'

/** A committed fixture repository, and the ways a test reads it. */
interface FixtureRepository {
  root: string
  baseHead: string
  checkout: CertificationCheckout
  git: (...args: string[]) => string
}

/** One journey the CLI asked for: its lane, the files it runs and the target it names. */
interface JourneyRequest {
  kind?: string
  files: readonly string[]
  databaseUrl?: string
}

/** The one journey call the CLI made for the lane, kind or target the test names. */
function callFor(
  calls: readonly JourneyRequest[],
  match: (call: JourneyRequest) => unknown
): JourneyRequest {
  const call = calls.find(match)
  if (!call) throw new Error('the CLI planned no such journey')
  return call
}

/** A path the fixture recorded: a test reads the one it wrote. */
function recorded(path: string | null | undefined): string {
  if (typeof path !== 'string') throw new Error('the fixture recorded no path')
  return path
}

function fixture<T>(files: Record<string, string>, use: (repository: FixtureRepository) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'adea-journey-unit-'))
  const git = (...args: string[]): string => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
    return result.stdout.trim()
  }
  try {
    const contents: Record<string, string> = {
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        workspaces: ['packages/*'],
      }),
      ...files,
    }
    for (const [path, text] of Object.entries(contents)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    // A local fixture dependency produces a real lockfile even when the fixture has no workspace packages.
    const packagePath = join(root, 'package.json')
    const manifest = JSON.parse(readFileSync(packagePath, 'utf8'))
    writeFileSync(
      packagePath,
      JSON.stringify({
        ...manifest,
        dependencies: {
          ...manifest.dependencies,
          'candidate-fixture-dep': 'file:./fixture-dependency',
        },
      })
    )
    mkdirSync(join(root, 'fixture-dependency'), { recursive: true })
    writeFileSync(
      join(root, 'fixture-dependency', 'package.json'),
      JSON.stringify({ name: 'candidate-fixture-dep', version: '1.0.0' })
    )
    const lock = spawnSync('bun', ['install', '--lockfile-only'], {
      cwd: root,
      encoding: 'utf8',
    })
    if (lock.status !== 0) throw new Error(lock.stderr)
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('add', '.')
    git('commit', '-qm', 'candidate')
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    return use({
      root,
      baseHead: git('rev-parse', 'HEAD'),
      checkout: repositoryCheckout(root),
      git,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function junit(
  args: readonly string[],
  { fail = false, skipped = false }: { fail?: boolean; skipped?: boolean } = {}
) {
  const output = args
    .find((arg) => arg.startsWith('--reporter-outfile='))
    ?.split('=')
    .slice(1)
    .join('=')
  if (!output) throw new Error('missing JUnit argument')
  writeFileSync(
    output,
    `<testsuites><testsuite><testcase name="observed case">${fail ? '<failure message="failed"/>' : skipped ? '<skipped/>' : ''}</testcase></testsuite></testsuites>`
  )
}
const ok = { status: 0, stdout: '', stderr: '' }

test('clean journey executes committed bytes with native preload and records passing JUnit before cleanup', () =>
  fixture(
    {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        scripts: { test: 'bun test --preload ./preload.mjs --conditions=browser' },
      }),
      'preload.mjs': '// preload',
      'proof.test.ts': '// candidate bytes',
    },
    ({ root, baseHead, checkout }) => {
      writeFileSync(join(root, 'proof.test.ts'), '// dirty replacement')
      let executedRoot
      const result = runCleanCheckoutJourney({
        checkout,
        baseHead,
        files: ['proof.test.ts'],
        execute: (executable, args, options) => {
          executedRoot = options.cwd
          expect(executable).toBe('bun')
          expect(readFileSync(join(options.cwd, 'proof.test.ts'), 'utf8')).toBe(
            '// candidate bytes'
          )
          expect(args).toContain('--conditions=browser')
          expect(args).toContain(join(options.cwd, 'preload.mjs'))
          expect(options.env?.CI).toBe('1')
          junit(args)
          return ok
        },
      })
      expect(result.status).toBe('passed')
      expect(result.results[0].passing).toEqual(['observed case'])
      expect(existsSync(recorded(executedRoot))).toBe(false)
      expect(readFileSync(join(root, 'proof.test.ts'), 'utf8')).toBe('// dirty replacement')
    }
  ))

for (const scenario of ['failure', 'missing-junit', 'skipped', 'timeout'])
  test(`clean journey refuses ${scenario} execution as a passing lane`, () =>
    fixture({ 'proof.test.ts': '// proof' }, ({ baseHead, checkout }) => {
      const result = runCleanCheckoutJourney({
        checkout,
        baseHead,
        files: ['proof.test.ts'],
        conditions: 'browser',
        execute: (_command, args) => {
          expect(args).toContain('--conditions=browser')
          if (scenario === 'failure') {
            junit(args, { fail: true })
            return { status: 1, stderr: 'failed', stdout: '' }
          }
          if (scenario === 'skipped') junit(args, { skipped: true })
          if (scenario === 'timeout')
            return {
              status: null,
              error: new Error('timeout'),
              signal: 'SIGTERM',
              stderr: 'this test timed out after 20ms',
            }
          return ok
        },
      })
      expect(result.status).toBe('failed')
      expect(result.exitCode).toBe(1)
      expect(result.results[0].status).toBe(scenario === 'missing-junit' ? 'skipped' : 'failed')
      if (scenario === 'timeout') expect(result.results[0].timeouts).toBe(1)
      expect(existsSync(recorded(result.checkout))).toBe(false)
    }))

test('clean journey rejects an archive filtered away from its committed tree before executing', () =>
  fixture(
    { '.gitattributes': 'excluded.txt export-ignore\n', 'excluded.txt': 'required candidate file' },
    ({ baseHead, checkout }) => {
      let called = false
      const result = runCleanCheckoutJourney({
        checkout,
        baseHead,
        files: [],
        execute: () => {
          called = true
          return ok
        },
      })
      expect(result.status).toBe('failed')
      expect(result.reason).toContain('exported tree does not match')
      expect(result.detail?.missing).toContain('excluded.txt')
      expect(called).toBe(false)
      expect(existsSync(recorded(result.checkout))).toBe(false)
    }
  ))

const buildFiles = {
  'packages/probe/package.json': JSON.stringify({
    name: '@adea-ai/probe',
    version: '1.0.0',
    scripts: { build: 'bun build.mjs' },
  }),
  'proof.test.ts': "import {value} from '@adea-ai/probe'",
}

test('clean journey stops before tests on build failure and retains a failed consumer even if tests pass', () =>
  fixture(buildFiles, ({ root, baseHead, checkout }) => {
    let executed = false
    const common: CleanCheckoutJourneyOptions = {
      checkout,
      baseHead,
      files: ['proof.test.ts'],
      execute: (_command, args) => {
        executed = true
        junit(args)
        return ok
      },
    }
    const failed = runCleanCheckoutJourney({
      ...common,
      buildPackages: (cwd, dirs) => {
        expect(cwd).not.toBe(root)
        expect(dirs).toEqual(['packages/probe'])
        return [{ package: 'packages/probe', status: 'failed', exitCode: 7 }]
      },
    })
    expect(failed.status).toBe('failed')
    expect(failed.exitCode).toBe(7)
    expect(executed).toBe(false)
    const consumed = runCleanCheckoutJourney({
      ...common,
      buildPackages: () => [{ package: 'packages/probe', status: 'built', exitCode: 0 }],
      consumePackage: ({ packageRoot, declared }) => {
        expect(packageRoot).not.toContain(root)
        expect(declared.name).toBe('@adea-ai/probe')
        return {
          kind: 'package-consumer',
          package: 'packages/probe',
          status: 'failed',
          command: 'bun pm pack',
          exitCode: 1,
          reason: 'export absent',
        }
      },
    })
    expect(executed).toBe(true)
    expect(consumed.results[0].status).toBe('passed')
    expect(consumed.status).toBe('failed')
    expect(consumed.reason).toContain('1 consumer checks failed')
  }))

test('database journey refuses an absent or nonloopback target before any execution', () =>
  fixture({}, ({ checkout, baseHead }) => {
    let calls = 0
    const execute = () => {
      calls++
      return ok
    }
    expect(
      runDisposableIntegrationJourney({ checkout, baseHead, files: [], databaseUrl: '', execute })
        .status
    ).toBe('not-required')
    expect(
      runDisposableIntegrationJourney({
        checkout,
        baseHead,
        files: ['proof.test.ts'],
        databaseUrl: 'postgres://example.invalid/db',
        execute,
      }).status
    ).toBe('unavailable')
    expect(calls).toBe(0)
  }))

for (const succeeds of [true, false])
  test(`database journey preserves explicit loopback targets and ${succeeds ? 'passing' : 'failing'} test evidence`, () =>
    fixture({ 'proof.test.ts': '// proof' }, ({ checkout, baseHead }) => {
      let executedRoot
      const result = runDisposableIntegrationJourney({
        checkout,
        baseHead,
        files: ['proof.test.ts'],
        databaseUrl: 'postgres://127.0.0.1:55432/synthetic',
        databaseMigrationUrl: 'postgres://localhost:55432/synthetic',
        execute: (_command, args, options) => {
          executedRoot = options.cwd
          expect(args).toContain('--conditions=react-server')
          expect(options.env?.DATABASE_URL_UNPOOLED).toBe(options.env?.DATABASE_URL)
          expect(options.env?.DATABASE_MIGRATION_URL).toBe('postgres://localhost:55432/synthetic')
          junit(args, { fail: !succeeds })
          return succeeds ? ok : { status: 1, stderr: 'synthetic failure' }
        },
      })
      expect(result.status).toBe(succeeds ? 'passed' : 'failed')
      expect(result.results[0].passing).toEqual(succeeds ? ['observed case'] : [])
      expect(existsSync(recorded(executedRoot))).toBe(false)
    }))

test('database journey build failure stops before database test invocation', () =>
  fixture(buildFiles, ({ checkout, baseHead }) => {
    let called = false
    const result = runDisposableIntegrationJourney({
      checkout,
      baseHead,
      files: ['proof.test.ts'],
      databaseUrl: 'postgres://localhost/synthetic',
      buildPackages: () => [{ package: 'packages/probe', status: 'failed', exitCode: 2 }],
      execute: () => {
        called = true
        return ok
      },
    })
    expect(result.status).toBe('failed')
    expect(result.exitCode).toBe(2)
    expect(called).toBe(false)
  }))

function consumerScenario(
  mode: string,
  declared: DeclaredPackage = {
    name: '@adea-ai/probe',
    version: '1.0.0',
    exports: {
      '.': { import: './dist/index.js', types: './dist/index.d.ts' },
      './*': './dist/*.js',
    },
  }
) {
  return fixture({}, ({ root }) => {
    let scratch
    let calls = 0
    const result = runPackageConsumerJourney({
      packageRoot: root,
      packagePath: 'packages/probe',
      declared,
      execute: (_command, args, options) => {
        calls++
        if (args[0] === 'pm') {
          scratch = args[args.indexOf('--destination') + 1]
          if (mode === 'pack-failure') return { status: 1, stderr: 'cannot pack' }
          if (mode === 'pack-startup')
            return { status: null, error: new Error('missing bun'), stderr: '' }
          if (mode !== 'no-tarball')
            writeFileSync(join(scratch, 'probe.tgz'), 'packed synthetic payload')
          return ok
        }
        expect(args[0]).toBe('add')
        if (mode === 'install-failure') return { status: 1, stderr: 'cannot install' }
        if (mode === 'missing-manifest') return ok
        const installed = join(options.cwd, 'node_modules', declared.name)
        mkdirSync(join(installed, 'dist'), { recursive: true })
        writeFileSync(
          join(installed, 'package.json'),
          JSON.stringify(mode === 'mismatch' ? { name: 'wrong', version: '2.0.0' } : declared)
        )
        if (mode !== 'missing-exports') {
          writeFileSync(join(installed, 'dist/index.js'), 'export const value=1')
          writeFileSync(join(installed, 'dist/index.d.ts'), 'export declare const value:1')
        }
        return ok
      },
    })
    expect(existsSync(recorded(scratch))).toBe(false)
    return { result, calls }
  })
}
for (const [mode, reason] of [
  ['pack-failure', 'could not be packed'],
  ['pack-startup', 'could not be packed'],
  ['no-tarball', 'no tarball'],
  ['install-failure', 'could not install'],
  ['missing-manifest', 'no package.json'],
  ['mismatch', 'version 2.0.0'],
  ['missing-exports', 'does not satisfy'],
])
  test(`consumer refuses ${mode} while preserving cleanup`, () => {
    const { result } = consumerScenario(mode)
    expect(result.status).toBe('failed')
    expect(result.reason).toContain(reason)
  })
test('consumer validates conditional/wildcard exports and reports workspace-only packages without installation', () => {
  expect(consumerScenario('valid').result.status).toBe('passed')
  const { result, calls } = consumerScenario('valid', {
    name: '@adea-ai/probe',
    version: '1.0.0',
    dependencies: { '@adea-ai/types': 'workspace:*' },
  })
  expect(result.status).toBe('workspace-only')
  expect(calls).toBe(1)
})

function command(root: string, args: string[], operations: CertificationCommandOperations = {}) {
  let out = '',
    error = ''
  const status = runCertificationCommand(args, {
    repositoryRoot: root,
    writeOut: (text) => {
      out += text
    },
    writeError: (text) => {
      error += text
    },
    operations,
  })
  return { status, out, error }
}

test('direct CLI boundary retains parsing/errors, strict JSON, and exact-root source reporting', () =>
  fixture({}, ({ root, baseHead }) => {
    const manifest = {
      repositories: { adea: { rootCommit: baseHead, sourceSha: baseHead } },
      compatibility: { contractVersions: ['fixture/v1'] },
      entries: [],
    }
    const path = join(root, 'manifest.json')
    writeFileSync(path, JSON.stringify(manifest))
    const plain = command(root, [
      'manifest.json',
      '--json',
      '--base',
      baseHead,
      '--repo',
      'adea=unused',
    ])
    expect(plain.status).toBe(0)
    expect(plain.error).toBe('')
    expect(JSON.parse(plain.out).base.commit).toBe(baseHead)
    const strict = command(root, ['manifest.json', '--strict', '--json'])
    expect(strict.status).toBe(1)
    expect(JSON.parse(strict.out).certification.certified).toBe(0)
    expect(command(root, ['--unexpected']).error).toContain('unknown option')
    expect(command(root, ['.']).error).toContain('not a file')
    expect(command(root, ['manifest.json', '--base', 'main']).error).toContain('full 40-character')
    writeFileSync(path, '{broken')
    expect(command(root, ['manifest.json']).status).toBe(1)
  }))

test('CLI run partitions native/browser/database lanes and cannot certify unmapped synthetic results', () =>
  fixture(
    {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        scripts: { 'test:coverage': 'bun test packages/types/tests/unit scripts/*.test.ts' },
      }),
      'packages/types/tests/unit/proof.test.ts': '// proof',
      'apps/web/test/account-directory-pages.test.ts': '// browser proof',
      'packages/db/tests/integration/proof.test.ts': '// database proof',
      'packages/types/tests/unit/qualifier.test.ts': '// singular qualification subject',
    },
    ({ root, baseHead }) => {
      const paths = [
        'packages/types/tests/unit/proof.test.ts',
        'apps/web/test/account-directory-pages.test.ts',
        'packages/db/tests/integration/proof.test.ts',
      ]
      const manifest = {
        repositories: { adea: { rootCommit: baseHead, sourceSha: baseHead } },
        compatibility: { contractVersions: ['fixture/v1'] },
        entries: paths.map((path, i) => ({
          id: `A0${i + 1}`,
          repoEvidence: [
            { kind: 'test-reference', repository: 'adea', path, name: 'observed case' },
          ],
          gaps: [] as string[],
        })),
      }
      manifest.entries.push({
        id: 'A04',
        repoEvidence: [],
        gaps: ['singular qualification subject'],
      })
      writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest))
      const calls: JourneyRequest[] = []
      const result = command(
        root,
        [
          'manifest.json',
          '--run',
          '--json',
          '--database-url',
          'postgres://127.0.0.1/synthetic',
          '--database-migration-url',
          'postgres://localhost/synthetic',
          '--candidate-manifest',
          'absent.json',
        ],
        {
          clean: (options): Journey => {
            calls.push(options)
            return {
              kind: options.kind ?? 'clean-checkout',
              status: 'passed',
              command: 'bun test',
              exitCode: 0,
              reason: null,
              results: options.files.map((file) => ({
                file,
                command: `bun test ${file}`,
                exitCode: 0,
                status: 'passed',
                pass: 1,
                fail: 0,
                timeouts: 0,
                durationMs: 0,
                passing: ['observed case'],
                failed: [],
                stderr: null,
              })),
            }
          },
          disposable: (options): Journey => {
            calls.push(options)
            return {
              kind: 'disposable-integration',
              status: 'unavailable',
              command: null,
              exitCode: null,
              reason: 'no disposable database was named',
              results: [],
            }
          },
        }
      )
      expect(result.status, result.error).toBe(0)
      expect(callFor(calls, (call) => call.kind === 'browser-condition').files).toEqual([paths[1]])
      expect(callFor(calls, (call) => call.databaseUrl).files).toEqual([paths[2]])
      expect(callFor(calls, (call) => call.kind === 'discovered').files).toContain(
        'packages/types/tests/unit/qualifier.test.ts'
      )
      const report = JSON.parse(result.out)
      expect(report.certification.certified).toBe(0)
      expect(report.entries.find((entry: { id: string }) => entry.id === 'A04').status).toBe(
        'pending'
      )
    }
  ))
