import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

function fixtureGit(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

type Step = string | Record<string, { command?: string; name?: string; extra?: string } | undefined>
type Job = {
  macos?: { xcode: string }
  machine?: { image: string } | true
  resource_class?: string
  environment?: Record<string, string>
  steps: Step[]
}
type WorkflowJob = Record<
  string,
  {
    context?: string[]
    'serial-group'?: string
    requires?: (string | Record<string, string[]>)[]
    filters?: { tags?: { only?: string } }
  }
>

type GitLabJob = {
  extends?: string | string[]
  needs?: ({ job: string; artifacts?: boolean; optional?: boolean } | string)[]
  rules?: { when?: string }[]
  artifacts?: { when?: string; paths?: string[] }
  resource_group?: string
  tags?: string[]
  variables?: Record<string, string>
  script?: string[]
}

/** GitLab's `extends` merge: parents in order, later ones and the job's own keys win. */
function resolveExtends(
  raw: Record<string, GitLabJob>,
  name: string,
  seen: readonly string[] = []
): GitLabJob {
  const job = raw[name]
  // .adea-linux and .adea-macos come from the included shared templates; the lint API checks the
  // merge with those, and nothing this test asserts about the lane is inherited from them.
  if (!job && name.startsWith('.')) return {}
  if (!job) throw new Error(`no job ${name}`)
  if (seen.includes(name)) throw new Error(`extends cycle: ${[...seen, name].join(' -> ')}`)
  const parents = job.extends === undefined ? [] : [job.extends].flat()
  const merged = parents.reduce<GitLabJob>(
    (acc, parent) => ({ ...acc, ...resolveExtends(raw, parent, [...seen, name]) }),
    {}
  )
  return { ...merged, ...job }
}

describe('CircleCI desktop release', () => {
  const config = Bun.YAML.parse(read('.circleci/config.yml')) as {
    parameters: Record<string, { default: boolean }>
    commands: Record<string, { steps: Step[] }>
    jobs: Record<string, Job>
    'job-groups': Record<string, { jobs: WorkflowJob[] }>
    workflows: Record<string, { when: unknown; jobs: WorkflowJob[] }>
  }
  const workflow = config.workflows['desktop-release']!
  const lane = config['job-groups']['desktop-release-lane']!
  const entry = (name: string) => lane.jobs.find((job) => name in job)![name]!
  const commands = (job: Job) =>
    job.steps.flatMap((step) =>
      typeof step === 'string'
        ? []
        : Object.values(step).flatMap((v) => (v?.command ? [v.command] : []))
    )

  const windowsCandidateTrigger = {
    equal: [
      "Merge branch 'fix/adea-windows-cef-codec' into 'main'",
      '<< pipeline.git.commit.subject >>',
    ],
  }

  test('GitLab runs the Linux desktop release from a release tag', () => {
    const gitlab = read('.gitlab-ci.yml')
    const block =
      gitlab.match(/(?:^|\n)desktop-daily-linux:\n([\s\S]*?)(?=\n[a-zA-Z0-9_-]+:\n|$)/)?.[1] ?? ''
    expect(block).toContain('bash scripts/desktop-release.sh daily')
    expect(block).toContain('CI_COMMIT_TAG')
    expect(block).toContain('linux-x64')
    expect(block).toContain('DESKTOP_RELEASE_DRY_RUN')
    expect(existsSync(resolve(root, '.gitlab/desktop-release.yml'))).toBe(false)
    expect(existsSync(resolve(root, '.gitlab/desktop-qualify.yml'))).toBe(false)
  })

  test('GitLab runs the whole staged-Daily lane, not only the Linux daily', () => {
    const raw = Bun.YAML.parse(read('.gitlab-ci.yml')) as Record<string, GitLabJob>
    // GitLab resolves `extends` before it reads a job; the lint API checks the merged result, so
    // this reads the same merged shape rather than raw keys the job inherits.
    const gitlab = new Proxy({} as Record<string, GitLabJob>, {
      get: (_target, name: string) => resolveExtends(raw, name),
    })
    const laneJobs = [
      'desktop-daily-macos',
      'desktop-daily-windows',
      'desktop-daily-linux',
      'desktop-daily-linux-formats',
      'desktop-daily-linux-catch-up',
      'desktop-qualify-linux',
      'desktop-daily-advance',
      'desktop-stable',
    ]
    const needs = (name: string) =>
      (gitlab[name]!.needs ?? []).map((need) => (typeof need === 'string' ? need : need.job))
    const lanes = [...new Set(laneJobs.map((job) => gitlab[job]!.resource_group))]
    // One lane at a time across the whole project, as CircleCI's serial-group was.
    expect(lanes).toEqual(['adea-desktop-release'])
    // Every job except the macOS one runs on the native x86-64 runner: Electrobun's linux-x64
    // Hutch cannot run under emulation.
    const nativeHosts = laneJobs.filter(
      (candidate) => !['desktop-daily-macos', 'desktop-daily-windows'].includes(candidate)
    )
    for (const job of nativeHosts) {
      expect(gitlab[job]!.tags, job).toContain('linux-x64')
      expect(gitlab[job]!.tags, job).toContain('size-medium-plus')
    }
    // The order of the tag lane, and that a broken platform never holds back the ones after it.
    expect(needs('desktop-daily-linux')).toContain('desktop-daily-macos')
    expect(needs('desktop-daily-linux-formats')).toContain('desktop-daily-linux')
    expect(needs('desktop-daily-advance')).toEqual(
      expect.arrayContaining([
        'desktop-daily-macos',
        'desktop-daily-windows',
        'desktop-daily-linux',
        'desktop-daily-linux-formats',
        'desktop-qualify-linux',
      ])
    )
    expect(needs('desktop-stable')).toContain('desktop-daily-advance')
    for (const job of ['desktop-daily-linux', 'desktop-daily-advance', 'desktop-stable']) {
      expect(
        gitlab[job]!.rules?.map((rule) => rule.when),
        job
      ).toContain('always')
    }
    // The held Daily pointers and the gate's evidence travel as artifacts, kept when a build failed.
    for (const job of laneJobs) {
      expect(gitlab[job]!.artifacts?.when, job).toBe('always')
      expect(gitlab[job]!.artifacts?.paths, job).toContain('desktop-lane/')
    }
    // A dry run rehearses one job's preflight; it never reaches the jobs that publish.
    for (const job of ['desktop-daily-linux-formats', 'desktop-daily-advance', 'desktop-stable']) {
      expect(
        gitlab[job]!.rules?.map((rule) => rule.when),
        job
      ).toContain('never')
    }
  })

  test('the Windows daily runs on the declared CI build host through Git Bash', () => {
    const raw = Bun.YAML.parse(read('.gitlab-ci.yml')) as Record<string, GitLabJob>
    const job = resolveExtends(raw, 'desktop-daily-windows')
    // The patched-installer build refuses an unnamed host; the job names the one it runs on.
    expect(job.variables?.ADEA_CI_BUILD_HOST).toBe('adea-windows-11')
    // The runner's shell executor is PowerShell, so the release runs through Git Bash.
    const script = (job.script ?? []).join('\n')
    expect(script).toContain('Git\\bin\\bash.exe')
    expect(script).toContain('bash scripts/desktop-release.sh daily')
    expect(script).toContain('aws')
    expect(job.tags).toContain('adea-windows')
  })

  test('the macOS daily runs on the shared Mac runner and names a missing tool', () => {
    const gitlab = read('.gitlab-ci.yml')
    const block =
      gitlab.match(/(?:^|\n)desktop-daily-macos:\n([\s\S]*?)(?=\n[a-zA-Z0-9_-]+:\n|$)/)?.[1] ?? ''
    // The runner owns the installs; the job fails fast and names what it lacks. The Mac's bsdtar
    // has no zstd filter, so zstd is one of the tools it must find.
    expect(block).toContain('for tool in bun node cmake zstd aws codesign')
    expect(block).toContain('bash scripts/desktop-release.sh daily')
    expect(block).not.toContain('mise exec cmake@')
  })

  test('the hosted Windows candidate uses protected source and stores artifacts only', () => {
    const flag = '<< pipeline.parameters.windows_exe_candidate >>'
    expect(config.parameters.windows_exe_candidate?.default).toBe(false)
    const candidate = config.workflows['windows-exe-candidate']!
    expect(candidate.when).toEqual({
      and: [
        { equal: ['main', '<< pipeline.git.branch >>'] },
        { equal: ['', '<< pipeline.git.tag >>'] },
        '<< pipeline.git.branch.is_default >>',
        { or: [flag, windowsCandidateTrigger] },
      ],
    })
    expect(candidate.jobs).toEqual(['desktop-windows-exe-candidate'])
    expect(config.workflows.release!.when).toMatchObject({
      and: expect.arrayContaining([{ not: flag }, { not: windowsCandidateTrigger }]),
    })

    const job = config.jobs['desktop-windows-exe-candidate']!
    expect(job.machine).toEqual({ image: 'windows-server-2022-gui:current' })
    expect(job.resource_class).toBe('windows.medium')
    expect(job.environment?.ADEA_CI_RESOURCE_CLASS).toBe(job.resource_class)
    const source = commands(job).join('\n')
    expect(source).toContain('credential.helper=')
    expect(source).toContain('https://gitlab.com/adea-ai/ade/adea.git')
    expect(source).toContain('merge-base --is-ancestor $env:CIRCLE_SHA1 refs/remotes/origin/main')
    expect(source).toContain('checkout --quiet --detach $env:CIRCLE_SHA1')
    expect(source).not.toContain('release-setup')
    expect(JSON.stringify(job.steps)).toContain('"store_artifacts":{"path":"windows-exe-candidate"')

    const script = read('scripts/stage-windows-exe-candidate.ps1')
    expect(script).toContain('ADEA_APP_RELEASE_VERSION = $version')
    expect(script).toContain('bun install --frozen-lockfile')
    expect(script).toContain('windows-candidate-inputs.ps1')
    expect(script).not.toContain('ADEA_APP_RENDERER')
    const cefPreparation = script.indexOf('& bun $cefCli build')
    expect(
      script.indexOf("$env:ADEA_CEF_HELPER_CACHE = Join-Path $work 'cef-helper'")
    ).toBeLessThan(cefPreparation)
    expect(cefPreparation).toBeGreaterThan(0)
    expect(cefPreparation).toBeLessThan(
      script.indexOf('& bun run --cwd apps/desktop build:release')
    )
    expect(script).toContain('Pinned Windows CEF helper preparation failed')
    expect(script).toContain('Expand-ReleaseHutchSetup')
    expect(script).toContain('build-windows-standalone')
    for (const receiptFlag of ['releaseAuthorized', 'signed', 'nativeClientInstallVerified']) {
      expect(script).toContain(receiptFlag + ' = $false')
    }
  })

  test('requires release tags, one release job at a time', () => {
    expect(workflow.when).toEqual({
      and: [
        { not: '<< pipeline.parameters.linux_arm64_candidate >>' },
        { not: '<< pipeline.parameters.windows_exe_candidate >>' },
        { matches: { pattern: '^v[0-9]+\\.[0-9]+\\.[0-9]+$', value: '<< pipeline.git.tag >>' } },
      ],
    })
    // CircleCI takes serial-group only on workflow invocations, and one key at most once per
    // workflow, so the whole lane is a job group serialized as a unit.
    expect(workflow.jobs).toEqual([
      {
        'desktop-release-lane': {
          'serial-group': '<< pipeline.project.slug >>/desktop-release',
          filters: { tags: { only: '/^v[0-9]+\\.[0-9]+\\.[0-9]+$/' } },
        },
      },
    ])
    expect(read('.circleci/config.yml')).not.toMatch(/^    serial-group:/m)
    for (const job of lane.jobs) {
      const [name, settings] = Object.entries(job)[0]!
      expect(config.jobs[name]).toBeDefined()
      expect(settings.filters?.tags?.only).toBe('/^v[0-9]+\\.[0-9]+\\.[0-9]+$/')
    }
    // Jobs that write the feed's shared files run one after another, never side by side.
    expect(entry('desktop-daily-windows').requires).toEqual([
      { 'desktop-daily-macos': ['success', 'failed', 'canceled'] },
    ])
    expect(entry('desktop-daily-linux').requires).toEqual([
      { 'desktop-daily-macos': ['success', 'failed', 'canceled'] },
      { 'desktop-daily-windows': ['success', 'failed', 'canceled'] },
    ])
    expect(entry('desktop-daily-linux-catch-up').requires).toEqual([
      { 'desktop-daily-linux': ['success', 'failed', 'canceled'] },
    ])
  })

  test('builds macOS on Apple silicon and linux-x64 natively, never emulated', () => {
    const mac = config.jobs['desktop-daily-macos']!
    expect(mac.macos).toEqual({ xcode: '27.2' })
    expect(mac.resource_class).toBe('m4pro.medium')
    expect(mac.steps[0]).toBe('checkout-release-tag')
    for (const name of ['desktop-daily-macos', 'desktop-daily-windows', 'desktop-daily-linux'])
      expect(
        commands(config.jobs[name]!).some((c) =>
          c.includes('bash scripts/desktop-release.sh daily')
        )
      ).toBeTrue()
    expect(commands(config.jobs['desktop-stable']!).join('\n')).toContain(
      'bash scripts/desktop-release.sh stable'
    )
  })

  test('Linux x64 writers use the dedicated runner and exact tag checkout', () => {
    for (const name of ['desktop-daily-linux', 'desktop-daily-linux-catch-up', 'desktop-stable']) {
      const job = config.jobs[name]!
      expect(job.machine).toBe(true)
      expect(job.resource_class).toBe('adea-ai/linux')
      expect(job.steps).toContainEqual({ 'release-tools': { 'cloud-cache': false } })
      expect(JSON.stringify(job.steps)).not.toContain('"save_cache"')
      const steps = job.steps.map((step) =>
        typeof step === 'string' ? step : Object.keys(step)[0]
      )
      expect(steps).toContain('checkout-release-tag')
      expect(steps).not.toContain('checkout')
      expect(steps).not.toContain('runner-setup')
      expect(steps).not.toContain('runner-cleanup')
      expect(steps.indexOf('checkout-release-tag')).toBeLessThan(steps.indexOf('release-tools'))
      if (name !== 'desktop-stable') {
        expect(commands(job).join('\n')).toContain('test "$(uname -m)" = x86_64')
        expect(steps.indexOf('linux-desktop-packages')).toBeLessThan(steps.indexOf('release-tools'))
      }
    }
  })

  test('Daily and Stable channel coordination use the owned runner and scoped scratch', () => {
    for (const [name, mode, output] of [
      ['desktop-daily-advance', 'advance', 'adea-desktop-daily'],
      ['desktop-stable', 'stable', 'adea-desktop-channels'],
    ] as const) {
      const job = config.jobs[name]!
      expect(job.machine).toBe(true)
      expect(job.resource_class).toBe('adea-ai/linux')
      expect(job.steps).toContain('checkout-release-tag')
      expect(job.steps).not.toContain('checkout')
      expect(job.steps).toContainEqual({ 'release-tools': { 'cloud-cache': false } })
      const shell = commands(job).join('\n')
      expect(shell).toContain('test "$(uname -sm)" = \'Linux x86_64\'')
      expect(shell).toContain('mktemp -d')
      expect(shell).toContain(`TMPDIR="$scratch" bash scripts/desktop-release.sh ${mode}`)
      expect(shell).toContain(`rm -rf -- "/tmp/${output}/$id"`)
      expect(shell.indexOf('mktemp -d')).toBeLessThan(
        shell.indexOf('bash scripts/desktop-release.sh')
      )
    }
  })

  test('release metadata and npm use the dedicated Linux runner with exact source checkout', () => {
    for (const name of ['release', 'publish']) {
      const job = config.jobs[name]!
      expect(job.machine).toBe(true)
      expect(job.resource_class).toBe('adea-ai/linux')
      const steps = job.steps.map((step) =>
        typeof step === 'string' ? step : Object.keys(step)[0]
      )
      expect(steps).toContain('checkout-release-main')
      expect(steps.indexOf('checkout-release-main')).toBeLessThan(
        steps.indexOf('hosted-release-node')
      )
      expect(steps).not.toContain('checkout')
      expect(steps).not.toContain('runner-setup')
      expect(steps.at(-1)).toBe('release-node-cleanup')
    }
    expect(config.workflows.release!.jobs).toEqual([
      { release: { context: 'release-please' } },
      { publish: { requires: ['release'], context: 'npm-publish' } },
    ])
    expect(commands(config.jobs.publish!).join('\n')).toContain(
      `NPM_ID_TOKEN=$(circleci run oidc get --claims '{"aud": "npm:registry.npmjs.org"}')`
    )
  })

  test('the release checkout binds the requested SHA to protected main, not merely to a tag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-release-main-'))
    const upstream = join(dir, 'upstream')
    mkdirSync(upstream)
    try {
      fixtureGit(upstream, 'init', '-q', '-b', 'main')
      fixtureGit(upstream, 'commit', '--allow-empty', '-qm', 'protected')
      const protectedSha = fixtureGit(upstream, 'rev-parse', 'HEAD')
      fixtureGit(upstream, 'tag', 'v1.0.0')
      fixtureGit(upstream, 'commit', '--allow-empty', '-qm', 'new protected tip')
      fixtureGit(upstream, 'switch', '-qc', 'untrusted')
      fixtureGit(upstream, 'commit', '--allow-empty', '-qm', 'outside protected history')
      const untrustedSha = fixtureGit(upstream, 'rev-parse', 'HEAD')
      fixtureGit(upstream, 'tag', 'v2.0.0')
      const step = config.commands['checkout-release-main']!.steps[0]!
      const publicRepo = 'https://gitlab.com/adea-ai/ade/adea.git'
      if (typeof step !== 'object' || !step.run?.command?.includes(publicRepo)) {
        throw new Error('expected the public GitLab release checkout')
      }
      const script = step.run.command.replace(publicRepo, JSON.stringify(upstream))
      const run = (slot: string, sha: string, branch = 'main', tag = '') => {
        const cwd = join(dir, slot)
        mkdirSync(cwd)
        const result = spawnSync('bash', ['-c', script], {
          cwd,
          env: { ...process.env, CIRCLE_SHA1: sha, CIRCLE_BRANCH: branch, CIRCLE_TAG: tag },
        })
        return { cwd, status: result.status }
      }
      const exact = run('protected', protectedSha)
      expect(exact.status).toBe(0)
      expect(fixtureGit(exact.cwd, 'rev-parse', 'HEAD')).toBe(protectedSha)
      expect(fixtureGit(exact.cwd, 'rev-parse', 'v1.0.0')).toBe(protectedSha)
      expect(run('untrusted', untrustedSha).status).not.toBe(0)
      expect(run('wrong-branch', protectedSha, 'other').status).not.toBe(0)
      expect(run('tag-event', protectedSha, 'main', 'v1.0.0').status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the ARM64 rehearsal runs alone on protected main, without release contexts', () => {
    const flag = '<< pipeline.parameters.linux_arm64_candidate >>'
    const first = {
      equal: [
        "Merge branch 'test/native-arm64-package-smoke' into 'main'",
        '<< pipeline.git.commit.subject >>',
      ],
    }
    expect(config.parameters.linux_arm64_candidate?.default).toBe(false)
    expect(config.workflows['linux-arm64-candidate']).toEqual({
      when: {
        and: [
          { equal: ['main', '<< pipeline.git.branch >>'] },
          { equal: ['', '<< pipeline.git.tag >>'] },
          '<< pipeline.git.branch.is_default >>',
          { or: [flag, first] },
        ],
      },
      jobs: [
        'desktop-linux-arm64-candidate',
        ...['deb', 'appimage'].map((format) => ({
          'desktop-linux-arm64-install-smoke': {
            name: `desktop-linux-arm64-smoke-${format}`,
            format,
            requires: ['desktop-linux-arm64-candidate'],
          },
        })),
      ],
    })
    expect(config.workflows.release!.when).toEqual({
      and: [
        { not: flag },
        { not: '<< pipeline.parameters.windows_exe_candidate >>' },
        { not: first },
        { not: windowsCandidateTrigger },
        { equal: ['main', '<< pipeline.git.branch >>'] },
      ],
    })
    const candidate = config.jobs['desktop-linux-arm64-candidate']!
    expect(candidate.machine).toEqual({ image: 'ubuntu-2404:current' })
    expect(candidate.resource_class).toBe('arm.large')
    expect(candidate.steps[0]).toBe('checkout-release-main')
    expect(commands(candidate)).toEqual(['bash scripts/desktop-linux-arm64-candidate.sh'])
    expect(JSON.stringify(candidate.steps)).not.toMatch(/publish|release-tools|attach_workspace/)
    const script = resolve(root, 'scripts/desktop-linux-arm64-candidate.sh')
    expect(spawnSync('bash', ['-n', script]).status).toBe(0)
    const refused = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    })
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('requires native CircleCI on protected main')
    expect(read('scripts/desktop-linux-arm64-candidate.sh')).toContain('Linux/aarch64')
    expect(read('scripts/desktop-linux-arm64-candidate.sh')).toContain(
      'private-linux-format-producer.js'
    )
    const scriptText = read('scripts/desktop-linux-arm64-candidate.sh')
    expect(scriptText).toContain('dpkg-deb -f "$deb" Architecture')
    expect(scriptText).toContain('readelf -h "$image"')
    expect(scriptText).toContain('sha256sum "$f"')
    expect(scriptText).toContain('.releaseAuthorized == false')
  })

  test('ARM64 package observations are independent, inert and renderer-backed', () => {
    const smoke = config.jobs['desktop-linux-arm64-install-smoke']!
    expect(smoke.resource_class).toBe('arm.medium')
    expect(smoke.steps[0]).toBe('checkout-release-main')
    expect(JSON.stringify(smoke.steps)).not.toMatch(/publish|release-tools/)
    for (const format of ['deb', 'appimage']) {
      const script = resolve(root, 'scripts/desktop-linux-arm64-install-smoke.sh')
      const refused = spawnSync('bash', [script, format], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('requires untagged protected native ARM64 CircleCI')
    }
    const script = read('scripts/desktop-linux-arm64-install-smoke.sh')
    expect(script).toContain('sudo apt-get satisfy -y --no-install-recommends "$depends"')
    expect(script).toContain('releaseAuthorized:false')
    expect(script).toContain('workflowId:$workflow')
    expect(script).toContain('appImageFuseVerified:false, upgradeVerified:false')
    const launcher = read('scripts/desktop-linux-arm64-smoke-launch.sh')
    expect(launcher).toContain('xdotool search --onlyvisible')
    expect(launcher).toContain('renderer-bridge-ready')
  })

  test('without passwordless sudo the desktop packages come from a hash-checked user cache', () => {
    const packages = (
      config as unknown as {
        commands: Record<string, { steps: Record<string, { command: string }>[] }>
      }
    ).commands['linux-desktop-packages']!.steps[0]!.run!.command
    expect(packages).toContain('elif sudo -n true 2>/dev/null; then')
    expect(packages).toContain('bash scripts/linux-user-packages.sh $missing')
    const script = read('scripts/linux-user-packages.sh')
    expect(spawnSync('bash', ['-n', resolve(root, 'scripts/linux-user-packages.sh')]).status).toBe(
      0
    )
    expect(script).toMatch(/^JQ_SHA256=[0-9a-f]{64}$/m)
    expect(script).toContain('sha256sum -c --quiet -')
    expect(script).toContain('apt-get "${apt_opts[@]}" download')
    expect(script).toContain('mv -T "$tmp" "$prefix"')
    expect(script).not.toMatch(/^[^#]*\bsudo\b/m)
    for (const name of ['PKG_CONFIG_PATH', 'CPATH', 'LIBRARY_PATH', 'LD_LIBRARY_PATH'])
      expect(script).toContain(`echo "export ${name}=`)
  })

  test('the dailies get the key and feed contexts, and stable waits for Linux without needing it', () => {
    for (const name of [
      'desktop-daily-macos',
      'desktop-daily-windows',
      'desktop-daily-linux',
      'desktop-daily-linux-catch-up',
      'desktop-daily-advance',
    ])
      expect(entry(name).context).toEqual([
        'release-feed',
        'adea-desktop-release',
        'release-please',
      ])
    expect(entry('desktop-stable').context).toEqual(['release-feed', 'release-please'])
    expect(entry('desktop-stable').requires).toEqual([
      'desktop-daily-macos',
      { 'desktop-daily-linux': ['success', 'failed', 'canceled'] },
      { 'desktop-daily-linux-catch-up': ['success', 'failed', 'canceled'] },
      { 'desktop-daily-advance': ['success', 'failed', 'canceled', 'not_run'] },
    ])
    expect(entry('desktop-qualify-linux').requires).toEqual(['desktop-daily-linux'])
    expect(entry('desktop-qualify-linux').context).toBeUndefined()
  })

  test('only the Daily advance moves the pointers, after every daily and check (adea#290)', () => {
    expect(entry('desktop-daily-advance').requires).toEqual([
      'desktop-daily-macos',
      'desktop-daily-linux',
      'desktop-qualify-linux',
      { 'desktop-daily-windows': ['success', 'failed', 'canceled'] },
      { 'desktop-daily-linux-formats': ['success', 'failed', 'canceled'] },
      { 'desktop-daily-linux-catch-up': ['success', 'failed', 'canceled'] },
    ])
    expect(commands(config.jobs['desktop-daily-advance']!).join('\n')).toContain(
      'bash scripts/desktop-release.sh advance'
    )
    // Every daily holds its pointers; the advance reads them from the same pipeline's workspace.
    const text = read('.circleci/config.yml')
    expect(text).toContain(
      'DESKTOP_RELEASE_HOLD_LIVE: /tmp/adea-desktop-daily/<< pipeline.id >>/held'
    )
    for (const name of ['desktop-daily-macos', 'desktop-daily-linux']) {
      const job = config.jobs[name]!
      const steps = job.steps.map((step) =>
        typeof step === 'string' ? step : Object.keys(step)[0]
      )
      expect(steps).toContain('daily-hold-dirs')
      expect(steps).toContain('persist_to_workspace')
    }
    // The Windows daily is armed on every tag: no context switch and no early halt. It stays on
    // the cloud Windows VM for its first builds, and nothing waits on its success.
    const windows = config.jobs['desktop-daily-windows']!
    expect(windows.steps[0]).toBe('checkout-release-tag')
    expect(commands(windows).join('\n')).not.toContain('DESKTOP_WINDOWS_DAILY')
    expect(commands(windows).join('\n')).not.toContain('step halt')
    expect(windows.resource_class).toBe('windows.medium')
    // The installer build's disposable-host guard reads the job's cloud class from this.
    expect(windows.environment?.ADEA_CI_RESOURCE_CLASS).toBe(windows.resource_class)
    expect(entry('desktop-daily-advance').requires).toContainEqual({
      'desktop-daily-windows': ['success', 'failed', 'canceled'],
    })
    expect(entry('desktop-stable').requires).not.toContain('desktop-daily-windows')
    // The packages publish to the feed with the R2 token only, after every other writer of this
    // tag's ledger, and hold their pointers for the advance, which merges them last.
    expect(entry('desktop-daily-linux-formats').context).toEqual(['release-feed'])
    expect(entry('desktop-daily-linux-formats').requires).toEqual([
      'desktop-daily-linux',
      { 'desktop-daily-linux-catch-up': ['success', 'failed', 'canceled'] },
    ])
    const formats = config.jobs['desktop-daily-linux-formats']!
    expect(commands(formats).join('\n')).toContain(
      'DESKTOP_RELEASE_PACKAGES=/tmp/linux-formats-packages bash scripts/desktop-release.sh formats'
    )
    const formatSteps = formats.steps.map((step) =>
      typeof step === 'string' ? step : Object.keys(step)[0]
    )
    expect(formatSteps.indexOf('daily-hold-dirs')).toBeGreaterThan(
      formatSteps.indexOf('store_artifacts')
    )
    expect(JSON.stringify(formats.steps)).toContain('"paths":["held/linux-formats"]')
    const script = readFileSync(resolve(root, 'scripts/desktop-release.sh'), 'utf8')
    expect(script).toContain('for p in macos-arm64 windows-x64 linux-x64 linux-formats; do')
    expect(script).toContain(
      'bun node_modules/@adea-ai/app-framework-release-tools/dist/cli.js publish-packages --local "$packages" release-config.json "$out"'
    )
    expect(script).toContain('hold_live "$held/linux-formats"')
    expect(
      spawnSync('bash', ['-n', resolve(root, 'scripts/desktop-linux-formats.sh')]).status
    ).toBe(0)
  })

  test('a cancelled Linux daily is published by the next tag on the native x86-64 runner (adea#17)', () => {
    const job = config.jobs['desktop-daily-linux-catch-up']!
    expect(commands(job).join('\n')).toContain('bash scripts/desktop-release-catch-up.sh')
    const script = read('scripts/desktop-release-catch-up.sh')
    expect(
      spawnSync('bash', ['-n', resolve(root, 'scripts/desktop-release-catch-up.sh')]).status
    ).toBe(0)
    expect(script).not.toMatch(/set -[a-z]*x|set -o xtrace/)
    // The previous release is built from its own commit, with its own release script and tag.
    expect(script).toContain('git worktree add --quiet --detach "$tree" "$prev_sha"')
    expect(script).toContain(
      'CI_COMMIT_TAG="$prev_tag" CI_COMMIT_SHA="$prev_sha" bash scripts/desktop-release.sh daily'
    )
    expect(script).toContain('git merge-base --is-ancestor "$prev_sha" refs/remotes/origin/main')
  })

  test('installer qualification runs on CircleCI under the names the framework accepts (adea#36)', () => {
    const job = config.jobs['desktop-qualify-linux']!
    const qualify = commands(job).join('\n')
    const packages = job.steps.flatMap((step) =>
      typeof step === 'string' ? [] : (step['linux-desktop-packages']?.extra ?? '').split(/\s+/)
    )
    expect(packages).toContain('libwebkit2gtk-4.1-0')
    expect(packages).toContain('libayatana-appindicator3-1')
    // A disposable cloud VM, never the persistent self-hosted host: qualify runs the real installer.
    const qualifyMachine = job.machine
    expect(qualifyMachine !== true && qualifyMachine?.image).toStartWith('ubuntu-')
    expect(qualify).toContain(
      'export GITLAB_CI=true CI_COMMIT_TAG="$CIRCLE_TAG" CI_COMMIT_SHA="$CIRCLE_SHA1"'
    )
    expect(qualify).toContain('CI_PIPELINE_ID="$CIRCLE_BUILD_NUM" CI_JOB_ID="$CIRCLE_BUILD_NUM"')
    expect(qualify).toContain('TMPDIR="$(mktemp -d)"')
  })

  test('the script takes the tag, commit and run id from CircleCI or GitHub Actions too', () => {
    const script = read('scripts/desktop-release.sh')
    expect(script).toContain('CI_COMMIT_TAG=${CIRCLE_TAG:-}')
    expect(script).toContain('CI_COMMIT_SHA=${CI_COMMIT_SHA:-${CIRCLE_SHA1:-${GITHUB_SHA:-}}}')
    // Descriptor signing takes only a positive integer run id: CircleCI's build number, never its
    // workflow id (a UUID).
    expect(script).toContain(
      'CI_PIPELINE_ID=${CI_PIPELINE_ID:-${CIRCLE_BUILD_NUM:-${GITHUB_RUN_ID:-}}}'
    )
    expect(script).not.toContain('CIRCLE_WORKFLOW_ID')
    // The GitLab release token reaches bun through its environment, never its arguments.
    const link = script.slice(
      script.indexOf('link_release() {'),
      script.indexOf('\n}\n', script.indexOf('link_release() {'))
    )
    expect(link).toContain('LINK_TOKEN="$token"')
    expect(link).not.toMatch(/"\$(token|CI_JOB_TOKEN|GITLAB_RELEASE_TOKEN)" "\$1"/)
  })

  test('local release preflight requires the installed split tools and Framework launchers', () => {
    const script = read('scripts/desktop-release.sh')
    const start = script.indexOf('cli=node_modules/@adea-ai/app-framework/dist/cli')
    const end = script.indexOf('feed_app=', start)
    const preflight = script.slice(start, end)
    const temp = mkdtempSync(join(tmpdir(), 'adea-local-release-tools-'))
    const cli = join(temp, 'node_modules/@adea-ai/app-framework/dist/cli')
    const tools = join(temp, 'node_modules/@adea-ai/app-framework-release-tools/dist/cli.js')
    const run = () =>
      spawnSync('bash', ['-c', 'say() { echo "$*"; }\n' + preflight], {
        cwd: temp,
        encoding: 'utf8',
      })
    try {
      mkdirSync(cli, { recursive: true })
      for (const command of ['cut', 'descriptor-staging', 'finalize', 'promote', 'publish'])
        writeFileSync(join(cli, `release-${command}-cli.js`), '// framework launcher')
      expect(run()).toMatchObject({
        status: 1,
        stdout: expect.stringContaining('app-framework-release-tools CLI is missing'),
      })
      mkdirSync(dirname(tools), { recursive: true })
      writeFileSync(tools, '// pinned release tools CLI')
      expect(run()).toMatchObject({ status: 0, stdout: '' })
      writeFileSync(join(cli, 'release-cut-cli.js'), '')
      expect(run()).toMatchObject({
        status: 1,
        stdout: expect.stringContaining('app-framework release-cut launcher is missing'),
      })
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test('the release script parses and never traces its secrets', () => {
    expect(spawnSync('bash', ['-n', resolve(root, 'scripts/desktop-release.sh')]).status).toBe(0)
    const script = read('scripts/desktop-release.sh')
    expect(script).not.toMatch(/set -[a-z]*x|set -o xtrace/)
    // Each key is decoded only into the environment of the process that signs with it.
    const uses = script.split('\n').filter((line) => /\$[A-Z_]+_KEY_B64"/.test(line))
    expect(uses.length).toBeGreaterThan(0)
    for (const line of uses) expect(line).toMatch(/^\s*[A-Z_]+="\$\(b64d "\$[A-Z_]+_KEY_B64"\)" /)
  })
})

// The feed steps run against a fake `aws` over a folder standing in for the R2 bucket.
const FAKE_AWS = `#!/usr/bin/env bash
set -euo pipefail
op=$2; shift 2
key=; body=; target=; query=; meta=; absent_only=
while [ $# -gt 0 ]; do
  case "$1" in
    --key) key=$2; shift 2 ;;
    --body) body=$2; shift 2 ;;
    --query) query=$2; shift 2 ;;
    --metadata) meta=\${2#sha256=}; shift 2 ;;
    --if-none-match) absent_only=1; shift 2 ;;
    --bucket|--endpoint-url|--output|--content-type|--cache-control) shift 2 ;;
    *) target=$1; shift ;;
  esac
done
object="$FAKE_BUCKET/$key"
if [ -n "\${FAKE_HEAD_ERROR:-}" ] && [ "$op" = head-object ]; then
  echo "An error occurred ($FAKE_HEAD_ERROR) when calling the HeadObject operation: Forbidden" >&2; exit 254
fi
case "$op" in
  head-object)
    [ -f "$object" ] || { echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254; }
    size=$(wc -c < "$object" | tr -d ' ')
    case "$query" in
      *Metadata*) printf '%s\\t%s\\n' "$size" "$(cat "$object.meta" 2>/dev/null || echo None)" ;;
      *) echo "$size" ;;
    esac ;;
  get-object)
    [ -f "$object" ] || { echo "An error occurred (NoSuchKey) when calling the GetObject operation" >&2; exit 254; }
    cp "$object" "$target" ;;
  put-object)
    if [ -n "$absent_only" ] && [ -f "$object" ]; then
      echo "An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold" >&2; exit 254
    fi
    mkdir -p "$(dirname "$object")"; cp "$body" "$object"; rm -f "$object.meta"
    [ -z "$meta" ] || printf '%s' "$meta" > "$object.meta" ;;
esac
`

function feedFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-release-feed-'))
  const bin = join(dir, 'bin')
  const bucket = join(dir, 'bucket')
  const out = join(dir, 'out')
  const work = join(dir, 'work')
  for (const path of [bin, bucket, out, work]) mkdirSync(path, { recursive: true })
  writeFileSync(join(bin, 'aws'), FAKE_AWS)
  chmodSync(join(bin, 'aws'), 0o755)
  const stage = (
    key: string,
    bytes: string,
    cacheControl = 'public, max-age=31536000, immutable'
  ) => {
    const file = join(out, key)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
    return {
      key,
      size: Buffer.byteLength(bytes),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentType: 'application/octet-stream',
      cacheControl,
    }
  }
  const publish = (key: string, bytes: string) => {
    mkdirSync(dirname(join(bucket, key)), { recursive: true })
    writeFileSync(join(bucket, key), bytes)
  }
  const run = (step: string, env: Record<string, string> = {}) => {
    const script = [
      'set -euo pipefail',
      'say() { printf \'%s\\n\' "$*"; }',
      'sha256() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d\' \' -f1; }',
      `source ${JSON.stringify(resolve(root, 'scripts/desktop-release-feed.sh'))}`,
      step,
    ].join('\n')
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_BUCKET: bucket,
        bucket: 'adea-releases',
        work,
        out,
        dry: '',
        CLOUDFLARE_ACCOUNT_ID: 'account',
        R2_ACCESS_KEY_ID: 'id',
        R2_SECRET_ACCESS_KEY: 'secret',
        ...env,
      },
    })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }
  const plan = (objects: unknown[]) =>
    writeFileSync(join(out, 'upload-plan.json'), JSON.stringify({ objects }))
  return { bucket, out, stage, publish, run, plan }
}

describe('stable promotion installers', () => {
  // A temporary repository standing in for this one: one commit from before the installers,
  // and one that carries them.
  const repo = mkdtempSync(join(tmpdir(), 'desktop-release-installers-'))
  const git = (...args: string[]) =>
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
    }).stdout.trim()
  git('init', '-q')
  writeFileSync(join(repo, 'README'), 'before\n')
  git('add', '.')
  git('commit', '-qm', 'before the installers')
  const before = git('rev-parse', 'HEAD')
  mkdirSync(join(repo, 'scripts'))
  for (const name of ['install.sh', 'install.ps1']) writeFileSync(join(repo, 'scripts', name), name)
  git('add', '.')
  git('commit', '-qm', 'installers')
  const after = git('rev-parse', 'HEAD')
  const has = (sha: string) =>
    spawnSync(
      'bash',
      [
        '-c',
        `source ${JSON.stringify(resolve(root, 'scripts/desktop-release-feed.sh'))}; release_has_installers "$1"`,
        'has',
        sha,
      ],
      { cwd: repo }
    ).status

  test('a commit that carries both installers ships them', () => {
    expect(has(after)).toBe(0)
  })

  test("a commit from before the installers keeps the feed's current ones", () => {
    expect(has(before)).not.toBe(0)
  })

  test("a commit missing from this history keeps the feed's current ones", () => {
    expect(has('5706cc8d77d94f4b5f16c9a5770dc34a6b84e5fd')).not.toBe(0)
  })
})

describe('desktop release feed upload', () => {
  test('an existing immutable object of the same size but other bytes is refused', () => {
    const feed = feedFixture()
    const staged = feed.stage('adea/v1.0.0/app.zip', 'new-bytes')
    feed.publish('adea/v1.0.0/app.zip', 'old-bytes')
    const pointer = feed.stage('adea/channels/daily.json', '{}', 'no-cache')
    feed.plan([staged, pointer])
    const result = feed.run('upload content && upload live')
    expect(result.status).toBe(1)
    expect(result.output).toContain(
      'refusing: immutable adea/v1.0.0/app.zip exists with other bytes'
    )
    // Nothing after it, the channel pointer included, was written.
    expect(readFileSync(join(feed.bucket, 'adea/v1.0.0/app.zip'), 'utf8')).toBe('old-bytes')
    expect(existsSync(join(feed.bucket, 'adea/channels/daily.json'))).toBe(false)
  })

  test('an existing object with the staged bytes is kept, and absent ones are uploaded', () => {
    const feed = feedFixture()
    const kept = feed.stage('adea/v1.0.0/app.zip', 'same-bytes')
    feed.publish('adea/v1.0.0/app.zip', 'same-bytes')
    const fresh = feed.stage('adea/v1.0.0/release.json', '{"tag":"v1.0.0"}')
    const pointer = feed.stage('adea/channels/daily.json', '{}', 'no-cache')
    feed.plan([kept, fresh, pointer])
    const result = feed.run('upload content && upload live')
    expect(result.status).toBe(0)
    expect(result.output).toContain('  exists adea/v1.0.0/app.zip')
    expect(result.output).toContain('  uploaded adea/v1.0.0/release.json')
    expect(result.output).toContain('  uploaded adea/channels/daily.json')
  })

  test('a HEAD failure other than not-found fails instead of counting as absent', () => {
    const feed = feedFixture()
    const staged = feed.stage('adea/v1.0.0/app.zip', 'bytes')
    feed.publish('adea/v1.0.0/app.zip', 'other')
    feed.plan([staged])
    const result = feed.run('upload content', { FAKE_HEAD_ERROR: '403' })
    expect(result.status).toBe(1)
    expect(result.output).toContain('refusing: could not tell whether adea/v1.0.0/app.zip exists')
    expect(readFileSync(join(feed.bucket, 'adea/v1.0.0/app.zip'), 'utf8')).toBe('other')
  })

  test('the content goes up first, and the pointers and installers only in the live phase', () => {
    const feed = feedFixture()
    const asset = feed.stage('adea/v1.0.0/app.zip', 'bytes')
    const release = feed.stage('adea/v1.0.0/release.json', '{"tag":"v1.0.0"}', 'no-cache')
    const ledger = feed.stage('adea/index.json', '{}', 'no-cache')
    const installer = feed.stage('adea/install/install.sh', 'echo', 'no-cache')
    const pointer = feed.stage('adea/channels/daily.json', '{}', 'no-cache')
    feed.plan([asset, release, ledger, installer, pointer])
    expect(feed.run('upload content').status).toBe(0)
    for (const key of ['adea/v1.0.0/app.zip', 'adea/v1.0.0/release.json', 'adea/index.json'])
      expect(existsSync(join(feed.bucket, key))).toBe(true)
    for (const key of ['adea/install/install.sh', 'adea/channels/daily.json'])
      expect(existsSync(join(feed.bucket, key))).toBe(false)
    const live = feed.run('upload live')
    expect(live.status).toBe(0)
    expect(live.output).not.toContain('adea/v1.0.0/app.zip')
    expect(existsSync(join(feed.bucket, 'adea/channels/daily.json'))).toBe(true)
    // Each write carries its digest, so later checks compare bytes without downloading them.
    expect(readFileSync(join(feed.bucket, 'adea/v1.0.0/app.zip.meta'), 'utf8')).toBe(asset.sha256)
  })

  test('an immutable file that appears during the upload is compared, never overwritten', () => {
    const feed = feedFixture()
    const staged = feed.stage('adea/v1.0.0/app.zip', 'new-bytes')
    feed.plan([staged])
    // Another runner wrote it first: the If-None-Match put is refused, and the bytes compared.
    feed.publish('adea/v1.0.0/app.zip', 'racer-bytes')
    const result = feed.run('upload content')
    expect(result.status).toBe(1)
    expect(result.output).toContain(
      'refusing: immutable adea/v1.0.0/app.zip exists with other bytes'
    )
    expect(readFileSync(join(feed.bucket, 'adea/v1.0.0/app.zip'), 'utf8')).toBe('racer-bytes')
  })

  test('the daily and the promotion verify the feed before the live phase', () => {
    const script = read('scripts/desktop-release.sh')
    for (const end of [script.indexOf('\n  exit 0\nfi'), script.length]) {
      const part = script.slice(0, end)
      const content = part.lastIndexOf('upload content')
      const verify = part.lastIndexOf('release-finalize-cli.js')
      const live = part.lastIndexOf('upload live')
      expect(content).toBeGreaterThan(-1)
      expect(content).toBeLessThan(verify)
      expect(verify).toBeLessThan(live)
    }
    expect(script).not.toMatch(/^\s*upload\s*$/m)
  })

  test('a retry of an already-published daily reads the published manifest for the release links', () => {
    const feed = feedFixture()
    feed.publish('adea/v1.0.0/release.json', '{"tag":"v1.0.0","assets":[]}')
    expect(feed.run('feed_fetch_manifest adea v1.0.0').status).toBe(0)
    expect(readFileSync(join(feed.out, 'adea/v1.0.0/release.json'), 'utf8')).toBe(
      '{"tag":"v1.0.0","assets":[]}'
    )
    const missing = feed.run('feed_fetch_manifest adea v9.9.9')
    expect(missing.status).toBe(1)
    expect(missing.output).toContain('could not read the published adea/v9.9.9/release.json')
    // link_release loads it when this process staged nothing, before reading it.
    const script = read('scripts/desktop-release.sh')
    const link = script.slice(script.indexOf('link_release() {'))
    expect(link.indexOf('feed_fetch_manifest "$repo" "$1"')).toBeGreaterThan(-1)
    expect(link.indexOf('feed_fetch_manifest')).toBeLessThan(link.indexOf('release.json`, "utf8")'))
  })
})

describe('staged Daily: held live objects (adea#290)', () => {
  test('a held daily keeps its pointers and installers out of the bucket', () => {
    const feed = feedFixture()
    const asset = feed.stage('adea/v1.0.0/app.zip', 'bytes')
    const installer = feed.stage('adea/install/install.sh', 'echo', 'no-cache')
    const pointer = feed.stage('adea/channels/daily.json', '{"tag":"v1.0.0"}', 'no-cache')
    feed.plan([asset, installer, pointer])
    const held = join(feed.out, '..', 'held', 'macos-arm64')
    const result = feed.run(`upload content && hold_live ${JSON.stringify(held)}`)
    expect(result.status).toBe(0)
    expect(result.output).toContain('held 2 live objects')
    expect(existsSync(join(feed.bucket, 'adea/v1.0.0/app.zip'))).toBe(true)
    expect(existsSync(join(feed.bucket, 'adea/channels/daily.json'))).toBe(false)
    expect(existsSync(join(feed.bucket, 'adea/install/install.sh'))).toBe(false)
    const plan = JSON.parse(readFileSync(join(held, 'upload-plan.json'), 'utf8'))
    expect(plan.objects.map((o: { key: string }) => o.key)).toEqual([
      'adea/install/install.sh',
      'adea/channels/daily.json',
    ])
  })

  test('advance uploads the last platform pointer, after the installers', () => {
    const mac = feedFixture()
    mac.plan([
      mac.stage('adea/install/install.sh', 'old-echo', 'no-cache'),
      mac.stage('adea/channels/daily.json', '{"platforms":["macos"]}', 'no-cache'),
      mac.stage('adea/channels/mac-only.json', '{}', 'no-cache'),
    ])
    const macHeld = join(mac.out, '..', 'held', 'macos-arm64')
    expect(mac.run(`hold_live ${JSON.stringify(macHeld)}`).status).toBe(0)
    const linux = feedFixture()
    linux.plan([
      linux.stage('adea/install/install.sh', 'echo', 'no-cache'),
      linux.stage('adea/channels/daily.json', '{"platforms":["macos","linux"]}', 'no-cache'),
    ])
    const linuxHeld = join(linux.out, '..', 'held', 'linux-x64')
    expect(linux.run(`hold_live ${JSON.stringify(linuxHeld)}`).status).toBe(0)
    const advance = feedFixture()
    const result = advance.run(
      `merge_held_live ${JSON.stringify(macHeld)} ${JSON.stringify(linuxHeld)} && upload live`
    )
    expect(result.status).toBe(0)
    expect(readFileSync(join(advance.bucket, 'adea/channels/daily.json'), 'utf8')).toBe(
      '{"platforms":["macos","linux"]}'
    )
    expect(readFileSync(join(advance.bucket, 'adea/install/install.sh'), 'utf8')).toBe('echo')
    const order = result.output.split('\n').filter((line) => line.startsWith('  uploaded '))
    expect(order).toEqual([
      '  uploaded adea/channels/mac-only.json',
      '  uploaded adea/install/install.sh',
      '  uploaded adea/channels/daily.json',
    ])
  })

  test('a held file that changed, or no held platform at all, advances nothing', () => {
    const feed = feedFixture()
    feed.plan([feed.stage('adea/channels/daily.json', '{"tag":"v1.0.0"}', 'no-cache')])
    const held = join(feed.out, '..', 'held', 'linux-x64')
    expect(feed.run(`hold_live ${JSON.stringify(held)}`).status).toBe(0)
    writeFileSync(join(held, 'adea/channels/daily.json'), '{"tag":"v6.6.6"}')
    const advance = feedFixture()
    const changed = advance.run(`merge_held_live ${JSON.stringify(held)} && upload live`)
    expect(changed.status).not.toBe(0)
    expect(existsSync(join(advance.bucket, 'adea/channels/daily.json'))).toBe(false)
    const none = advance.run('merge_held_live && upload live')
    expect(none.status).toBe(1)
    expect(none.output).toContain('refusing: no held live objects to advance')
  })

  test('the daily holds its pointers before the live phase, and advance runs the gate first', () => {
    const script = read('scripts/desktop-release.sh')
    const daily = script.slice(
      script.indexOf('[ -n "${CI_COMMIT_TAG:-}" ] || { say "refusing: a daily')
    )
    expect(daily.indexOf('hold_live "$DESKTOP_RELEASE_HOLD_LIVE/$platform"')).toBeGreaterThan(
      daily.indexOf('release-finalize-cli.js')
    )
    expect(daily.indexOf('hold_live')).toBeLessThan(daily.indexOf('upload live'))
    const advance = script.slice(
      script.indexOf('if [ "$channel" = advance ]; then'),
      script.indexOf('if [ "$channel" = formats ]; then')
    )
    expect(advance.indexOf('scripts/daily-gate.mjs')).toBeGreaterThan(-1)
    expect(advance.indexOf('scripts/daily-gate.mjs')).toBeLessThan(advance.indexOf('upload live'))
    expect(advance).not.toContain('upload content')
    // formats publishes its packages first, then holds its pointers like a daily.
    const formats = script.slice(
      script.indexOf('if [ "$channel" = formats ]; then'),
      script.indexOf('[ -n "${CI_COMMIT_TAG:-}" ] || { say "refusing: a daily')
    )
    expect(formats.indexOf('upload content')).toBeGreaterThan(formats.indexOf('publish-packages'))
    expect(formats.indexOf('hold_live')).toBeGreaterThan(formats.indexOf('upload content'))
    expect(formats.indexOf('DESKTOP_RELEASE_HOLD_LIVE:?')).toBeLessThan(
      formats.indexOf('publish-packages')
    )
    expect(formats).not.toContain('upload live')
  })

  test('formats never writes live state, including when the staging path is missing', () => {
    const script = read('scripts/desktop-release.sh')
    const formats = script.slice(
      script.indexOf('if [ "$channel" = formats ]; then'),
      script.indexOf('[ -n "${CI_COMMIT_TAG:-}" ] || { say "refusing: a daily')
    )
    const run = (held?: string) =>
      spawnSync(
        'bash',
        [
          '-c',
          `set -eu
          say() { :; }
          bun() { printf 'cli %s %s %s\n' "$RELEASE_TAG" "$SOURCE_SHA" "$2"; }
          upload() { printf 'upload %s\n' "$1"; }
          hold_live() { printf 'hold %s\n' "$1"; }
          channel=formats platform=linux-x64 sha=verified-source out=unused
          ${formats}`,
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH!,
            CI_COMMIT_TAG: 'v1.0.0',
            DESKTOP_RELEASE_PACKAGES: '/unused/package-fixture',
            ...(held ? { DESKTOP_RELEASE_HOLD_LIVE: held } : {}),
          },
        }
      )
    const missing = run()
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toContain('DESKTOP_RELEASE_HOLD_LIVE')
    expect(missing.stdout).toBe('')
    const staged = run('/unused/staging-fixture')
    expect(staged.status).toBe(0)
    expect(staged.stdout.trim().split('\n')).toEqual([
      'cli v1.0.0 verified-source publish-packages',
      'upload content',
      'hold /unused/staging-fixture/linux-formats',
    ])
  })

  test('macOS signing stays off without its context and refuses a half-configured one', () => {
    const helper = resolve(root, 'scripts/desktop-macos-signing.sh')
    expect(spawnSync('bash', ['-n', helper]).status).toBe(0)
    const run = (env: Record<string, string>) =>
      spawnSync(
        'bash',
        [
          '-c',
          `say() { printf '%s\\n' "$*"; }; source ${JSON.stringify(helper)}; macos_signing_configured && macos_signing_preflight`,
        ],
        { encoding: 'utf8', env: { PATH: process.env.PATH!, ...env } }
      )
    expect(run({}).status).toBe(1)
    const half = run({ MACOS_SIGNING_P12_B64: 'eA==' })
    expect(half.status).toBe(1)
    expect(half.stdout).toContain('MACOS_SIGNING_P12_PASSWORD is not')
    const text = read('scripts/desktop-macos-signing.sh')
    expect(text).not.toMatch(/set -[a-z]*x|set -o xtrace/)
    expect(text).toContain(
      'security list-keychains -d user -s $(tr -d \'"\' < "$work/keychains.before")'
    )
  })
})
