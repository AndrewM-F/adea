import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

type Job = {
  extends?: string | string[]
  tags?: string[]
  variables?: Record<string, string>
  image?: { name: string; docker?: { platform?: string; user?: string } }
  before_script?: string[]
  stage?: string
  needs?: string[]
  rules?: { if?: string }[]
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
    expect(linux.before_script!.join('\n')).not.toContain('desktop-release.sh')
    expect(linux.script).toHaveLength(1)
    expect(linux.script![0]).toStartWith('setpriv --reuid=ci --regid=ci --init-groups ')
    expect(linux.script![0]).toEndWith("bash scripts/desktop-release.sh daily'")
  })

  test('publishes the daily before promoting, and promotion can be held', () => {
    expect(daily.script).toEqual(['bash scripts/desktop-release.sh daily'])
    expect(stable.script).toEqual(['bash scripts/desktop-release.sh stable'])
    expect(stable.needs).toEqual(['desktop-daily:macos-arm64'])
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
