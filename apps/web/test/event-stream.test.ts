import { describe, expect, test } from 'bun:test'
import { MAX_WORKSPACE_EVENT_FRAME_LENGTH } from '@adea-ai/types'

import {
  decodeWorkspaceEventCursor,
  encodeWorkspaceEventCursor,
  encodeWorkspaceEventCursorPage,
  EVENT_CURSOR_LIFETIME_MS,
} from '../src/server/event-cursor'
import {
  decideReplay,
  deliveryFrame,
  drainingFrame,
  eventFrame,
  heartbeatFrame,
  idlePollDelay,
  resyncFrame,
  revalidationOutcome,
  StreamConnections,
  STREAM_CONNECTION_LIMIT,
  STREAM_IDLE_POLL_MAX_MS,
  STREAM_IDLE_POLLS_PER_STEP,
  STREAM_POLL_MS,
  positionFrame,
  withheldFrame,
} from '../src/server/workspace-event-stream'

const environment = { AUTH_SECRET: 'a'.repeat(48) }
const workspaceId = 'aaaaaaaa-1111-4111-8111-111111111111'
const otherWorkspaceId = 'bbbbbbbb-2222-4222-8222-222222222222'

describe('workspace event cursor', () => {
  test('a batch signs the same opaque cursors in event order', async () => {
    const sequences = [17, 19, 20]
    const issued = Date.now()
    const tokens = await encodeWorkspaceEventCursorPage(workspaceId, sequences, environment, issued)
    const expected = await Promise.all(
      sequences.map((sequence) =>
        encodeWorkspaceEventCursor({ workspaceId, sequence }, environment, issued)
      )
    )
    expect(tokens).toEqual(expected)
    const decoded = await Promise.all(
      tokens.map((token) => decodeWorkspaceEventCursor(token!, workspaceId, environment))
    )
    expect(decoded).toEqual(
      sequences.map((sequence) => ({ ok: true, cursor: { workspaceId, sequence } }))
    )
    expect(await encodeWorkspaceEventCursorPage(workspaceId, sequences, {}, issued)).toEqual([
      null,
      null,
      null,
    ])
  })

  test('keeps the exact signed wire format for a fixed secret and issue time', async () => {
    const issued = 1_800_000_000_000
    const expected =
      'djE6YWFhYWFhYWEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExOjEwMDA6MTgwMDAwMDAwMDAwMA.QVySKr76Vq783bsT8mLa07Mr7cZvEwziskEQgswAlT4'
    expect(
      await encodeWorkspaceEventCursor({ sequence: 1000, workspaceId }, environment, issued)
    ).toBe(expected)
    expect(await encodeWorkspaceEventCursorPage(workspaceId, [1000], environment, issued)).toEqual([
      expected,
    ])
    expect(
      await decodeWorkspaceEventCursor(expected, workspaceId, environment, issued + 1)
    ).toEqual({ ok: true, cursor: { sequence: 1000, workspaceId } })
  })

  test('a page reads the signing secret once and signs every sequence independently', async () => {
    const sequences = Array.from({ length: 40 }, (_, index) => 500 + index)
    let secretReads = 0
    const counted = new Proxy(environment, {
      get(target, key, receiver) {
        if (key === 'AUTH_SECRET') secretReads += 1
        return Reflect.get(target, key, receiver)
      },
    })
    const tokens = (await encodeWorkspaceEventCursorPage(
      workspaceId,
      sequences,
      counted,
      1_800_000_000_000
    )) as string[]
    expect(secretReads).toBe(1)
    expect(new Set(tokens).size).toBe(sequences.length)
    const decoded = await Promise.all(
      tokens.map((token) => decodeWorkspaceEventCursor(token, workspaceId, environment))
    )
    expect(decoded).toEqual(
      sequences.map((sequence) => ({ ok: true, cursor: { workspaceId, sequence } }))
    )
    // A token does not verify for a neighbour's sequence: each signature is over its own payload.
    const [payload] = tokens[0]!.split('.') as [string]
    const [, otherSignature] = tokens[1]!.split('.') as [string, string]
    expect(
      await decodeWorkspaceEventCursor(`${payload}.${otherSignature}`, workspaceId, environment)
    ).toEqual({ ok: false, reason: 'malformed' })
  })

  test('round-trips a sequence for its own workspace', async () => {
    const token = await encodeWorkspaceEventCursor({ sequence: 42, workspaceId }, environment)
    expect(token).not.toBeNull()

    const decoded = await decodeWorkspaceEventCursor(token!, workspaceId, environment)
    expect(decoded).toEqual({ ok: true, cursor: { sequence: 42, workspaceId } })
  })

  test('does not expose the raw sequence as the token', async () => {
    const token = await encodeWorkspaceEventCursor({ sequence: 42, workspaceId }, environment)
    // The payload is base64url, so the sequence and its delimiters are not
    // readable text. Asserting on the bare digits would be a coin toss: the
    // signature half is random enough to contain "42" on its own.
    expect(token).not.toContain(':42:')
    expect(token).not.toContain(`42:${workspaceId}`)
    expect(token).not.toContain(workspaceId)
  })

  test('refuses a cursor bound to another workspace', async () => {
    const token = await encodeWorkspaceEventCursor({ sequence: 7, workspaceId }, environment)
    expect(await decodeWorkspaceEventCursor(token!, otherWorkspaceId, environment)).toEqual({
      ok: false,
      reason: 'foreign-workspace',
    })
  })

  test('refuses a tampered or foreign-signed cursor', async () => {
    const token = await encodeWorkspaceEventCursor({ sequence: 7, workspaceId }, environment)
    const [payload, signature] = token!.split('.')
    expect(
      await decodeWorkspaceEventCursor(`${payload}.${signature}x`, workspaceId, environment)
    ).toEqual({ ok: false, reason: 'malformed' })
    // Signed with a different deployment secret: not ours.
    const foreign = await encodeWorkspaceEventCursor(
      { sequence: 7, workspaceId },
      {
        AUTH_SECRET: 'b'.repeat(48),
      }
    )
    expect(await decodeWorkspaceEventCursor(foreign!, workspaceId, environment)).toEqual({
      ok: false,
      reason: 'malformed',
    })
    expect(await decodeWorkspaceEventCursor('not-a-cursor', workspaceId, environment)).toEqual({
      ok: false,
      reason: 'malformed',
    })
  })

  test('verifies the signature bytes, not a lookalike encoding or another payload', async () => {
    const token = await encodeWorkspaceEventCursor({ sequence: 7, workspaceId }, environment)
    const other = await encodeWorkspaceEventCursor({ sequence: 8, workspaceId }, environment)
    const [payload, signature] = token!.split('.') as [string, string]
    const [otherPayload] = other!.split('.') as [string]
    // A same-length signature with one byte flipped.
    const flipped = Buffer.from(signature, 'base64url')
    flipped[0]! ^= 1
    for (const forged of [
      `${payload}.${flipped.toString('base64url')}`,
      // A valid signature presented over a different payload.
      `${otherPayload}.${signature}`,
      // Padding is not part of the canonical encoding.
      `${payload}.${signature}=`,
      // Truncated and extended signature bytes are refused without throwing.
      `${payload}.${signature.slice(0, -1)}`,
      `${payload}.${signature}A`,
    ])
      expect(await decodeWorkspaceEventCursor(forged, workspaceId, environment)).toEqual({
        ok: false,
        reason: 'malformed',
      })
    // The cached key still verifies the genuine cursor after the refusals.
    expect(await decodeWorkspaceEventCursor(token!, workspaceId, environment)).toEqual({
      ok: true,
      cursor: { sequence: 7, workspaceId },
    })
  })

  test('expires rather than trusting an old cursor forever', async () => {
    const issuedAt = 1_000_000
    const token = await encodeWorkspaceEventCursor(
      { sequence: 5, workspaceId },
      environment,
      issuedAt
    )
    expect(
      await decodeWorkspaceEventCursor(
        token!,
        workspaceId,
        environment,
        issuedAt + EVENT_CURSOR_LIFETIME_MS + 1
      )
    ).toEqual({ ok: false, reason: 'expired' })
  })

  test('fails closed when the deployment has no signing secret', async () => {
    expect(await encodeWorkspaceEventCursor({ sequence: 1, workspaceId }, {})).toBeNull()
    expect(await decodeWorkspaceEventCursor('v1.abc.def', workspaceId, {})).toEqual({
      ok: false,
      reason: 'unavailable',
    })
  })
})

describe('workspace event stream protocol', () => {
  const event = {
    aggregateId: 'cccccccc-3333-4333-8333-333333333333',
    aggregateType: 'message',
    actor: { id: 'user-1', kind: 'user' as const },
    correlationId: null,
    eventId: 'dddddddd-4444-4444-8444-444444444444',
    eventType: 'message.created',
    occurredAt: new Date('2026-09-12T00:00:00.000Z'),
    payload: { messageId: 'cccccccc-3333-4333-8333-333333333333' },
    schemaVersion: 1,
    workspaceSequence: 9,
  }

  test('frames carry the opaque cursor as the SSE id, never the sequence', () => {
    const frame = eventFrame(event, 'opaque-cursor-value')
    expect(frame).toContain('id: opaque-cursor-value\n')
    expect(frame).toContain('event: workspace.event\n')
    const data = JSON.parse(frame.split('data: ')[1]!.split('\n')[0]!) as Record<string, unknown>
    expect(data.workspaceSequence).toBe(9)
    expect(data.schemaVersion).toBe(1)
    expect(data.occurredAt).toBe('2026-09-12T00:00:00.000Z')
    // Only cloud-safe fields travel: the payload came from the redacted log.
    expect(Object.keys(data).toSorted()).toEqual([
      'actor',
      'aggregateId',
      'aggregateType',
      'eventId',
      'eventType',
      'occurredAt',
      'payload',
      'schemaVersion',
      'workspaceSequence',
    ])
  })

  test('server enforces the complete frame budget without truncation', () => {
    const baseline = eventFrame(event, 'cursor')
    const padding = MAX_WORKSPACE_EVENT_FRAME_LENGTH - baseline.length
    const atLimit = { ...event, aggregateId: event.aggregateId + 'x'.repeat(padding) }
    expect(eventFrame(atLimit, 'cursor').length).toBe(MAX_WORKSPACE_EVENT_FRAME_LENGTH)
    expect(() =>
      eventFrame({ ...atLimit, aggregateId: atLimit.aggregateId + 'x' }, 'cursor')
    ).toThrow('workspace event frame exceeds wire budget')
    const maximalPayloadEvent = {
      ...event,
      aggregateId: 'x'.repeat(8000),
      payload: { messageId: 'x'.repeat(8000) },
    }
    expect(eventFrame(maximalPayloadEvent, 'cursor').length).toBeLessThan(
      MAX_WORKSPACE_EVENT_FRAME_LENGTH
    )
  })

  test('a withheld event carries only its sequence and cursor', () => {
    const frame = withheldFrame(9, 'opaque-cursor-value')
    expect(frame).toBe(
      'id: opaque-cursor-value\nevent: workspace.withheld\ndata: {"workspaceSequence":9}\n\n'
    )
    expect(deliveryFrame({ kind: 'withheld', workspaceSequence: 9 }, 'opaque-cursor-value')).toBe(
      frame
    )
    // Nothing of the hidden event — ids, type, actor, payload — reaches the wire.
    for (const value of [event.eventId, event.aggregateId, event.eventType, 'user-1'])
      expect(frame).not.toContain(value)
  })

  test("a fresh subscriber's position carries only the head sequence and its cursor", () => {
    expect(positionFrame(12, 'opaque-cursor')).toBe(
      'id: opaque-cursor\nevent: workspace.position\ndata: {"workspaceSequence":12}\n\n'
    )
  })

  test('audience resync reveals only sequence and the opaque replay cursor', () => {
    expect(deliveryFrame({ kind: 'audience_changed', workspaceSequence: 9 }, 'opaque-cursor')).toBe(
      'id: opaque-cursor\nevent: workspace.audience_changed\ndata: {"workspaceSequence":9}\n\n'
    )
  })

  test('delivered and redacted events use the normal event frame', () => {
    expect(deliveryFrame({ event, kind: 'deliver' }, 'c1')).toBe(eventFrame(event, 'c1'))
    const redacted = {
      ...event,
      actor: null,
      aggregateId: null,
      correlationId: null,
      eventType: 'project.visibility_changed',
      payload: {},
    }
    const frame = deliveryFrame({ event: redacted, kind: 'redacted' }, 'c1')
    const data = JSON.parse(frame.split('data: ')[1]!.split('\n')[0]!) as Record<string, unknown>
    expect(data).toMatchObject({ actor: null, aggregateId: null, payload: {} })
  })

  test('heartbeat, resync, and draining frames are explicit', () => {
    expect(heartbeatFrame()).toBe(': heartbeat\n\n')
    expect(resyncFrame('cursor-behind-retained-window', 'c1')).toContain('event: resync_required')
    expect(resyncFrame('cursor-behind-retained-window', 'c1')).toContain(
      'cursor-behind-retained-window'
    )
    expect(drainingFrame()).toContain('event: stream_unavailable')
    expect(drainingFrame()).toContain('draining')
  })

  test('replay decisions never hand out an unprovable range', () => {
    const window = { earliest: 5, latest: 20 }

    // Fresh subscriber: current state plus live events, not the whole history.
    expect(decideReplay(null, window)).toEqual({ mode: 'live-from-head', from: 20 })
    // Inside the retained window: replay everything after the cursor.
    expect(decideReplay(12, window)).toEqual({ mode: 'replay', from: 12 })
    expect(decideReplay(4, window)).toEqual({ mode: 'replay', from: 4 })
    // Behind the retained window, or ahead of the head: resync, not a gap.
    expect(decideReplay(3, window)).toEqual({
      mode: 'resync',
      reason: 'cursor-behind-retained-window',
    })
    expect(decideReplay(21, window)).toEqual({ mode: 'resync', reason: 'cursor-ahead-of-head' })
    // An empty log is not a reason to refuse a fresh subscriber.
    expect(decideReplay(null, { earliest: null, latest: 0 })).toEqual({
      mode: 'live-from-head',
      from: 0,
    })
    expect(decideReplay(0, { earliest: null, latest: 0 })).toEqual({ mode: 'replay', from: 0 })
  })

  test('revalidation ends the stream when the session or the membership is gone', () => {
    const allowed = { allowed: true }
    const denied = { allowed: false }
    const principal = { principalId: 'user-1' }

    // Still the same subscriber with the same permission: keep delivering.
    expect(revalidationOutcome(principal, 'user-1', allowed)).toEqual({ state: 'allowed' })
    // A revoked session or device: the subscriber no longer resolves, so the
    // stream ends with a reason the client can act on.
    expect(revalidationOutcome(null, 'user-1', allowed)).toEqual({
      state: 'terminate',
      reason: 'session-revoked',
    })
    // Resolving to a different principal is equally a revoked session.
    expect(revalidationOutcome({ principalId: 'user-2' }, 'user-1', allowed)).toEqual({
      state: 'terminate',
      reason: 'session-revoked',
    })
    // A removed membership ends the stream even though the session is alive.
    expect(revalidationOutcome(principal, 'user-1', denied)).toEqual({
      state: 'terminate',
      reason: 'membership-revoked',
    })
  })

  test('an ending stream names why it is ending', () => {
    expect(drainingFrame()).toContain('"reason":"draining"')
    expect(drainingFrame('membership-revoked')).toContain('"reason":"membership-revoked"')
    expect(drainingFrame('session-revoked')).toContain('"reason":"session-revoked"')
  })

  test('bounds concurrent streams per workspace and releases them', () => {
    const connections = new StreamConnections()
    for (let index = 0; index < STREAM_CONNECTION_LIMIT; index += 1) {
      expect(connections.acquire(workspaceId)).toBe(true)
    }
    expect(connections.acquire(workspaceId)).toBe(false)
    // Another workspace is unaffected.
    expect(connections.acquire(otherWorkspaceId)).toBe(true)

    connections.release(workspaceId)
    expect(connections.open(workspaceId)).toBe(STREAM_CONNECTION_LIMIT - 1)
    expect(connections.acquire(workspaceId)).toBe(true)
    for (let index = 0; index < STREAM_CONNECTION_LIMIT + 2; index += 1) {
      connections.release(workspaceId)
    }
    expect(connections.open(workspaceId)).toBe(0)
  })
})

describe('idle poll backoff', () => {
  test('an active stream polls at the base interval', () => {
    for (let empty = 0; empty < STREAM_IDLE_POLLS_PER_STEP; empty += 1) {
      expect(idlePollDelay(empty)).toBe(STREAM_POLL_MS)
    }
  })

  test('each run of empty polls adds one base interval, up to the ceiling', () => {
    expect(idlePollDelay(STREAM_IDLE_POLLS_PER_STEP)).toBe(2 * STREAM_POLL_MS)
    expect(idlePollDelay(3 * STREAM_IDLE_POLLS_PER_STEP)).toBe(4 * STREAM_POLL_MS)
    const stepsToCeiling = STREAM_IDLE_POLL_MAX_MS / STREAM_POLL_MS - 1
    expect(idlePollDelay((stepsToCeiling - 1) * STREAM_IDLE_POLLS_PER_STEP)).toBeLessThan(
      STREAM_IDLE_POLL_MAX_MS
    )
    expect(idlePollDelay(stepsToCeiling * STREAM_IDLE_POLLS_PER_STEP)).toBe(STREAM_IDLE_POLL_MAX_MS)
    expect(idlePollDelay(10_000)).toBe(STREAM_IDLE_POLL_MAX_MS)
  })

  test('never faster than the base, never slower than the ceiling', () => {
    expect(idlePollDelay(-3)).toBe(STREAM_POLL_MS)
    for (let empty = 0; empty < 200; empty += 1) {
      const delay = idlePollDelay(empty)
      expect(delay).toBeGreaterThanOrEqual(STREAM_POLL_MS)
      expect(delay).toBeLessThanOrEqual(STREAM_IDLE_POLL_MAX_MS)
    }
  })

  test('a ceiling below the base is ignored rather than speeding the stream up', () => {
    expect(idlePollDelay(100, 1_000, 200, 5)).toBe(1_000)
  })

  test('the delay is non-decreasing while idle', () => {
    let previous = 0
    for (let empty = 0; empty < 100; empty += 1) {
      const delay = idlePollDelay(empty)
      expect(delay).toBeGreaterThanOrEqual(previous)
      previous = delay
    }
  })
})
