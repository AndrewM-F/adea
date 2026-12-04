// A harness Adea starts by itself must not send telemetry (#319). Goose sends a `session_started`
// event to us.i.posthog.com for every session it creates when its telemetry is on, and Adea's model
// probe opens one at discovery with no one asking. Its documented opt-out, GOOSE_TELEMETRY_OFF=1,
// goes on Goose's children only: the probe and the ACP sessions. The shell's own environment and
// every other harness are left alone.
import { describe, expect, test } from 'bun:test'

import { harnessFamilySpec, harnessFamilySpecs } from '../shell/src/dev-runtime/discovery/families'
import {
  forgetAcpModelListings,
  readHarnessModels,
} from '../shell/src/dev-runtime/discovery/models'
import { acpLaunchFor } from '../shell/src/dev-runtime/harness/acp-stdio-driver'

const OFF = { GOOSE_TELEMETRY_OFF: '1' }

describe('harness telemetry opt-out', () => {
  test('only Goose carries a child environment, and it is its telemetry opt-out', () => {
    const withEnv = harnessFamilySpecs.filter((spec) => spec.childEnv !== undefined)
    expect(withEnv.map((spec) => spec.family)).toEqual(['goose'])
    const goose = harnessFamilySpec('goose')!
    expect(goose.childEnv).toEqual(OFF)
    expect(goose.modelSource).toEqual({ kind: 'acp', argv: ['acp'], env: OFF })
  })

  test("Goose's model probe runs with telemetry off; another ACP harness's does not", async () => {
    forgetAcpModelListings()
    const seen = new Map<string, Readonly<Record<string, string>>>()
    for (const family of ['goose', 'cursor']) {
      const spec = harnessFamilySpec(family)!
      await readHarnessModels({
        source: spec.modelSource,
        executable: `/bin/${family}`,
        env: { HOME: '/home/someone', PATH: '/usr/bin' },
        acpProbe: async (_executable, _argv, env) => {
          seen.set(family, env)
          return null
        },
      })
    }
    forgetAcpModelListings()
    expect(seen.get('goose')).toEqual({
      HOME: '/home/someone',
      PATH: '/usr/bin',
      GOOSE_TELEMETRY_OFF: '1',
      LANG: 'C',
    })
    expect(seen.get('cursor')?.['GOOSE_TELEMETRY_OFF']).toBeUndefined()
  })

  test('the opt-out wins over a value in the inherited environment', async () => {
    forgetAcpModelListings()
    let seen: Readonly<Record<string, string>> = {}
    await readHarnessModels({
      source: harnessFamilySpec('goose')!.modelSource,
      executable: '/bin/goose',
      env: { GOOSE_TELEMETRY_OFF: '0' },
      acpProbe: async (_executable, _argv, env) => {
        seen = env
        return null
      },
    })
    forgetAcpModelListings()
    expect(seen['GOOSE_TELEMETRY_OFF']).toBe('1')
  })

  test('a Goose ACP session launches with telemetry off; the shell environment is untouched', () => {
    const before = process.env['GOOSE_TELEMETRY_OFF']
    const goose = acpLaunchFor(
      { family: 'goose', executableIdentity: '/opt/homebrew/bin/goose' },
      { PATH: '/usr/bin', GOOSE_TELEMETRY_OFF: '0' }
    )
    expect(goose?.argv).toEqual(['/opt/homebrew/bin/goose', 'acp'])
    expect(goose?.env['GOOSE_TELEMETRY_OFF']).toBe('1')
    const kiro = acpLaunchFor(
      { family: 'kiro', executableIdentity: '/opt/homebrew/bin/kiro-cli' },
      { PATH: '/usr/bin' }
    )
    expect(kiro?.env['GOOSE_TELEMETRY_OFF']).toBeUndefined()
    expect(process.env['GOOSE_TELEMETRY_OFF']).toBe(before)
  })
})
