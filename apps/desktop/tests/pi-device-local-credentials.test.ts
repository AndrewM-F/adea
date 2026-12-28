// The switch of this machine's Pi host: answered by the shell itself, for the people who may manage
// the workspace.
import { describe, expect, test } from 'bun:test'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import {
  boundedText,
  MAX_BODY_BYTES,
  handlePiHostSwitchRequest,
} from '../shell/src/pi-device/local-credentials'
import type { OctySpendCapUsd } from '../../../packages/types/src/octy-spend-cap'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const session = { sessionId: 'dss_1', credential: 'desktop-credential-1' }
const identity = derivePiDeviceIdentity(Buffer.alloc(32, 9))

function harness(
  options: {
    manager?: boolean
    /** A plain member in a group, who may pair a machine of their own. */
    groupMember?: boolean
    /** The signing key of the one machine Adea lists for them. */
    listedKey?: string | null
    cloudStatus?: number
  } = {}
) {
  const cloudCalls: Request[] = []
  const cloud = async (request: Request) => {
    cloudCalls.push(request)
    const status =
      options.cloudStatus ??
      (options.manager === false &&
      !(options.groupMember && new URL(request.url).pathname.endsWith('/runtime-nodes'))
        ? 404
        : 200)
    if (options.groupMember && status === 200) {
      const publicKey =
        options.listedKey === undefined ? identity.signingPublicKey : options.listedKey
      const keys = [{ role: 'signing', publicKey, retiredAt: null }]
      return Response.json({ nodes: publicKey ? [{ pairingState: 'paired', keys }] : [] })
    }
    return Response.json(status === 200 ? { invitations: [] } : { code: 'x' }, { status })
  }
  return { context: { host: () => undefined, session: () => session, cloud }, cloudCalls }
}

const request = (path: string, init: RequestInit & { auth?: boolean } = {}) =>
  new Request(`http://127.0.0.1:5199${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.auth === false
        ? {}
        : {
            authorization: `Desktop ${session.credential}`,
            'x-adea-desktop-session': session.sessionId,
          }),
    },
  })

const HOST = `/api/workspaces/${WORKSPACE}/provider-keys/host`

/** The only cloud call the shell makes: who may manage the workspace. */
function expectOnlyManagerCheck(calls: Request[]) {
  for (const call of calls) {
    expect(call.method).toBe('GET')
    expect([
      `/api/v1/workspaces/${WORKSPACE}/invitations`,
      `/api/v1/workspaces/${WORKSPACE}/runtime-nodes`,
    ]).toContain(new URL(call.url).pathname)
  }
}

describe("who may switch this machine's host", () => {
  const switching = () => {
    const asked: boolean[] = []
    const setEnabled = async (enabled: boolean) => {
      asked.push(enabled)
      return 'host_starting'
    }
    return { asked, control: { status: () => 'host_starting', setEnabled } }
  }
  const turnOn = (auth = true) =>
    request(HOST, { method: 'POST', body: JSON.stringify({ enabled: true }), auth })

  test('a member in a group, on the machine they are signed in on (adea#503)', async () => {
    // Their own machine is known by its key while its host is off, so they can turn it on again.
    const { asked, control } = switching()
    const answer = async (listedKey?: string | null, signingPublicKey?: string) => {
      const member = harness({
        manager: false,
        groupMember: true,
        ...(listedKey === undefined ? {} : { listedKey }),
      })
      const response = await handlePiHostSwitchRequest(turnOn(), {
        ...member.context,
        ...(signingPublicKey ? { signingPublicKey: () => signingPublicKey } : {}),
        control,
      })
      expectOnlyManagerCheck(member.cloudCalls)
      return response?.status
    }
    expect(await answer()).toBe(403)
    // Signed in on a machine that is not theirs: none is listed, or only another one.
    expect(await answer(null, identity.signingPublicKey)).toBe(403)
    expect(await answer('another-machine', identity.signingPublicKey)).toBe(403)
    expect(asked).toEqual([])
    expect(await answer(undefined, identity.signingPublicKey)).toBe(200)
    expect(asked).toEqual([true])
  })

  test('nobody without this machine session, or while the cloud cannot say', async () => {
    const { asked, control } = switching()
    const anonymous = harness()
    const refused = await handlePiHostSwitchRequest(turnOn(false), {
      ...anonymous.context,
      control,
    })
    expect(refused?.status).toBe(401)
    expect(anonymous.cloudCalls).toEqual([])
    const offline = harness({ cloudStatus: 502 })
    const unreachable = await handlePiHostSwitchRequest(turnOn(), { ...offline.context, control })
    expect(unreachable?.status).toBe(503)
    expect(asked).toEqual([])
  })

  test('the machine owner over the shell bridge, with no session and no cloud', async () => {
    const { asked, control } = switching()
    const owner = harness({ cloudStatus: 500 })
    const context = { ...owner.context, session: () => undefined, localOwner: true, control }
    expect((await handlePiHostSwitchRequest(turnOn(), context))?.status).toBe(200)
    expect(owner.cloudCalls).toEqual([])
    expect(asked).toEqual([true])
  })

  test('any other path is not answered here', async () => {
    const other = request(`/api/workspaces/${WORKSPACE}/provider-keys`, { method: 'GET' })
    expect(await handlePiHostSwitchRequest(other, harness().context)).toBeUndefined()
  })
})

describe('Settings › Machines › Octy turns the Pi host on or off', () => {
  const switchable = (initial: boolean) => {
    let enabled = initial
    const calls: boolean[] = []
    return {
      calls,
      control: {
        status: () => (enabled ? 'running' : 'disabled'),
        enabled: () => enabled,
        setEnabled: async (next: boolean) => {
          calls.push(next)
          enabled = next
          return next ? 'running' : 'disabled'
        },
      },
    }
  }

  test('answers the switch and the status, and a manager can turn it off and on', async () => {
    const h = harness()
    const host = switchable(true)
    const read = await handlePiHostSwitchRequest(request(HOST, { method: 'GET' }), {
      ...h.context,
      control: host.control,
    })
    expect(read?.status).toBe(200)
    expect(await read!.json()).toEqual({ status: 'running', enabled: true })
    const off = await handlePiHostSwitchRequest(
      request(HOST, { method: 'POST', body: JSON.stringify({ enabled: false }) }),
      { ...h.context, control: host.control }
    )
    expect(await off!.json()).toEqual({ status: 'disabled', enabled: false })
    const on = await handlePiHostSwitchRequest(
      request(HOST, { method: 'POST', body: JSON.stringify({ enabled: true }) }),
      { ...h.context, control: host.control }
    )
    expect(await on!.json()).toEqual({ status: 'running', enabled: true })
    expect(host.calls).toEqual([false, true])
  })

  test('refuses a non-manager and a malformed body', async () => {
    const outsider = harness({ manager: false })
    const host = switchable(true)
    const forbidden = await handlePiHostSwitchRequest(
      request(HOST, { method: 'POST', body: JSON.stringify({ enabled: false }) }),
      { ...outsider.context, control: host.control }
    )
    expect(forbidden?.status).toBe(403)
    const h = harness()
    const bad = await handlePiHostSwitchRequest(
      request(HOST, { method: 'POST', body: JSON.stringify({ enabled: 'no' }) }),
      { ...h.context, control: host.control }
    )
    expect(bad?.status).toBe(400)
    const put = await handlePiHostSwitchRequest(request(HOST, { method: 'PUT' }), {
      ...h.context,
      control: host.control,
    })
    expect(put?.status).toBe(405)
    expect(host.calls).toEqual([])
  })
})

describe('Settings › Octy › Who pays sets the workspace spend cap', () => {
  const capped = () => {
    const caps = new Map<string, string>()
    const calls: Array<[string, string]> = []
    return {
      calls,
      control: {
        status: () => 'running',
        enabled: () => true,
        spendCapUsd: (workspaceId: string) => caps.get(workspaceId) ?? '50',
        setSpendCapUsd: async (workspaceId: string, capUsd: OctySpendCapUsd) => {
          calls.push([workspaceId, capUsd])
          caps.set(workspaceId, capUsd)
          return 'host_starting'
        },
      },
    }
  }

  test('reads the cap with the switch, and a manager can pick a preset', async () => {
    const h = harness()
    const host = capped()
    const read = await handlePiHostSwitchRequest(request(HOST, { method: 'GET' }), {
      ...h.context,
      control: host.control,
    })
    expect(await read!.json()).toEqual({ status: 'running', enabled: true, spendCapUsd: '50' })
    const raised = await handlePiHostSwitchRequest(
      request(HOST, { method: 'POST', body: JSON.stringify({ spendCapUsd: '100' }) }),
      { ...h.context, control: host.control }
    )
    expect(await raised!.json()).toEqual({ status: 'running', enabled: true, spendCapUsd: '100' })
    expect(host.calls).toEqual([[WORKSPACE, '100']])
  })

  test('refuses a cap that is not a preset, a mixed body and a non-manager', async () => {
    const h = harness()
    const host = capped()
    for (const body of [
      { spendCapUsd: '75' },
      { spendCapUsd: 100 },
      { spendCapUsd: '1000' },
      { spendCapUsd: '100', enabled: false },
    ]) {
      const refused = await handlePiHostSwitchRequest(
        request(HOST, { method: 'POST', body: JSON.stringify(body) }),
        { ...h.context, control: host.control }
      )
      expect(refused?.status).toBe(400)
    }
    const outsider = harness({ manager: false })
    const forbidden = await handlePiHostSwitchRequest(
      request(HOST, { method: 'POST', body: JSON.stringify({ spendCapUsd: '500' }) }),
      { ...outsider.context, control: host.control }
    )
    expect(forbidden?.status).toBe(403)
    expect(host.calls).toEqual([])
  })
})

describe('request bodies on loopback', () => {
  test('a chunked body with no declared length is cut off at the cap, not buffered whole', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(16 * 1024))
      },
    })
    const streamed = new Request('http://127.0.0.1/x', {
      method: 'POST',
      body: endless,
    })
    expect(streamed.headers.get('content-length')).toBeNull()
    expect(await boundedText(streamed)).toBeNull()
    expect(pulled * 16 * 1024).toBeLessThan(MAX_BODY_BYTES + 64 * 1024)
  })

  test('a body within the cap reads whole', async () => {
    const small = new Request('http://127.0.0.1/x', { method: 'POST', body: '{"a":1}' })
    expect(await boundedText(small)).toBe('{"a":1}')
    expect(await boundedText(new Request('http://127.0.0.1/x'))).toBe('')
  })
})
