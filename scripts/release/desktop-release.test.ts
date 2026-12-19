import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

test('the hosted workflow hands protected intake exactly one encrypted artifact per target', () => {
  type Job = {
    env?: { DESKTOP_PLATFORM?: string }
    strategy?: { matrix?: { include?: { platform: string }[] } }
    steps?: { uses?: string; with?: { name?: string; path?: string } }[]
  }
  const workflow = Bun.YAML.parse(read('.github/workflows/desktop-release.yml')) as {
    jobs: Record<string, Job>
  }
  const artifacts = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? [])
      .filter((step) => step.uses?.startsWith('actions/upload-artifact@'))
      .flatMap((step) => {
        const platforms = job.strategy?.matrix?.include?.map(({ platform }) => platform) ?? [
          job.env?.DESKTOP_PLATFORM,
        ]
        return platforms.map((platform) => ({
          name: step.with?.name?.replace('${{ env.DESKTOP_PLATFORM }}', platform ?? ''),
          path: step.with?.path,
        }))
      })
  )
  expect(artifacts.map(({ name }) => name).toSorted()).toEqual([
    'desktop-linux-arm64',
    'desktop-linux-x64',
    'desktop-macos-arm64',
    'desktop-macos-x64',
    'desktop-windows-x64',
  ])
  expect(new Set(artifacts.map(({ path }) => path))).toEqual(
    new Set(['desktop-hosted-ciphertext/*.age'])
  )
})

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
      `source ${JSON.stringify(resolve(root, 'scripts/release/desktop-release-feed.sh'))}`,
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

describe('GitLab desktop release', () => {
  test('GitLab runs the Linux desktop release from a release tag', () => {
    const gitlab = read('.gitlab-ci.yml')
    const block =
      gitlab.match(/(?:^|\n)desktop-daily-linux:\n([\s\S]*?)(?=\n[a-zA-Z0-9_-]+:\n|$)/)?.[1] ?? ''
    expect(block).toContain('bash scripts/release/desktop-release.sh daily')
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
      'desktop-qualify-linux-formats',
      'desktop-daily-advance',
      'desktop-stable',
    ]
    const needs = (name: string) =>
      (gitlab[name]!.needs ?? []).map((need) => (typeof need === 'string' ? need : need.job))
    const lanes = [...new Set(laneJobs.map((job) => gitlab[job]!.resource_group))]
    // One lane at a time across the whole project.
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
        'desktop-qualify-linux-formats',
      ])
    )
    expect(needs('desktop-qualify-linux-formats')).toContain('desktop-daily-linux-formats')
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
    expect(script).toContain('bash scripts/release/desktop-release.sh daily')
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
    expect(block).toContain('bash scripts/release/desktop-release.sh daily')
    expect(block).not.toContain('mise exec cmake@')
  })
})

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
        `source ${JSON.stringify(resolve(root, 'scripts/release/desktop-release-feed.sh'))}; release_has_installers "$1"`,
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
    const script = read('scripts/release/desktop-release.sh')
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
    const script = read('scripts/release/desktop-release.sh')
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
    const script = read('scripts/release/desktop-release.sh')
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
    expect(advance.indexOf('scripts/daily-gate.ts')).toBeGreaterThan(-1)
    expect(advance.indexOf('scripts/daily-gate.ts')).toBeLessThan(advance.indexOf('upload live'))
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
    const script = read('scripts/release/desktop-release.sh')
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
    const helper = resolve(root, 'scripts/desktop/desktop-macos-signing.sh')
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
    const text = read('scripts/desktop/desktop-macos-signing.sh')
    expect(text).not.toMatch(/set -[a-z]*x|set -o xtrace/)
    expect(text).toContain(
      'security list-keychains -d user -s $(tr -d \'"\' < "$work/keychains.before")'
    )
  })
})
