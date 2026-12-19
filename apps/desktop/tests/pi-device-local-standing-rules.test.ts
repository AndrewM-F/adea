// Standing rules (#448): the shell asks this machine's Pi host only, as a principal, workspace and
// scope it names itself, builds the command envelope (ids and payload hash) itself, and hands the
// window a diagnostic code for any refusal. A host without the routes reads as unsupported.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'
import { createStandingRulesHost } from '../shell/src/pi-device/local-standing-rules'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const PROFILE = 'prf_01K8Z0CTYEAD0000000000000A'
const RULE = 'rul_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
const pairing: PiDevicePairing = {
  runtimeNodeId: '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a',
  runtimeNodeRefId: 'rnr_01JABCDEF0123456789ABCDEFG',
  assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01JABCDEF0123456789ABCDEFG',
  keyId: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  controlPlaneWorkspaceId: CP_WORKSPACE,
}

type HostCall = { path: string; scopes: string[]; body: Record<string, any> }

function harness(answer?: (call: HostCall) => { status: number; body?: unknown }) {
  const calls: HostCall[] = []
  const local: PiDeviceLocalHost = {
    workspaceId: WORKSPACE,
    hostOrigin: 'http://127.0.0.1:3210',
    pairing,
    identity,
    ready: () => true,
    recheck: () => undefined,
  }
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    const token = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '')
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())
    const call = { path: new URL(url).pathname, scopes: claims.scopes, body }
    calls.push(call)
    const reply = answer?.(call) ?? {
      status: 200,
      body: { requestId: body.requestId, data: { rules: [], ok: true } },
    }
    return Response.json(reply.body ?? {}, { status: reply.status })
  }) as typeof fetch
  return { host: createStandingRulesHost({ host: () => local, fetchImpl }), calls }
}

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return (error as Error).message
  }
  return 'resolved'
}

describe('standing rules on this machine’s Pi host', () => {
  test('a grant is a command the shell builds, under the write scope only', async () => {
    const { host, calls } = harness()
    await host.call(WORKSPACE, 'grant', {
      profileId: PROFILE,
      tool: 'gitlab',
      action: 'merge-request.create-draft',
      scope: 'project:adea',
      label: ' Draft MRs ',
      caller: { servicePrincipalId: 'svc_someone-else' },
    })
    // The first call is the capability probe: a list under the read scope.
    expect(calls.map((call) => [call.path, call.scopes.join()])).toEqual([
      ['/v1/standing-rules/list', 'standing-rule:read'],
      ['/v1/standing-rules/grant', 'standing-rule:write'],
    ])
    const grant = calls.at(-1)!
    expect(grant.body.caller).toEqual({ servicePrincipalId: 'svc_agent-hq' })
    expect(grant.body.workspaceId).toBe(CP_WORKSPACE)
    expect(grant.body.operation).toBe('standing-rule.grant')
    expect(grant.body.payload).toEqual({
      profileId: PROFILE,
      tool: 'gitlab',
      action: 'merge-request.create-draft',
      scope: 'project:adea',
      label: 'Draft MRs',
    })
    const canonical =
      `{"action":"merge-request.create-draft","label":"Draft MRs","profileId":"${PROFILE}",` +
      `"scope":"project:adea","tool":"gitlab"}`
    expect(grant.body.payloadHash).toBe(createHash('sha256').update(canonical).digest('hex'))
  })

  test('edit and revoke name the rule; a malformed request never reaches the host', async () => {
    const { host, calls } = harness()
    await host.call(WORKSPACE, 'edit', {
      profileId: PROFILE,
      ruleId: RULE,
      scope: 'project:adea/*',
      expectedRevision: 2,
    })
    await host.call(WORKSPACE, 'revoke', { profileId: PROFILE, ruleId: RULE })
    expect(calls.slice(1).map((call) => call.body.payload)).toEqual([
      { profileId: PROFILE, ruleId: RULE, scope: 'project:adea/*', expectedRevision: 2 },
      { profileId: PROFILE, ruleId: RULE },
    ])
    const before = calls.length
    expect(await refusal(host.call(WORKSPACE, 'revoke', { profileId: PROFILE, ruleId: 'x' }))).toBe(
      'invalid_request'
    )
    expect(await refusal(host.call(WORKSPACE, 'delete', {}))).toBe('invalid_request')
    expect(calls.length).toBe(before)
  })

  test('another workspace, a host without the routes, and a host refusal', async () => {
    expect(
      await refusal(harness().host.call(OTHER_WORKSPACE, 'list', { profileId: PROFILE }))
    ).toBe('pi_device_unavailable')
    const old = harness(() => ({ status: 404 }))
    expect(await old.host.call(WORKSPACE, 'available', {})).toEqual({ available: false })
    expect(await refusal(old.host.call(WORKSPACE, 'list', { profileId: PROFILE }))).toBe(
      'standing_rules_unsupported'
    )
    const refusing = harness((call) =>
      call.path.endsWith('/grant')
        ? {
            status: 409,
            body: { requestId: call.body.requestId, error: { code: 'STANDING_RULE_ALWAYS_ASK' } },
          }
        : { status: 200, body: { requestId: call.body.requestId, data: { rules: [] } } }
    )
    expect(
      await refusal(
        refusing.host.call(WORKSPACE, 'grant', {
          profileId: PROFILE,
          tool: 'gmail',
          action: 'message.send',
          scope: 'to:anyone',
          label: 'Send',
        })
      )
    ).toBe('STANDING_RULE_ALWAYS_ASK')
  })
})
