import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const config = readFileSync(new URL('../../.gitlab-ci.yml', import.meta.url), 'utf8')

test('the release SBOM stays on tags and default-branch builds, not qualification replays', () => {
  const job = config.match(/^sbom:\n((?:[ \t][^\n]*\n|\n)*)/m)?.[1]
  if (!job) throw new Error('Adea CI has no SBOM job')
  const rules = job.split('  rules:\n')[1]?.split('\n  script:')[0]
  expect(
    rules
      ?.split('\n')
      .map((line) => line.trim())
      .filter((line) => !line.startsWith('#'))
  ).toEqual([
    '- if: $SHADOW_EXPECTED_SHA',
    'when: never',
    '- if: $CI_COMMIT_TAG',
    'when: on_success',
    '- if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH',
    'when: on_success',
    '- when: never',
  ])
  expect(job).toContain('      - sbom.cdx.json')
})
