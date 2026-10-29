import { expect, test } from 'bun:test'
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const workflow = readFileSync('.github/workflows/draft-enforcement.yml', 'utf8')
const script = workflow
  .split('        run: |\n')[1]
  .split('\n')
  .map((line) => line.replace(/^          /, ''))
  .join('\n')

test('draft guard converts only fresh ordinary PRs and verifies the GraphQL result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-guard-'))
  try {
    const gh = join(dir, 'gh')
    writeFileSync(
      gh,
      '#!/bin/bash\nif [ "$2" = graphql ]; then echo -e "$RESULT"; else echo -e "$STATE"; fi\n'
    )
    chmodSync(gh, 0o755)
    const run = (state: string, result = 'ID\ttrue') =>
      spawnSync('bash', ['-c', script], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'owner/repo',
          PR_NUMBER: '1',
          EVENT_HEAD_SHA: 'sha',
          EVENT_UPDATED_AT: 'date',
          STATE: state,
          RESULT: result,
        },
        encoding: 'utf8',
      })
    const ready = 'false\tfeature\tsha\tdate\tID'
    expect(run(ready).status).toBe(0)
    expect(run(ready, 'ID\tfalse').status).not.toBe(0)
    expect(run(ready, 'OTHER\ttrue').status).not.toBe(0)
    expect(run('false\tfeature\tsha\tdate\tnull').status).not.toBe(0)
    expect(run('true\tfeature\tsha\tdate\tID').stdout).toContain('already a draft')
    expect(run('false\tfeature\tnewsha\tdate\tID').stdout).toContain('superseded')
    expect(run('false\trelease-please--branches--main\tsha\tdate\tID').stdout).toContain(
      'managed by the release workflow'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
