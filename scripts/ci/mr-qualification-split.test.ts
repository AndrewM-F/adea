import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const config = readFileSync(new URL('../../.gitlab-ci.yml', import.meta.url), 'utf8')
const job = (name: string): string => {
  const start = config.indexOf(name + ':\n')
  assert.notEqual(start, -1, name)
  const remaining = config.slice(start + name.length + 2)
  return remaining.split(/\n(?=[^\s#])/)[0]
}

test('drafts and ready requests do not expose manual pipeline triggers', () => {
  for (const name of ['draft-guard', 'update-from-main']) {
    assert.match(job(name), /rules:\n    - when: never/)
    assert.doesNotMatch(job(name), /when: manual/)
  }
  // The normal admission job remains automatic and the train still runs the real checks.
  assert.match(job('mr-admission'), /CI_MERGE_REQUEST_EVENT_TYPE == "detached"/)
  assert.doesNotMatch(job('mr-admission'), /when: manual/)
  for (const name of ['static', 'build', 'secret-scan', 'commit-identity']) {
    assert.match(job(name), /CI_MERGE_REQUEST_EVENT_TYPE.*merge_train/)
  }
})

for (const name of [
  'unit',
  'integration',
  'e2e-build',
  'e2e',
  '.adea-db-proof',
  'mr-smoke',
  'sim-frame-host-tests',
  'cloudflare-preview-tests',
]) {
  test(name + ' omits MR suites but retains qualification commands', () => {
    assert.match(
      job(name),
      /rules:\n    - if: \$CI_PIPELINE_SOURCE == "merge_request_event"\n      when: never/
    )
    assert.match(job(name), /!reference \[.adea-rules, skip-main-push\]/)
  })
}

test('a fleet qualification run skips only the suites test-suite already ran on this commit', () => {
  const skipped = /- if: \$ADEA_QUALIFICATION == "1"\n      when: never/
  for (const name of ['unit', 'integration', 'e2e']) assert.match(job(name), skipped)
  // The fleet still requires these jobs from Adea's own pipeline.
  for (const name of [
    'build',
    'static',
    'e2e-build',
    'mr-smoke',
    '.adea-db-proof',
    'sim-frame-host',
    'sim-frame-host-tests',
    'cloudflare-preview-guard',
    'cloudflare-preview-tests',
  ]) {
    assert.doesNotMatch(job(name), skipped)
  }
})

test('security/build guards remain real checks and smoke is retained for qualification', () => {
  for (const name of ['sim-frame-host', 'cloudflare-preview-guard']) {
    assert.match(job(name), /ADEA_TEST_LANE: '0'/)
    assert.doesNotMatch(job(name), /CI_PIPELINE_SOURCE == "merge_request_event"\n      when: never/)
  }
  assert.match(
    job('mr-smoke'),
    /bun test --timeout=5000 apps\/web\/test\/bounded-json-body.test.ts/
  )
  assert.match(config, /templates\/security.yml/)
  assert.match(job('static'), /cache:/)
  assert.match(job('build'), /cache:/)
})

test('every ready merge request runs the coverage run, and it can block the merge', () => {
  const coverage = job('unit-coverage')
  assert.match(coverage, /ADEA_UNIT_PART: coverage\n/)
  assert.match(coverage, /- bun run test:unit:qualification\n/)
  // The last rule is the only one that starts it, so no other kind of pipeline runs it.
  assert.match(coverage, /- if: \$CI_PIPELINE_SOURCE == "merge_request_event"\n  variables:/)
  assert.doesNotMatch(coverage, /when: (on_success|manual)|allow_failure|changes:/)
  assert.match(coverage, /needs: \[\]/)
  // The per-file limits it enforces.
  const bunfig = readFileSync(new URL('../../bunfig.toml', import.meta.url), 'utf8')
  assert.match(bunfig, /^coverageThreshold = \{ lines = 0\.8, functions = 0\.8 \}$/m)
})

test('independent build and smoke do not wait for unrelated stages', () => {
  for (const name of ['build', 'mr-smoke']) {
    assert.match(job(name), /needs: \[\]/)
    assert.doesNotMatch(job(name), /allow_failure: true|when: always/)
  }
})
test('preview guard keeps static fail-fast without downloading artifacts', () => {
  assert.match(
    job('cloudflare-preview-guard'),
    /needs:\n    - job: static\n      optional: true\n      artifacts: false/
  )
  assert.match(job('cloudflare-preview-guard'), /bun run build:cloudflare/)
  assert.match(
    job('cloudflare-preview-guard'),
    /Preview deployment blocked: no isolated preview resources are configured/
  )
})
test('concurrent jobs retain distinct cache keys and the general runner', () => {
  assert.match(config, /prefix: vp-task-\$CI_JOB_NAME_SLUG/)
  for (const name of ['static', 'build', 'cloudflare-preview-guard']) {
    assert.match(job(name), /cache: \*adea-vp-task-cache/)
  }
  for (const name of ['cloudflare-preview-guard', 'mr-smoke']) {
    assert.match(job(name), /extends: \.adea-linux\n/)
    assert.doesNotMatch(job(name), /tags:/)
  }
})

test('MR build/security guards contain no test suite commands', () => {
  for (const name of ['sim-frame-host', 'cloudflare-preview-guard']) {
    assert.doesNotMatch(job(name), /node --test|bun test/)
  }
  assert.match(job('sim-frame-host-tests'), /node --test/)
  assert.match(job('cloudflare-preview-tests'), /bun test --conditions=development /)
})

test('ordinary same-project default-branch MRs run real verification, not admission only', () => {
  const denyUntrustedMr =
    '$CI_PIPELINE_SOURCE == "merge_request_event" && ' +
    '$CI_MERGE_REQUEST_EVENT_TYPE != "merge_train" && ' +
    '($CI_MERGE_REQUEST_EVENT_TYPE != "detached" || ' +
    '$CI_MERGE_REQUEST_SOURCE_PROJECT_ID != $CI_PROJECT_ID || ' +
    '$CI_MERGE_REQUEST_PROJECT_ID != $CI_PROJECT_ID || ' +
    '$CI_MERGE_REQUEST_TARGET_BRANCH_NAME != $CI_DEFAULT_BRANCH || ' +
    '$CI_MERGE_REQUEST_DRAFT == "true")'
  for (const name of [
    'static',
    'build',
    'sim-frame-host',
    'cloudflare-preview-guard',
    'unit-coverage',
  ]) {
    // The first rule rejects drafts, forks and non-default targets, not eligible ordinary MRs.
    assert.ok(job(name).includes('rules:\n    - if: ' + denyUntrustedMr + '\n      when: never'))
    assert.match(job(name), /!reference \[.adea-rules, skip-main-push\]/)
  }
})

test('admission is honest, checkout-free and excludes drafts and trains', () => {
  assert.match(job('mr-admission'), /GIT_STRATEGY: none/)
  assert.match(job('mr-admission'), /before_script: \[\]/)
  assert.match(job('mr-admission'), /!reference \[.adea-rules, skip-main-push\]/)
  assert.match(job('mr-admission'), /CI_MERGE_REQUEST_EVENT_TYPE == "detached"/)
  assert.match(job('mr-admission'), /CI_MERGE_REQUEST_EVENT_TYPE == "merged_result"/)
  assert.match(job('mr-admission'), /no code verification was performed/)
  assert.doesNotMatch(job('mr-admission'), /bun install|bun test|node --test/)
})

test('security and pin checks remain enabled for ready merge requests', () => {
  for (const name of [
    'secret-scan',
    'semgrep',
    'dependency-audit',
    'commit-identity',
    'bundled-pins',
  ]) {
    assert.match(job(name), /CI_MERGE_REQUEST_EVENT_TYPE == "merge_train"/)
    assert.doesNotMatch(job(name), /skip-merge-train/)
  }
  assert.match(job('dependency-audit'), /exists: \[bun.lock\]/)
  assert.match(job('bundled-pins'), /changes:/)
})
