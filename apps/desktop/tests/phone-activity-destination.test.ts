import { describe, expect, test } from 'bun:test'

import { createPhoneActivityDestination } from '../shell/src/notifications/phone-activity-destination'

const event = {
  id: 'run:intent-1',
  kind: 'awaiting_approval',
  source: 'run',
  scopeKey: 'runtime:["account-1","workspace-1"]',
  startedByPerson: true,
  link: { runtimeSessionId: 'session-1' },
} as const

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('phone activity destination', () => {
  test('tells Adea the kind and a hash, and nothing of the work', async () => {
    const posts: [string, unknown][] = []
    const phones = createPhoneActivityDestination({
      cloud: () => async (path, body) => (posts.push([path, body]), { status: 200 }),
    })
    const notice = { title: 'ADEA', body: 'A task needs your approval.', event }
    expect(phones.send(notice)).toBe(true)
    expect(phones.send(notice)).toBe(true)
    await settle()
    expect(posts).toHaveLength(2)
    const [path, body] = posts[0]!
    expect(path).toBe('/api/v1/account/push/activity')
    expect(Object.keys(body as object).toSorted()).toEqual(['eventKey', 'kind'])
    expect(JSON.stringify(body)).not.toMatch(/session-1|account-1|intent-1|workspace/)
    // The same event names itself the same way, so the server sends it once.
    expect(posts[1]![1]).toEqual(body)
    expect((body as { eventKey: string }).eventKey).toMatch(/^[A-Za-z0-9_-]{16,128}$/)
  })

  test('is muted while signed out, and stops when the person signs out between tries', async () => {
    let signedIn = false
    let tries = 0
    const phones = createPhoneActivityDestination({
      cloud: () => (signedIn ? async () => (tries++, { status: 503 }) : undefined),
      wait: async () => {
        signedIn = false
      },
    })
    expect(phones.state()).toBe('muted')
    expect(phones.send({ title: 'ADEA', body: '', event })).toBe(false)
    signedIn = true
    expect(phones.state()).toBe('ready')
    phones.send({ title: 'ADEA', body: '', event })
    await settle()
    expect(tries).toBe(1)
  })

  test('retries a lost network, never a refusal', async () => {
    const run = async (answers: number[]) => {
      let tries = 0
      createPhoneActivityDestination({
        cloud: () => async () => {
          const status = answers[tries++]!
          if (status === 0) throw new Error('offline')
          return { status }
        },
        wait: async () => undefined,
      }).send({ title: 'ADEA', body: '' })
      await settle()
      return tries
    }
    expect(await run([0, 503, 200])).toBe(3)
    expect(await run([403])).toBe(1)
    expect(await run([0, 0, 0, 0, 0])).toBe(4)
  })
})
