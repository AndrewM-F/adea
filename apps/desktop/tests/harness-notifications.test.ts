import { describe, expect, test } from 'bun:test'

import type { HarnessRun } from '../../../packages/types/src/dev-runtime'
import type { ActivityDelivery } from '../shell/src/notifications/activity-delivery'
import {
  announceAgentUpdate,
  createHeldWaits,
  heldRun,
} from '../shell/src/notifications/held-waits'
import {
  createHarnessRunNotificationPublisher,
  requestNativeChatNotification,
  type NativeNotificationRequest,
} from '../shell/src/notifications/harness-run-notifications'

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION_ID = '00000000-0000-4000-8000-000000000010'

function run(state: HarnessRun['state'], version: number): HarnessRun {
  return {
    id: '00000000-0000-4000-8000-000000000020',
    scope: SCOPE,
    runtimeSessionId: SESSION_ID,
    installationId: '00000000-0000-4000-8000-000000000030',
    agentProfile: {
      id: '00000000-0000-4000-8000-000000000040',
      version: 1,
      displayName: 'Private harness name',
      capabilityPolicyVersion: 1,
    },
    state,
    generation: 1,
    version,
  }
}

describe('native harness notification requests', () => {
  test('sends only a fixed title and body, never intent identifiers or display data', () => {
    const requests: NativeNotificationRequest[] = []
    const intent = {
      id: 'private-run-id',
      kind: 'awaiting_input' as const,
      runtimeSessionId: 'private-session-id',
      title: '/Users/private/project/token=secret',
      body: 'Prompt: do not send this',
      generation: 41,
    }

    expect(
      requestNativeChatNotification(
        { showNotification: (request) => requests.push(request) },
        intent
      )
    ).toEqual({ status: 'requested' })
    expect(requests).toEqual([{ title: 'ADEA', body: 'A conversation needs your input.' }])
  })

  test('reports missing or throwing APIs as silent typed outcomes', () => {
    const intent = {
      id: 'run',
      kind: 'completed' as const,
      runtimeSessionId: SESSION_ID,
      title: 'Private title',
      body: 'Private body',
      generation: 1,
    }

    expect(requestNativeChatNotification(undefined, intent)).toEqual({
      status: 'unavailable',
      reason: 'api_missing',
    })
    expect(
      requestNativeChatNotification(
        {
          showNotification() {
            throw new Error('native failure')
          },
        },
        intent
      )
    ).toEqual({ status: 'unavailable', reason: 'request_failed' })
  })
})

describe('canonical run-status notification publisher', () => {
  test('seeds after composition, observes only run.status, and suppresses the focused session', () => {
    let current = [run('working', 2)]
    let focused = false
    let focusedSessionId: string | undefined
    const notifications: Array<{ kind: string; runtimeSessionId: string }> = []
    const publisher = createHarnessRunNotificationPublisher({
      readRuns: () => current,
      windowFocused: () => focused,
      focusedSessionId: () => focusedSessionId,
      request: (intent) => {
        notifications.push({ kind: intent.kind, runtimeSessionId: intent.runtimeSessionId })
      },
    })

    publisher.seed()
    current = [run('awaiting_input', 3)]
    publisher.onPublishedEvent('git.statusInvalidated')
    publisher.onPublishedEvent('run.status', { kind: 'run.status' })
    expect(notifications).toEqual([])
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'git.statusInvalidated' })
    expect(notifications).toEqual([])
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    expect(notifications).toEqual([{ kind: 'awaiting_input', runtimeSessionId: SESSION_ID }])

    focused = true
    focusedSessionId = SESSION_ID
    current = [run('working', 4)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    current = [run('awaiting_approval', 5)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    expect(notifications).toHaveLength(1)

    focused = false
    focusedSessionId = undefined
    current = [run('working', 6)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    current = [run('completed', 7)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    expect(notifications.at(-1)).toEqual({ kind: 'completed', runtimeSessionId: SESSION_ID })

    publisher.dispose()
    current = [run('awaiting_input', 8)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    expect(notifications).toHaveLength(2)
  })

  test('advances its baseline even when the request callback throws', () => {
    let current = [run('working', 1)]
    let throwNext = true
    const notifications: string[] = []
    const publisher = createHarnessRunNotificationPublisher({
      readRuns: () => current,
      windowFocused: () => false,
      focusedSessionId: () => undefined,
      request: (intent) => {
        if (throwNext) {
          throwNext = false
          throw new Error('unavailable')
        }
        notifications.push(intent.kind)
      },
    })

    publisher.seed()
    current = [run('awaiting_input', 2)]
    expect(() =>
      publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    ).not.toThrow()
    current = [run('working', 3)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
    current = [run('completed', 4)]
    publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })

    expect(notifications).toEqual(['completed'])
  })
})

describe('a wait held back while ADEA is in front', () => {
  const ON_SCREEN = '00000000-0000-4000-8000-000000000011'
  const OTHER = '00000000-0000-4000-8000-000000000012'

  function shell() {
    const runs = new Map<string, HarnessRun>()
    const view = {
      focused: true,
      shown: ON_SCREEN as string | undefined,
      scopeKey: 'runtime:mine',
      off: undefined as string | undefined,
    }
    const told: string[] = []
    const deliver: ActivityDelivery['deliver'] = (event) => {
      if (view.off === event.kind) return []
      told.push(`${event.kind} ${event.link.runtimeSessionId}`)
      return [{ destination: 'native', status: 'sent', reason: 'decision_needed' }]
    }
    const waits = createHeldWaits({ windowFocused: () => view.focused, settleMs: 5 })
    const compose = () =>
      createHarnessRunNotificationPublisher({
        readRuns: () => [...runs.values()],
        windowFocused: () => view.focused,
        focusedSessionId: () => view.shown,
        request: (intent) => told.push(`at once ${intent.kind}`),
        hold: (intent) =>
          waits.hold(
            intent.runtimeSessionId,
            heldRun(intent, {
              scopeKey: 'runtime:mine',
              current: () => ({
                runs: view.scopeKey === 'runtime:mine' ? [...runs.values()] : [],
                scopeKey: view.scopeKey,
              }),
              deliver,
            })
          ),
        release: waits.seen,
      })
    let publisher = compose()
    let version = 0
    const set = (sessionId: string, state: HarnessRun['state']) =>
      runs.set(sessionId, {
        ...run(state, ++version),
        id: `run-${sessionId}`,
        runtimeSessionId: sessionId,
      })
    for (const id of [ON_SCREEN, SESSION_ID, OTHER]) set(id, 'working')
    publisher.seed()
    return {
      waits,
      publish: (payload: unknown) => publisher.onPublishedEvent('dev.harness.updated', payload),
      told,
      /** As signing in does. */
      recompose() {
        publisher.dispose()
        publisher = compose()
        publisher.seed()
      },
      view,
      present: set,
      step(sessionId: string, state: HarnessRun['state']) {
        set(sessionId, state)
        publisher.onPublishedEvent('dev.harness.updated', { kind: 'run.status' })
      },
      async leave() {
        view.focused = false
        waits.windowLeft()
        await Bun.sleep(20)
      },
    }
  }

  test('is told once the window goes to the back, and only once', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_input')
    expect(adea.told).toEqual([])
    await adea.leave()
    expect(adea.told).toEqual([`awaiting_input ${SESSION_ID}`])
    await adea.leave()
    expect(adea.told).toHaveLength(1)
  })

  test('is not told when it was on screen, was looked at since, or ended', async () => {
    const adea = shell()
    adea.step(ON_SCREEN, 'awaiting_approval')
    adea.step(SESSION_ID, 'awaiting_input')
    adea.step(OTHER, 'awaiting_input')
    adea.waits.seen(SESSION_ID)
    adea.step(OTHER, 'working')
    await adea.leave()
    expect(adea.told).toEqual([])
  })

  test('is not told when another ADEA window takes the focus', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_input')
    adea.view.focused = false
    adea.waits.windowLeft()
    adea.view.focused = true
    await Bun.sleep(20)
    expect(adea.told).toEqual([])
  })

  test('is forgotten when it ends, so a later wait told while away is not told again', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_approval')
    adea.step(OTHER, 'awaiting_input')
    await adea.leave()
    // Answered from a phone; the agent then asks once more, with ADEA still at the back.
    adea.step(OTHER, 'working')
    adea.step(OTHER, 'awaiting_input')
    const told = [`awaiting_approval ${SESSION_ID}`, 'at once awaiting_input']
    expect(adea.told).toEqual(told)
    // The person comes back to something else and leaves again.
    await adea.leave()
    expect(adea.told).toEqual(told)
  })

  test('a question and an approval asked beside each other are told as the approval', async () => {
    for (const first of ['question', 'approval'] as const) {
      const adea = shell()
      adea.step(SESSION_ID, first === 'question' ? 'awaiting_input' : 'awaiting_approval')
      const asked = first === 'question' ? 'approval' : 'question'
      adea.present(SESSION_ID, 'awaiting_approval')
      adea.publish({
        kind: 'run.waiting',
        harnessRunId: `run-${SESSION_ID}`,
        asked,
      })
      await adea.leave()
      expect(adea.told).toEqual([`awaiting_approval ${SESSION_ID}`])
    }
  })

  test('several waits make one notice each time ADEA is left, an approval first', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_approval')
    adea.step(OTHER, 'awaiting_input')
    await adea.leave()
    expect(adea.told).toEqual([`awaiting_approval ${SESSION_ID}`])
    await adea.leave()
    expect(adea.told.at(-1)).toBe(`awaiting_input ${OTHER}`)
  })

  test('outlives the Dev Runtime host, which is made again around sign-in', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_input')
    adea.recompose()
    await adea.leave()
    expect(adea.told).toEqual([`awaiting_input ${SESSION_ID}`])
  })

  test("is kept, untold, while another account's work is open", async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_input')
    adea.view.scopeKey = 'runtime:other'
    await adea.leave()
    expect(adea.told).toEqual([])
    adea.view.scopeKey = 'runtime:mine'
    await adea.leave()
    expect(adea.told).toEqual([`awaiting_input ${SESSION_ID}`])
  })

  test('of a kind that was turned off does not use up the notice', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'awaiting_approval')
    adea.step(OTHER, 'awaiting_input')
    adea.view.off = 'awaiting_approval'
    await adea.leave()
    expect(adea.told).toEqual([`awaiting_input ${OTHER}`])
  })

  test('a finish held back stays in ADEA', async () => {
    const adea = shell()
    adea.step(SESSION_ID, 'completed')
    await adea.leave()
    expect(adea.told).toEqual([])
  })
})

describe("an agent's question that arrives while ADEA is in front", () => {
  function shell() {
    const view = { focused: true, shown: 'channel-other' as string | undefined, waiting: true }
    const told: string[] = []
    const held = createHeldWaits({ windowFocused: () => view.focused, settleMs: 5 })
    return {
      view,
      told,
      held,
      update: (kind: 'awaiting_input' | 'completed') =>
        announceAgentUpdate(
          {
            id: `lead:1:${kind}`,
            kind,
            source: 'agent',
            scopeKey: 'local:w',
            link: { workspaceId: 'w', channelId: 'channel-octy' },
          },
          () => view.waiting,
          {
            held,
            windowFocused: () => view.focused,
            conversationOnScreen: () => view.shown,
            deliver: (event) => {
              // As the policy does: nothing interrupts while ADEA is in front.
              if (view.focused) return []
              told.push(event.kind)
              return [{ destination: 'native', status: 'sent', reason: 'decision_needed' }]
            },
          }
        ),
      async leave() {
        view.focused = false
        held.windowLeft()
        await Bun.sleep(20)
      },
    }
  }

  test('is told once ADEA is left, when its conversation was never on screen', async () => {
    const adea = shell()
    adea.update('awaiting_input')
    expect(adea.told).toEqual([])
    await adea.leave()
    await adea.leave()
    expect(adea.told).toEqual(['awaiting_input'])
  })

  test('is not told when it was on screen, was opened since, or was answered', async () => {
    const reading = shell()
    reading.view.shown = 'channel-octy'
    reading.update('awaiting_input')
    await reading.leave()
    expect(reading.told).toEqual([])

    const opened = shell()
    opened.update('awaiting_input')
    opened.held.seen('channel-octy')
    await opened.leave()
    expect(opened.told).toEqual([])

    const answered = shell()
    answered.update('awaiting_input')
    answered.view.waiting = false
    await answered.leave()
    expect(answered.told).toEqual([])
  })

  test('is told at once while ADEA is in the back; a finish in front stays in ADEA', async () => {
    const away = shell()
    away.view.focused = false
    away.update('awaiting_input')
    expect(away.told).toEqual(['awaiting_input'])

    const front = shell()
    front.update('completed')
    await front.leave()
    expect(front.told).toEqual([])
  })
})

describe('native notification text and sound', () => {
  const intentFor = (kind: 'awaiting_input' | 'awaiting_approval' | 'completed' | 'failed') => ({
    id: 'run',
    kind,
    runtimeSessionId: SESSION_ID,
    title: 'Private title',
    body: 'Private body',
    generation: 1,
  })

  test('each kind has its own fixed text, and the sound stays on unless it was turned off', () => {
    const requests: NativeNotificationRequest[] = []
    const api = { showNotification: (request: NativeNotificationRequest) => requests.push(request) }
    for (const kind of ['awaiting_input', 'awaiting_approval', 'completed', 'failed'] as const)
      requestNativeChatNotification(api, intentFor(kind))
    expect(requests.map((request) => request.body)).toEqual([
      'A conversation needs your input.',
      'A conversation needs your approval.',
      'A conversation finished.',
      'A conversation hit an error.',
    ])
    expect(requests.every((request) => request.silent === undefined)).toBe(true)

    requests.length = 0
    requestNativeChatNotification(api, intentFor('completed'), { sound: true })
    requestNativeChatNotification(api, intentFor('completed'), { sound: false })
    expect(requests.map((request) => request.silent)).toEqual([undefined, true])
  })
})
