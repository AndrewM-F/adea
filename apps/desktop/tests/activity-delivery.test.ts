import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  now: () => number
}) {
  return createActivityDelivery({
    ledger: input.ledger,
    destinations: () => [input.target],
    preferences: () => ({ ...defaultNotificationPreferences, ...input.preferences }),
    scopes: () => input.scopes ?? [SCOPE],
    foreground: () => input.foreground ?? false,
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
    expect(sink.deliver(event())[0]).toMatchObject({ status: 'failed', reason: 'transport_failed' })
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
    expect(ledger.get(event().id, 'native')).toMatchObject({ status: 'quiet', reason: 'opted_out' })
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
})
