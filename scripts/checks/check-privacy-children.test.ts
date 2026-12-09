// The child-process half of the privacy guard (#319): a desktop file that starts a program passes
// the telemetry opt-out, or is listed with its reason. See scripts/check-privacy.ts.
import { describe, expect, test } from 'bun:test'

import {
  TELEMETRY_OPT_OUT_ENV,
  withTelemetryOptOut,
} from '../../apps/desktop/shell/src/telemetry-opt-out'
import { checkChildProcesses } from './check-privacy'

const root = 'apps/desktop/shell/src/'
const spawns = "import { spawn } from 'node:child_process'\nspawn('tool', [], { env })\n"

describe('telemetry opt-out', () => {
  test('sets each documented opt-out and wins over the inherited value', () => {
    expect(TELEMETRY_OPT_OUT_ENV).toEqual({
      DO_NOT_TRACK: '1',
      GH_TELEMETRY: 'false',
      GOOSE_TELEMETRY_OFF: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      SBX_NO_TELEMETRY: '1',
    })
    const env = withTelemetryOptOut({ PATH: '/usr/bin', GH_TELEMETRY: 'true' })
    expect(env.PATH).toBe('/usr/bin')
    expect(env.GH_TELEMETRY).toBe('false')
    expect(Object.isFrozen(TELEMETRY_OPT_OUT_ENV)).toBe(true)
  })
})

describe('checkChildProcesses', () => {
  test('a spawn without the opt-out or a listed reason fails, on its line', () => {
    const findings = checkChildProcesses([{ file: `${root}new-tool.ts`, text: spawns }], {})
    expect(findings).toEqual([expect.objectContaining({ file: `${root}new-tool.ts`, line: 1 })])
  })

  test('Bun.spawn counts as a spawn', () => {
    const text = "Bun.spawn(['gh', 'api'], { env: process.env })\n"
    expect(checkChildProcesses([{ file: `${root}gh.ts`, text }], {})).toHaveLength(1)
  })

  test('passing the opt-out, or a listed reason, is enough', () => {
    const passes =
      "import { spawn } from 'node:child_process'\nspawn('x', [], { env: withTelemetryOptOut(env) })\n"
    expect(
      checkChildProcesses(
        [
          { file: `${root}passes.ts`, text: passes },
          { file: `${root}listed.ts`, text: spawns },
        ],
        { [`${root}listed.ts`]: 'git' }
      )
    ).toEqual([])
  })

  test('a stale or redundant listing fails', () => {
    const passes = "Bun.spawn(['x'], { env: withTelemetryOptOut({}) })\n"
    const findings = checkChildProcesses(
      [
        { file: `${root}quiet.ts`, text: 'export const x = 1\n' },
        { file: `${root}both.ts`, text: passes },
      ],
      { [`${root}quiet.ts`]: 'old', [`${root}both.ts`]: 'old', [`${root}gone.ts`]: 'old' }
    )
    expect(findings.map((finding) => finding.message)).toEqual([
      'starts no child process; drop it from CHILD_PROCESS_EXEMPT',
      'passes the opt-out; drop it from CHILD_PROCESS_EXEMPT',
      `${root}gone.ts is not shipped desktop source`,
    ])
  })

  test('files outside the desktop shell are not checked', () => {
    expect(checkChildProcesses([{ file: 'apps/web/src/x.ts', text: spawns }], {})).toEqual([])
  })
})
