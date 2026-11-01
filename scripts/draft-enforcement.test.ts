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
      '#!/bin/bash\nif [ "$2" = graphql ]; then echo -e "$RESULT"; elif [ "$2" = --paginate ]; then printf "%s" "$TIMELINE"; else echo -e "$STATE"; fi\n'
    )
    chmodSync(gh, 0o755)
    const at = '2026-11-01T00:00:00Z'
    const run = (state: string, result = 'ID\ttrue', overrides: Record<string, string> = {}) =>
      spawnSync('bash', ['-c', script], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'owner/repo',
          PR_NUMBER: '1',
          EVENT_HEAD_SHA: 'sha',
          EVENT_UPDATED_AT: at,
          EVENT_DRAFT: 'false',
          TIMELINE: '',
          STATE: state,
          RESULT: result,
          ...overrides,
        },
        encoding: 'utf8',
      })
    const ready = `false\tfeature\tsha\t${at}\tID`
    expect(run(ready).status).toBe(0)
    expect(run(ready, 'ID\tfalse').status).not.toBe(0)
    expect(run(ready, 'OTHER\ttrue').status).not.toBe(0)
    expect(run(`false\tfeature\tsha\t${at}\tnull`).status).not.toBe(0)
    expect(run(`true\tfeature\tsha\t${at}\tID`).stdout).toContain('already a draft')
    expect(run(`false\tfeature\tnewsha\t${at}\tID`).stdout).toContain('superseded')
    expect(run(`false\trelease-please--branches--main\tsha\t${at}\tID`).stdout).toContain(
      'managed by the release workflow'
    )
    // Opened as a draft: a later ready state is deliberate, so nothing is converted.
    expect(run(ready, 'ID\tfalse', { EVENT_DRAFT: 'true' }).stdout).toContain(
      'was a draft when this event fired'
    )
    expect(run(ready, 'ID\ttrue', { EVENT_DRAFT: 'maybe' }).status).not.toBe(0)
    // A ready_for_review at or after the event supersedes it; an earlier one does not.
    expect(run(ready, 'ID\tfalse', { TIMELINE: at }).stdout).toContain('marked ready for review')
    expect(run(ready, 'ID\tfalse', { TIMELINE: '2026-11-01T00:00:01Z' }).stdout).toContain(
      'marked ready for review'
    )
    const earlier = run(ready, 'ID\ttrue', { TIMELINE: '2026-10-31T23:59:59Z' })
    expect(earlier.status).toBe(0)
    expect(earlier.stdout).toContain('Converted ordinary pull request')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
