// Links into one remote Dev session's sheet, and the alerts that carry them (adea#407).
import { describe, expect, test } from 'bun:test'

import {
  parseRemoteDevTarget,
  remoteDevAlerts,
  remoteDevSessionHref,
  remoteDevTargetOf,
} from '../src/lib/remote-dev-link'

const target = {
  workspaceId: '22222222-2222-4222-8222-222222222222',
  machineId: 'account:33333333-3333-4333-8333-333333333333',
  sessionId: 'session-1',
}

const query = (extra: Record<string, string>) =>
  `?${new URLSearchParams({ workspace: target.workspaceId, machine: target.machineId, session: target.sessionId, ...extra }).toString()}`

const read = (sessionId: string, need?: string) => ({
  workspaceId: target.workspaceId,
  machineId: target.machineId,
  machineName: 'Studio',
  sessionId,
  title: `Fix ${sessionId}`,
  ...(need ? { need } : {}),
})

describe('a link to a session’s sheet', () => {
  test('is a page under its machine, read back strictly', () => {
    const href = remoteDevSessionHref(target)
    const [, section, workspaceId, deviceId, sessionId] = href.split('/').map(decodeURIComponent)
    expect(section).toBe('machines')
    const params = { workspaceId: workspaceId!, deviceId: deviceId!, sessionId: sessionId! }
    expect(remoteDevTargetOf(params)).toEqual(target)
    expect(remoteDevTargetOf({ ...params, workspaceId: 'x' })).toBeUndefined()
    expect(remoteDevTargetOf({ ...params, deviceId: 'ssh:studio' })).toBeUndefined()
    expect(remoteDevTargetOf({ ...params, sessionId: 'has space' })).toBeUndefined()
  })

  test('an older link still names its session', () => {
    expect(parseRemoteDevTarget(query({}))).toEqual(target)
  })

  test('anything else in the query opens nothing', () => {
    expect(parseRemoteDevTarget('')).toBeUndefined()
    expect(parseRemoteDevTarget(query({ extra: '1' }))).toBeUndefined()
    expect(parseRemoteDevTarget(query({ workspace: 'not-a-uuid' }))).toBeUndefined()
    expect(parseRemoteDevTarget(query({ machine: 'ssh:studio' }))).toBeUndefined()
    expect(parseRemoteDevTarget(query({ session: 'has space' }))).toBeUndefined()
    expect(parseRemoteDevTarget(query({ session: 'x'.repeat(257) }))).toBeUndefined()
    expect(parseRemoteDevTarget(`${query({})}&session=other`)).toBeUndefined()
  })
})

describe('alerts', () => {
  test('the first read only remembers what already waits', () => {
    const first = remoteDevAlerts(undefined, [read('a', 'permission')])
    expect(first.alerts).toEqual([])
    expect(first.seen.size).toBe(1)
  })

  test('a session that starts waiting is told once, with its link and no agent words', () => {
    const first = remoteDevAlerts(undefined, [read('a', 'permission'), read('b')])
    const second = remoteDevAlerts(first.seen, [read('a', 'permission'), read('b', 'question')])
    expect(second.alerts).toEqual([
      {
        target: { ...target, sessionId: 'b' },
        tag: `adea-dev-${target.machineId}-b`,
        title: 'ADEA',
        body: 'Fix b on Studio needs you',
      },
    ])
    expect(
      remoteDevAlerts(second.seen, [read('a', 'permission'), read('b', 'question')]).alerts
    ).toEqual([])
    // Waiting again after it was answered is a new alert.
    const answered = remoteDevAlerts(second.seen, [read('a', 'permission'), read('b')])
    expect(
      remoteDevAlerts(answered.seen, [read('a', 'permission'), read('b', 'question')]).alerts
    ).toHaveLength(1)
  })

  test('a long title is cut, so the alert still says where and that it needs you', () => {
    const waiting = { ...read('a', 'question'), title: `Fix the ${'very '.repeat(60)}long one` }
    const [alert] = remoteDevAlerts(new Set(), [waiting]).alerts
    expect(alert!.body.length).toBeLessThan(100)
    expect(alert!.body).toStartWith('Fix the very')
    expect(alert!.body).toEndWith('… on Studio needs you')
  })
})
