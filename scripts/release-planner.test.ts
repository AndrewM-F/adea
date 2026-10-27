import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const workflow = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, '../.github/workflows/release-assets.yml'), 'utf8')
) as any
const planner = workflow.jobs['validate-release'].steps.find((step: any) => step.id === 'plan').run
const sha = 'a'.repeat(40)
test('trusted planner rejects unmerged refs and validates release source before checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-planner-test-'))
  const output = join(dir, 'output')
  const gh = join(dir, 'gh')
  writeFileSync(
    gh,
    `#!/bin/sh
case "$*" in
  *releases/tags*) printf '%s' '{"draft":false,"body":"adea-channel:daily\\n\\nSource: ${sha}"}' ;;
  *commits/*) printf '%s' '${sha}' ;;
  *compare/*) printf '%s' "${'$'}{FIXTURE_STATUS:-ahead}" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 }
  )
  const run = (overrides: Record<string, string>) => {
    writeFileSync(output, '')
    return spawnSync('bash', ['-c', planner], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: dir + ':' + process.env.PATH,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'adea-ai/adea',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '123',
        EVENT: 'workflow_dispatch',
        REQUESTED_REF: '',
        PR_SOURCE: '',
        RELEASE_TAG: 'v2026.10.26',
        ...overrides,
      },
    })
  }
  try {
    expect(run({ REQUESTED_REF: 'unreviewed' }).status).not.toBe(0)
    expect(run({ GITHUB_REF: 'refs/heads/unreviewed' }).status).not.toBe(0)
    expect(run({ FIXTURE_STATUS: 'diverged' }).status).not.toBe(0)
    expect(run({ RELEASE_TAG: 'v2026.10.26;evil' }).status).not.toBe(0)
    expect(run({}).status).toBe(0)
    expect(readFileSync(output, 'utf8')).toContain('source_sha=' + sha)
    expect(run({ EVENT: 'pull_request', PR_SOURCE: sha, RELEASE_TAG: '' }).status).toBe(0)
    expect(readFileSync(output, 'utf8')).toContain('publish=false')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
