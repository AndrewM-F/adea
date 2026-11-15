import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const config = readFileSync(new URL('../.gitlab-ci.yml', import.meta.url), 'utf8')
const job = (name) => {
  const start = config.indexOf(name + ':\n')
  assert.notEqual(start, -1, name)
  const remaining = config.slice(start + name.length + 2)
  return remaining.split(/\n(?=[^\s#])/)[0]
}

for (const name of ['unit', 'integration', 'e2e-build', 'e2e', '.adea-db-proof']) {
  test(name + ' omits MR suites but retains qualification commands', () => {
    assert.match(
      job(name),
      /rules:\n    - if: \$CI_PIPELINE_SOURCE == "merge_request_event"\n      when: never/
    )
    assert.match(job(name), /!reference \[.adea-rules, skip-main-push\]/)
  })
}
test('security/build guards and bounded smoke remain real checks', () => {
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
