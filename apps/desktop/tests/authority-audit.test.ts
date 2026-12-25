// The authority audit trail (dev-runtime/audit.ts) is written for as long as Adea is installed.
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAuthorityAudit } from '../shell/src/dev-runtime/audit'

test('a trail past its bound keeps its newest whole entries, owner-only', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-audit-'))
  try {
    const file = join(directory, 'audit.jsonl')
    const audit = createAuthorityAudit({ file, maxBytes: 4096 })
    let largest = 0
    for (let index = 0; index < 500; index += 1) {
      audit.append({ action: 'connection.resolved', subjectId: `s-${index}`, outcome: 'granted' })
      largest = Math.max(largest, statSync(file).size)
    }
    expect(largest).toBeLessThanOrEqual(4096)
    const kept = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).subjectId as string)
    // An unbroken run up to the last entry.
    expect(kept).toEqual(
      Array.from({ length: kept.length }, (_, index) => `s-${500 - kept.length + index}`)
    )
    expect(kept.length).toBeGreaterThan(10)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
