import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const config = JSON.parse(readFileSync(new URL('../../renovate.json', import.meta.url), 'utf8'))

test('first-party cascades bump supported ranges even within an existing caret range', () => {
  const rule = config.packageRules.find((item) => item.groupName === 'adea-ai design system')
  assert.ok(rule)
  assert.equal(rule.rangeStrategy, 'bump')
  assert.equal(rule.minimumReleaseAge, null)
  assert.deepEqual(rule.schedule, ['at any time'])
  assert.ok(rule.matchPackageNames.includes('!@adea-ai/app-framework'))
  assert.deepEqual(config.extends, ['local>adea-ai/misc/renovate-config'])
  assert.notEqual(config.automerge, true)
})

test('the framework package and reusable workflow pins remain one coordinated update', () => {
  const rule = config.packageRules.find((item) =>
    item.matchPackageNames?.includes('@adea-ai/app-framework')
  )
  assert.ok(rule)
  assert.equal(rule.enabled, false)
  assert.ok(rule.matchPackageNames.includes('adea-ai/app-framework'))
})

test('Voice cannot leave the coordinated Framework release path independently', () => {
  const group = config.packageRules.find((item) => item.groupName === 'adea-ai design system')
  assert.ok(group)
  assert.ok(group.matchPackageNames.includes('!@adea-ai/voice'))
  const voice = config.packageRules.find((item) =>
    item.matchPackageNames?.includes('@adea-ai/voice')
  )
  assert.ok(voice)
  assert.equal(voice.enabled, false)
  assert.equal(voice.minimumReleaseAge, null)
})
