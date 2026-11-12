import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

type Job = {
  extends?: string | string[]
  tags?: string[]
  variables?: Record<string, string>
  image?: { name: string; docker?: { platform?: string; user?: string } }
  before_script?: string[]
  stage?: string
  needs?: (string | { job: string; optional?: boolean })[]
  rules?: { if?: string; when?: string }[]
  script?: string[]
  resource_group?: string
  interruptible?: boolean
}

describe('GitLab desktop release', () => {
  const ci = Bun.YAML.parse(read('.gitlab-ci.yml')) as { include: ({ local?: string } | object)[] }
  const jobs = Bun.YAML.parse(read('.gitlab/desktop-release.yml')) as Record<string, Job>
  const base = jobs['.desktop-release-job']!
  const mac = jobs['.desktop-release']!
  const daily = jobs['desktop-daily:macos-arm64']!
  const linux = jobs['desktop-daily:linux-x64']!
  const stable = jobs['desktop-stable']!

  test('is included from the pipeline', () => {
    expect(ci.include).toContainEqual({ local: '.gitlab/desktop-release.yml' })
  })

  test('runs only in an enabled release tag pipeline, one at a time', () => {
    expect(mac.extends).toEqual(['.adea-macos', '.desktop-release-job'])
    expect(linux.extends).toEqual(['.adea-linux', '.desktop-release-job'])
    expect(base.interruptible).toBe(false)
    expect(base.resource_group).toBe('desktop-release')
    for (const job of [base, stable]) {
      expect(job.rules).toHaveLength(1)
      const rule = job.rules![0]!.if!
      expect(rule).toStartWith('$CI_COMMIT_TAG =~ /^v[0-9]+\\.[0-9]+\\.[0-9]+$/')
      expect(rule).toContain('$DESKTOP_RELEASE_ENABLED == "true"')
      expect(rule).not.toContain('||')
    }
    expect(daily.extends).toBe('.desktop-release')
    expect(daily.rules).toBeUndefined()
    expect(linux.rules).toBeUndefined()
  })

  test('builds linux-x64 in an x86-64 container, releasing as the unprivileged user', () => {
    expect(linux.tags).toEqual(['linux-x64', 'tests'])
    expect(linux.image?.docker).toEqual({ platform: '$ADEA_RUNNER_PLATFORM', user: 'root' })
    expect(linux.variables?.ADEA_RUNNER_PLATFORM).toBe('linux/amd64')
    // vp's file-access tracker breaks exec of the native tsc under emulation, so tasks run untracked.
    expect(linux.variables?.ADEA_TASK_CACHE).toBe('off')
    expect(linux.variables?.NODE_OPTIONS).toBeUndefined()
    expect(linux.before_script!.join('\n')).not.toContain('desktop-release.sh')
    expect(linux.script).toHaveLength(1)
    expect(linux.script![0]).toStartWith('setpriv --reuid=ci --regid=ci --init-groups ')
    expect(linux.script![0]).toEndWith("bash scripts/desktop-release.sh daily'")
  })

  test('publishes the daily before promoting, and promotion can be held', () => {
    expect(daily.script).toEqual(['bash scripts/desktop-release.sh daily'])
    expect(stable.script).toEqual(['bash scripts/desktop-release.sh stable'])
    // Stable waits for the Linux daily without depending on its success.
    expect(stable.needs).toEqual([
      'desktop-daily:macos-arm64',
      { job: 'desktop-daily:linux-x64', optional: true },
    ])
    expect(stable.rules![0]!.when).toBe('always')
    expect(stable.rules![0]!.if).toContain('$STABLE_PROMOTION_HELD != "true"')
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
key=; body=; target=
while [ $# -gt 0 ]; do
  case "$1" in
    --key) key=$2; shift 2 ;;
    --body) body=$2; shift 2 ;;
    --query|--bucket|--endpoint-url|--output|--content-type|--cache-control) shift 2 ;;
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
    wc -c < "$object" | tr -d ' ' ;;
  get-object)
    [ -f "$object" ] || { echo "An error occurred (NoSuchKey) when calling the GetObject operation" >&2; exit 254; }
    cp "$object" "$target" ;;
  put-object) mkdir -p "$(dirname "$object")"; cp "$body" "$object" ;;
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
    const result = feed.run('upload')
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
    const result = feed.run('upload')
    expect(result.status).toBe(0)
    expect(result.output).toContain('  exists adea/v1.0.0/app.zip')
    expect(result.output).toContain('  uploaded adea/v1.0.0/release.json')
    expect(result.output).toContain('  uploaded adea/channels/daily.json')
  })

  test('a HEAD failure other than not-found fails instead of counting as absent', () => {
    const feed = feedFixture()
    feed.plan([feed.stage('adea/v1.0.0/app.zip', 'bytes')])
    const result = feed.run('upload', { FAKE_HEAD_ERROR: '403' })
    expect(result.status).toBe(1)
    expect(result.output).toContain('refusing: could not tell whether adea/v1.0.0/app.zip exists')
    expect(existsSync(join(feed.bucket, 'adea/v1.0.0/app.zip'))).toBe(false)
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
