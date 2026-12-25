import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { ActivityEvent } from '@adea-ai/dev-view/chat/notifications'
import {
  defaultNotificationPreferences,
  type NotificationPreferenceValues,
} from '@adea-ai/types/notification-preferences'

import {
  createActivityDelivery,
  harnessRunActivityEvent,
  runtimeScopeKey,
  type ActivityDestination,
  type ActivityDestinationState,
  type ActivityNotification,
} from '../shell/src/notifications/activity-delivery'
import { chimesWithoutNotification } from '../shell/src/notifications/completion-sound'
import { openActivityLedger, type ActivityLedger } from '../shell/src/notifications/activity-ledger'
import { createNativeActivityDestination } from '../shell/src/notifications/native-activity-destination'

const SCOPE = 'local:workspace-1'
const dirs: string[] = []
const ledgers: ActivityLedger[] = []

afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function ledgerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-activity-'))
  dirs.push(dir)
  return join(dir, 'activity-deliveries.sqlite')
}

function open(path: string, now: () => number): ActivityLedger {
  const ledger = openActivityLedger(path, now)
  ledgers.push(ledger)
  return ledger
}

function destination(
  options: { state?: ActivityDestinationState; accept?: () => boolean } = {}
): ActivityDestination & { sent: ActivityNotification[] } {
  const sent: ActivityNotification[] = []
  const state = options.state ?? 'ready'
  return {
    id: 'native',
    sent,
    state: () => state,
    send(notification) {
      if (options.accept && !options.accept()) return false
      sent.push(notification)
      return true
    },
  }
}

const event = (overrides: Partial<ActivityEvent> = {}): ActivityEvent => ({
  id: 'lead-child:intent-1:dlg-1',
  kind: 'ready_for_review',
  source: 'agent',
  scopeKey: SCOPE,
  agentId: 'agent-1',
  link: { workspaceId: 'workspace-1', channelId: 'channel-1', messageId: 'message-1' },
  ...overrides,
})

function delivery(input: {
  ledger: ActivityLedger
  target: ActivityDestination
  preferences?: Partial<NotificationPreferenceValues>
  scopes?: readonly string[]
  foreground?: boolean
  attended?: () => boolean
  now: () => number
}) {
  return createActivityDelivery({
    ledger: input.ledger,
    destinations: () => [input.target],
    preferences: () => ({ ...defaultNotificationPreferences, ...input.preferences }),
    scopes: () => input.scopes ?? [SCOPE],
    foreground: () => input.foreground ?? false,
    ...(input.attended ? { attended: input.attended } : {}),
    now: input.now,
    timeZone: () => 'UTC',
  })
}

// 15:00 UTC: outside the quiet hours below.
const DAY = Date.parse('2026-07-01T15:00:00Z')

describe('replay without duplicate notifications', () => {
  test('the same event after a reconnect, a restart and from a second client notifies once', () => {
    const path = ledgerPath()
    const target = destination()
    const first = delivery({ ledger: open(path, () => DAY), target, now: () => DAY })
    expect(first.deliver(event())).toEqual([
      { destination: 'native', status: 'sent', reason: 'meaningful_change' },
    ])
    // Reconnect: the same fact is observed again.
    expect(first.deliver(event())[0]?.reason).toBe('replay')
    // Restart: a new ledger on the same file.
    const restarted = delivery({ ledger: open(path, () => DAY), target, now: () => DAY })
    expect(restarted.deliver(event())[0]?.reason).toBe('replay')
    // A second client on this computer racing the first.
    const second = delivery({ ledger: open(path, () => DAY), target, now: () => DAY })
    expect(second.deliver(event())[0]?.status).toBe('sent')
    expect(target.sent).toHaveLength(1)
  })

  test('a quiet result replayed stays quiet and history still explains it', () => {
    const ledger = open(ledgerPath(), () => DAY)
    const target = destination()
    const sink = delivery({ ledger, target, now: () => DAY })
    sink.deliver(event({ id: 'check:1', kind: 'check_quiet', source: 'automation' }))
    sink.deliver(event({ id: 'check:1', kind: 'check_quiet', source: 'automation' }))
    expect(target.sent).toHaveLength(0)
    expect(ledger.history(SCOPE)).toMatchObject([
      { eventId: 'check:1', status: 'quiet', reason: 'quiet_check' },
    ])
  })

  test('a transport failure stays failed: a replay never turns it into a receipt', () => {
    const ledger = open(ledgerPath(), () => DAY)
    let up = false
    const target = destination({ accept: () => up })
    const sink = delivery({ ledger, target, now: () => DAY })
    expect(sink.deliver(event())[0]).toMatchObject({
      status: 'failed',
      reason: 'transport_failed',
    })
    up = true
    expect(sink.deliver(event())[0]).toMatchObject({ status: 'failed', reason: 'replay' })
    expect(ledger.get(event().id, 'native')?.status).toBe('failed')
    expect(ledger.settle(event().id, 'native', 'sent')).toBe(false)
    expect(target.sent).toHaveLength(0)
  })

  test('a harness run transition seen twice is one event', () => {
    const scope = runtimeScopeKey({ accountId: 'account-1', workspaceId: 'workspace-1' })
    const intent = {
      id: 'run-1:4:awaiting_input',
      kind: 'awaiting_input' as const,
      runtimeSessionId: 's',
    }
    const ledger = open(ledgerPath(), () => DAY)
    const target = destination()
    const sink = delivery({ ledger, target, scopes: [scope], now: () => DAY })
    sink.deliver(harnessRunActivityEvent(intent, scope))
    sink.deliver(harnessRunActivityEvent(intent, scope))
    expect(target.sent).toHaveLength(1)
  })
})

describe('destinations and accounts', () => {
  test('a muted or revoked destination is never sent to; history keeps why', () => {
    for (const state of ['muted', 'revoked'] as const) {
      const ledger = open(ledgerPath(), () => DAY)
      const target = destination({ state })
      const [outcome] = delivery({ ledger, target, now: () => DAY }).deliver(event())
      expect(outcome).toEqual({
        destination: 'native',
        status: 'quiet',
        reason: state === 'muted' ? 'muted_destination' : 'revoked_destination',
      })
      expect(target.sent).toHaveLength(0)
    }
  })

  test("another account's event is neither sent nor recorded", () => {
    const ledger = open(ledgerPath(), () => DAY)
    const target = destination()
    const sink = delivery({ ledger, target, scopes: [SCOPE], now: () => DAY })
    expect(sink.deliver(event({ scopeKey: 'local:workspace-other' }))).toEqual([])
    expect(target.sent).toHaveLength(0)
    expect(ledger.history('local:workspace-other')).toEqual([])
  })
})

describe('foreground duplicate suppression', () => {
  test('in front, the update is history only, and coming back later does not replay it', () => {
    const ledger = open(ledgerPath(), () => DAY)
    const target = destination()
    const front = delivery({ ledger, target, foreground: true, now: () => DAY })
    expect(front.deliver(event({ kind: 'awaiting_approval' }))[0]).toMatchObject({
      status: 'quiet',
      reason: 'foreground',
    })
    const back = delivery({ ledger, target, foreground: false, now: () => DAY })
    expect(back.deliver(event({ kind: 'awaiting_approval' }))[0]?.reason).toBe('replay')
    expect(target.sent).toHaveLength(0)
  })
})

describe('quiet hours and coalescing', () => {
  const quietHours = { enabled: true, from: '22:00', to: '07:00', timeZone: 'America/New_York' }

  test('updates in quiet hours wait and arrive as one summary after them; approvals do not wait', () => {
    let now = Date.parse('2026-07-01T03:00:00Z') // 23:00 in New York
    const ledger = open(ledgerPath(), () => now)
    const target = destination()
    const sink = delivery({ ledger, target, preferences: { quietHours }, now: () => now })
    sink.deliver(event({ id: 'a' }))
    sink.deliver(event({ id: 'b', kind: 'failed' }))
    expect(target.sent).toHaveLength(0)
    sink.deliver(event({ id: 'c', kind: 'awaiting_approval' }))
    expect(target.sent.map((sent) => sent.body)).toEqual(['A task needs your approval.'])
    // Still quiet: nothing flushes.
    expect(sink.flush()).toBe(0)
    now = Date.parse('2026-07-01T12:00:00Z') // 08:00 in New York
    expect(sink.flush()).toBe(1)
    expect(target.sent.at(-1)?.body).toBe('You have updates from while you were away.')
    expect(ledger.get('a', 'native')).toMatchObject({ status: 'sent', reason: 'summary' })
    expect(sink.flush()).toBe(0)
  })

  test('a burst is bounded: past the limit one summary follows the window', () => {
    let now = DAY
    const ledger = open(ledgerPath(), () => now)
    const target = destination()
    const sink = delivery({ ledger, target, now: () => now })
    for (const id of ['1', '2', '3', '4', '5']) sink.deliver(event({ id }))
    expect(target.sent).toHaveLength(3)
    expect(ledger.get('4', 'native')?.reason).toBe('coalesced')
    now += 11 * 60_000
    sink.flush()
    expect(target.sent).toHaveLength(4)
    expect(ledger.get('5', 'native')?.status).toBe('sent')
  })

  test('a summary of many updates is one notification: the next update is not held back', () => {
    let now = Date.parse('2026-07-01T03:00:00Z') // 23:00 in New York
    // Each row settles a moment after the last, as on a real clock.
    const ledger = open(ledgerPath(), () => now++)
    const target = destination()
    const sink = delivery({ ledger, target, preferences: { quietHours }, now: () => now })
    for (const id of ['a', 'b', 'c', 'd']) sink.deliver(event({ id }))
    now = Date.parse('2026-07-01T12:00:00Z') // 08:00 in New York
    expect(sink.flush()).toBe(1)
    now += 60_000
    expect(sink.deliver(event({ id: 'e', kind: 'failed' }))[0]?.status).toBe('sent')
    expect(target.sent).toHaveLength(2)
  })

  test('updates that waited are not announced to someone already back in ADEA', () => {
    let now = DAY
    let attended = false
    const ledger = open(ledgerPath(), () => now)
    const target = destination()
    const sink = delivery({ ledger, target, attended: () => attended, now: () => now })
    for (const id of ['1', '2', '3', '4', '5']) sink.deliver(event({ id }))
    now += 11 * 60_000
    attended = true
    expect(sink.flush()).toBe(0)
    expect(ledger.get('5', 'native')).toMatchObject({ status: 'quiet', reason: 'foreground' })
    // Leaving again does not bring them back.
    attended = false
    expect(sink.flush()).toBe(0)
    expect(target.sent).toHaveLength(3)
  })

  test('updates seen in ADEA during quiet hours are not announced after them', () => {
    let now = Date.parse('2026-07-01T03:00:00Z') // 23:00 in New York
    let attended = false
    const ledger = open(ledgerPath(), () => now)
    const target = destination()
    const sink = delivery({
      ledger,
      target,
      preferences: { quietHours },
      attended: () => attended,
      now: () => now,
    })
    sink.deliver(event({ id: 'seen' }))
    now += 30 * 60_000
    attended = true
    sink.flush()
    attended = false
    now += 60_000
    sink.deliver(event({ id: 'later' }))
    now = Date.parse('2026-07-01T12:00:00Z') // 08:00 in New York
    expect(sink.flush()).toBe(1)
    expect(ledger.get('seen', 'native')).toMatchObject({ status: 'quiet', reason: 'foreground' })
    expect(target.sent.map((sent) => sent.body)).toEqual(['A task is ready for review.'])
  })

  test('one waiting conversation run keeps its own words', () => {
    let now = Date.parse('2026-07-01T03:00:00Z')
    const scope = runtimeScopeKey({ accountId: 'account-1', workspaceId: 'workspace-1' })
    const target = destination()
    const sink = delivery({
      ledger: open(ledgerPath(), () => now),
      target,
      preferences: { quietHours },
      scopes: [scope],
      now: () => now,
    })
    sink.deliver(
      harnessRunActivityEvent(
        { id: 'run-1:4:completed', kind: 'completed', runtimeSessionId: 's' },
        scope
      )
    )
    now = Date.parse('2026-07-01T12:00:00Z')
    sink.flush()
    expect(target.sent.map((sent) => sent.body)).toEqual(['A conversation finished.'])
  })

  test('a kind turned off while its update waited is not sent', () => {
    let now = DAY
    let notifyFinished = true
    const ledger = open(ledgerPath(), () => now)
    const target = destination()
    const sink = createActivityDelivery({
      ledger,
      destinations: () => [target],
      preferences: () => ({ ...defaultNotificationPreferences, notifyFinished }),
      scopes: () => [SCOPE],
      foreground: () => false,
      now: () => now,
      timeZone: () => 'UTC',
    })
    for (const id of ['1', '2', '3', '4']) sink.deliver(event({ id }))
    sink.deliver(event({ id: '5', kind: 'failed' }))
    expect(target.sent).toHaveLength(3)
    notifyFinished = false
    now += 11 * 60_000
    sink.flush()
    expect(target.sent.slice(3).map((sent) => sent.body)).toEqual(['A task hit an error.'])
    expect(ledger.get('4', 'native')).toMatchObject({ status: 'quiet', reason: 'opted_out' })
  })
})

describe('a destination with its own choices', () => {
  const phones = () => ({ ...destination(), id: 'phones', ownChoices: true }) as const

  test("follows neither this computer's switches, its quiet hours nor its bound", () => {
    const night = Date.parse('2026-07-01T03:00:00Z')
    const target = phones()
    const { deliver } = delivery({
      ledger: open(ledgerPath(), () => night),
      target,
      now: () => night,
      preferences: {
        notifyFinished: false,
        notifyErrors: false,
        quietHours: { enabled: true, from: '22:00', to: '07:00', timeZone: 'UTC' },
      },
    })
    for (const id of ['a', 'b', 'c', 'd']) deliver(event({ id, kind: 'failed' }))
    deliver(event({ id: 'e' }))
    expect(target.sent.map(({ event: sent }) => sent?.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  test("still follows an agent's own switches, and what is on screen", () => {
    const target = phones()
    const input = { ledger: open(ledgerPath(), () => DAY), target, now: () => DAY }
    const off = {
      needsDecision: true,
      readyForReview: false,
      finished: true,
      automationFinding: true,
    }
    delivery({ ...input, preferences: { agentNotifications: { 'agent-1': off } } }).deliver(event())
    delivery({ ...input, foreground: true }).deliver(event({ id: 'seen', agentId: 'agent-2' }))
    expect(target.sent).toEqual([])
  })
})

describe('the completion chime without a notification', () => {
  const scope = runtimeScopeKey({ accountId: 'account-1', workspaceId: 'workspace-1' })
  const quietHours = { enabled: true, from: '22:00', to: '07:00', timeZone: 'America/New_York' }
  const finish = (at: number, { replay = false, muted = false } = {}) => {
    const preferences = { ...defaultNotificationPreferences, notifyFinished: muted, quietHours }
    const sink = delivery({
      ledger: open(ledgerPath(), () => at),
      target: destination(muted ? { state: 'muted' } : {}),
      preferences,
      scopes: [scope],
      now: () => at,
    })
    const intent = { id: 'run-1:4:completed', kind: 'completed' as const, runtimeSessionId: 's' }
    if (replay) sink.deliver(harnessRunActivityEvent(intent, scope))
    const outcomes = sink.deliver(harnessRunActivityEvent(intent, scope))
    return chimesWithoutNotification(intent.kind, outcomes, quietHours, new Date(at))
  }

  test('plays by day, once', () => {
    expect(finish(DAY)).toBe(true)
    expect(finish(DAY, { replay: true })).toBe(false)
    expect(finish(DAY, { muted: true })).toBe(true)
  })

  test('stays silent in quiet hours', () => {
    const night = Date.parse('2026-07-01T03:00:00Z') // 23:00 in New York
    expect(finish(night)).toBe(false)
    expect(finish(night, { muted: true })).toBe(false)
  })
})

describe('a record that refuses writes', () => {
  /** What a full disk does: reads work, every insert and update fails. */
  function refuseWrites(path: string) {
    const db = new Database(path)
    for (const change of ['INSERT', 'UPDATE'])
      db.exec(`CREATE TRIGGER refuse_${change} BEFORE ${change} ON activity_deliveries
        BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END`)
    db.close()
  }

  test('an update is still sent, once', () => {
    const path = ledgerPath()
    const target = destination()
    const sink = delivery({ ledger: open(path, () => DAY), target, now: () => DAY })
    refuseWrites(path)
    const approval = event({ kind: 'awaiting_approval' })
    expect(sink.deliver(approval)[0]?.status).toBe('sent')
    expect(sink.deliver(approval)[0]?.reason).toBe('replay')
    expect(target.sent).toHaveLength(1)
  })

  test('a summary that cannot be recorded is not repeated', () => {
    let now = DAY
    const path = ledgerPath()
    const target = destination()
    const sink = delivery({ ledger: open(path, () => now), target, now: () => now })
    for (const id of ['1', '2', '3', '4']) sink.deliver(event({ id }))
    refuseWrites(path)
    sink.deliver(event({ id: '5' }))
    now += 11 * 60_000
    expect(sink.flush()).toBe(1)
    now += 11 * 60_000
    expect(sink.flush()).toBe(0)
    expect(target.sent).toHaveLength(4)
  })
})

test('a row left by a crash between recording and sending is pruned; a waiting one is kept', () => {
  let now = DAY
  const ledger = open(ledgerPath(), () => now)
  const row = {
    destination: 'native',
    scopeKey: SCOPE,
    kind: 'failed' as const,
    agentId: null,
    reason: 'meaningful_change' as const,
    link: {},
  }
  ledger.claim({ ...row, eventId: 'crashed', status: 'actionable' })
  ledger.claim({ ...row, eventId: 'waiting', status: 'deferred' })
  now += 31 * 24 * 60 * 60_000
  expect(ledger.prune(now - 30 * 24 * 60 * 60_000)).toBe(1)
  expect(ledger.get('crashed', 'native')).toBeUndefined()
  expect(ledger.get('waiting', 'native')?.status).toBe('deferred')
})

describe('a damaged record', () => {
  for (const [name, damage] of [
    ['is not a database', () => Buffer.from('not a database, just text\n'.repeat(400))],
    [
      'has damaged pages',
      (bytes: Buffer) => {
        bytes.fill(0xff, 4096 * 2)
        return bytes
      },
    ],
  ] as const)
    test(`that ${name} is set aside, so updates still arrive once`, () => {
      const path = ledgerPath()
      const target = destination()
      const before = openActivityLedger(path, () => DAY)
      const first = delivery({ ledger: before, target, now: () => DAY })
      for (let index = 0; index < 60; index++)
        first.deliver(event({ id: `old:${index}`, kind: 'awaiting_approval' }))
      before.close()
      writeFileSync(path, damage(readFileSync(path)))
      target.sent.length = 0

      const restarted = delivery({ ledger: open(path, () => DAY), target, now: () => DAY })
      expect(restarted.deliver(event({ id: 'new' }))[0]?.status).toBe('sent')
      // The new record is on disk: another start still knows the event.
      const again = delivery({ ledger: open(path, () => DAY), target, now: () => DAY })
      expect(again.deliver(event({ id: 'new' }))[0]?.reason).toBe('replay')
      expect(target.sent).toHaveLength(1)
      expect(readdirSync(dirname(path)).some((file) => file.includes('.corrupt-'))).toBe(true)
    })
})

describe('preview redaction and opt-out', () => {
  test('nothing from the task reaches the OS', () => {
    const shown: { title: string; body: string }[] = []
    const native = createNativeActivityDestination({
      api: () => ({ showNotification: (request) => shown.push(request) }),
      settings: () => ({ enabledKinds: new Set(), sound: true, completionSound: 'off' }),
      playCompletion: async () => true,
    })
    const ledger = open(ledgerPath(), () => DAY)
    delivery({ ledger, target: native, now: () => DAY }).deliver(
      event({
        link: { channelId: 'token_sk-secret-value', messageId: '/Users/example/private' },
      })
    )
    expect(shown).toEqual([{ title: 'ADEA', body: 'A task is ready for review.' }])
  })

  test('a notice carries where a click opens it, also after waiting; a summary carries none', () => {
    let now = Date.parse('2026-07-01T03:00:00Z') // 23:00 in New York
    const opens: unknown[] = []
    const native = createNativeActivityDestination({
      api: () => ({ showNotification: (_request, target) => opens.push(target) }),
      settings: () => ({ enabledKinds: new Set(), sound: true, completionSound: 'off' }),
      playCompletion: async () => true,
    })
    const sink = delivery({
      ledger: open(ledgerPath(), () => now),
      target: native,
      preferences: {
        quietHours: { enabled: true, from: '22:00', to: '07:00', timeZone: 'America/New_York' },
      },
      now: () => now,
    })
    const conversation = {
      kind: 'conversation',
      workspaceId: 'workspace-1',
      channelId: 'channel-1',
      scopeKey: SCOPE,
    }
    const wait = { id: 'run-1:2:awaiting_input', kind: 'awaiting_input' as const }
    sink.deliver(harnessRunActivityEvent({ ...wait, runtimeSessionId: 'session-1' }, SCOPE))
    expect(opens).toEqual([{ kind: 'session', runtimeSessionId: 'session-1', scopeKey: SCOPE }])
    sink.deliver(event({ id: 'a' }))
    now = Date.parse('2026-07-01T12:00:00Z') // 08:00 in New York
    sink.flush()
    expect(opens.at(-1)).toEqual(conversation)
    now = Date.parse('2026-07-02T03:00:00Z')
    for (const id of ['b', 'c']) sink.deliver(event({ id }))
    now = Date.parse('2026-07-02T12:00:00Z')
    sink.flush()
    expect(opens).toHaveLength(3)
    expect(opens.at(-1)).toBeUndefined()
  })

  test('an opted-out agent sends nothing and the record says so', () => {
    const ledger = open(ledgerPath(), () => DAY)
    const target = destination()
    delivery({
      ledger,
      target,
      preferences: {
        agentNotifications: {
          'agent-1': {
            needsDecision: true,
            readyForReview: false,
            finished: false,
            automationFinding: true,
          },
        },
      },
      now: () => DAY,
    }).deliver(event())
    expect(target.sent).toHaveLength(0)
    expect(ledger.get(event().id, 'native')).toMatchObject({
      status: 'quiet',
      reason: 'opted_out',
    })
  })

  test('a denied OS permission mutes the native destination', async () => {
    const native = createNativeActivityDestination({
      api: () => ({ showNotification: () => undefined }),
      settings: () => ({ enabledKinds: new Set(), sound: true, completionSound: 'off' }),
      playCompletion: async () => true,
      permission: async () => 'denied',
    })
    expect(native.state()).toBe('ready')
    await native.refresh()
    expect(native.state()).toBe('muted')
  })

  test('notices turned back on in the system are heard of within a minute', async () => {
    let allowed = false
    let reads = 0
    const native = createNativeActivityDestination({
      api: () => ({ showNotification: () => undefined }),
      settings: () => ({ enabledKinds: new Set(), sound: true, completionSound: 'off' }),
      playCompletion: async () => true,
      permission: async () => (reads++, allowed ? 'granted' : 'denied'),
    })
    await native.minute()
    expect(native.state()).toBe('muted')
    allowed = true
    await native.minute()
    expect(native.state()).toBe('ready')
    // While they are allowed, reading it every few minutes is enough.
    for (let minute = 2; minute < 10; minute++) await native.minute()
    expect(reads).toBe(3)
  })
})
