import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

/** The renovate.json fields these checks read. */
interface PackageRule {
  groupName?: string
  matchPackageNames?: string[]
  matchDepNames?: string[]
  rangeStrategy?: string
  minimumReleaseAge?: string | null
  matchJsonata?: string[]
  schedule?: string[]
  enabled?: boolean
  draftPR?: boolean
  automerge?: boolean
  platformAutomerge?: boolean
}
interface RenovateConfig {
  extends?: string[]
  automerge?: boolean
  minimumReleaseAge?: string | null
  minimumReleaseAgePackageManagerSync?: boolean
  vulnerabilityAlerts?: {
    schedule?: string[]
    minimumReleaseAge?: string | null
    groupName?: string | null
    prCreation?: string
    draftPR?: boolean
  }
  packageRules: PackageRule[]
}

const config: RenovateConfig = JSON.parse(
  readFileSync(new URL('../../renovate.json', import.meta.url), 'utf8')
)

test('ordinary external update PRs are weekly, without restricting manual or security installs', () => {
  assert.equal(config.minimumReleaseAge, null)
  assert.equal(config.minimumReleaseAgePackageManagerSync, false)
  const bunfig = readFileSync(new URL('../../bunfig.toml', import.meta.url), 'utf8')
  assert.doesNotMatch(bunfig, /^\s*minimumReleaseAge(?:Excludes)?\s*=/m)
  const routine = config.packageRules.filter((rule) => typeof rule.minimumReleaseAge === 'string')
  assert.equal(routine.length, 1)
  const [external] = routine
  assert.deepEqual(external.matchPackageNames, ['!@adea-ai/**', '!adea-ai/**'])
  assert.equal(external.minimumReleaseAge, '3 days')
  assert.deepEqual(external.schedule, ['before 10am on monday'])
  assert.deepEqual(external.matchJsonata, [
    '$not(isVulnerabilityAlert = true or isLockFileMaintenance = true)',
  ])
  assert.deepEqual(config.vulnerabilityAlerts, {
    schedule: ['at any time'],
    minimumReleaseAge: null,
    groupName: null,
    prCreation: 'immediate',
    draftPR: true,
  })
})

test('first-party cascades bump supported ranges even within an existing caret range', () => {
  const rule = config.packageRules.find((item) => item.groupName === 'adea-ai design system')
  assert.ok(rule)
  assert.equal(rule.rangeStrategy, 'bump')
  assert.equal(rule.minimumReleaseAge, null)
  assert.deepEqual(rule.matchJsonata, ['$not(isVulnerabilityAlert = true)'])
  assert.deepEqual(rule.schedule, ['at any time'])
  assert.ok(rule.matchPackageNames?.includes('!@adea-ai/app-framework'))
  assert.deepEqual(config.extends, ['local>88688115'])
  assert.notEqual(config.automerge, true)
})

test('the framework package and reusable workflow pins remain one coordinated update', () => {
  const rule = config.packageRules.find((item) =>
    item.matchPackageNames?.includes('@adea-ai/app-framework')
  )
  assert.ok(rule)
  assert.equal(rule.enabled, false)
  assert.ok(rule.matchPackageNames?.includes('adea-ai/app-framework'))
})

test('Voice cannot leave the coordinated Framework release path independently', () => {
  const group = config.packageRules.find((item) => item.groupName === 'adea-ai design system')
  assert.ok(group)
  assert.ok(group.matchPackageNames?.includes('!@adea-ai/voice'))
  const voice = config.packageRules.find((item) =>
    item.matchPackageNames?.includes('@adea-ai/voice')
  )
  assert.ok(voice)
  assert.equal(voice.enabled, false)
  assert.equal(voice.minimumReleaseAge, null)
})

const mergeRule = (name: string) =>
  config.packageRules.find(
    (item) => item.matchDepNames?.includes(name) && item.automerge !== undefined
  )

test('the Pi host update merges by itself, and Herdr Core still waits for a person', () => {
  const host = mergeRule('adea-ai/ade/control-plane')
  assert.ok(host)
  assert.equal(host.draftPR, false)
  assert.equal(host.automerge, true)
  assert.equal(host.platformAutomerge, true)
  assert.equal(mergeRule('herdrdev/herdr-core')?.automerge, false)
})
