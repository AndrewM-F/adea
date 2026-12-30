import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PROOF_IMAGES } from './package-channel-proof.ts'

const root = resolve(import.meta.dir, '../..')
const script = join(root, 'scripts/release/linux-package-feeds.sh')
const rolloutPath = join(root, 'apps/desktop/release-policy/channel-rollout.json')

type Rollout = { channels: { id: string; keyFingerprint: string | null }[] }
const rollout = () => JSON.parse(readFileSync(rolloutPath, 'utf8')) as Rollout

const run = (env: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'linux-package-feeds-'))
  const out = join(dir, 'out')
  const result = spawnSync('bash', [script, out], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: dir, ...env },
  })
  return { ...result, wrote: existsSync(out) }
}

test('without the packaging key nothing is staged and the job succeeds', () => {
  const result = run({})
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('skipped: ADEA_PACKAGING_GPG_KEY_B64 is not set')
  expect(result.wrote).toBe(false)
})

test('every repository must pin one packaging key before anything is fetched or built', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linux-package-feeds-policy-'))
  for (const [name, id, pin] of [
    ['unpinned', 'rpm', null],
    ['different', 'rpm', 'A'.repeat(40)],
    ['pacman', 'pacman', 'A'.repeat(40)],
  ] as const) {
    const policy = rollout()
    policy.channels.find((row) => row.id === id)!.keyFingerprint = pin
    const path = join(dir, `${name}.json`)
    writeFileSync(path, JSON.stringify(policy))
    const result = run({ ADEA_PACKAGING_GPG_KEY_B64: 'bm90IGEga2V5', ADEA_FEEDS_ROLLOUT: path })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('refusing: the rollout policy does not pin the packaging key')
    expect(result.wrote).toBe(false)
  }
})

test('every signed Linux repository pins the same packaging key', () => {
  const pins = rollout()
    .channels.filter((row) => ['apt', 'rpm', 'pacman'].includes(row.id))
    .map((row) => row.keyFingerprint)
  expect(pins).toHaveLength(3)
  expect(new Set(pins).size).toBe(1)
  expect(pins[0]).toMatch(/^[A-F0-9]{40}$/)
})

test('the feeds job runs in the proved Fedora image, only on main, and cannot fail a release', () => {
  type Job = {
    image: { name: string }
    allow_failure: boolean
    resource_group: string
    rules: { if?: string; when: string; needs?: { job: string; optional: boolean }[] }[]
  }
  const ci = Bun.YAML.parse(
    // GitLab's own tag; the values it names come from the included templates.
    readFileSync(join(root, '.gitlab-ci.yml'), 'utf8').replaceAll('!reference ', '')
  ) as Record<string, Job>
  const job = ci['linux-package-feeds']!
  expect(job.image.name).toBe(PROOF_IMAGES.rpm[0])
  expect(job.allow_failure).toBe(true)
  expect(job.resource_group).toBe('adea-desktop-release')
  const runs = job.rules.filter((rule) => rule.when !== 'never')
  expect(runs.map((rule) => rule.when)).toEqual(['on_success', 'manual'])
  for (const rule of runs) {
    expect(rule.if).toContain('$CI_COMMIT_REF_PROTECTED == "true"')
    expect(rule.if).toContain('$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH')
  }
  // The Stable promotion job may not exist in the pipeline, and must not be required.
  expect(runs[0]!.needs).toEqual([
    { job: 'desktop-github-stable', artifacts: false, optional: true } as never,
  ])
})

test('linux-package-feeds.sh passes bash syntax checks and rollout reflects settled GPG key confirmation', () => {
  const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' })
  expect(syntax.status).toBe(0)
  const channels = JSON.parse(readFileSync(rolloutPath, 'utf8')).channels as {
    id: string
    waitingOn: string[]
  }[]
  for (const id of ['apt', 'rpm', 'pacman']) {
    const channel = channels.find((row) => row.id === id)!
    expect(channel.waitingOn.some((item) => item.includes('ADEA_PACKAGING_GPG_KEY_B64'))).toBe(
      false
    )
  }
})
