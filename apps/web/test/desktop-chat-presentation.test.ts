import { describe, expect, test } from 'bun:test'

import { createChatPresentationReporter } from '../src/lib/desktop-chat-presentation'

describe('desktop chat presentation hint', () => {
  test('reports each change of the selected Dev session once', async () => {
    const sent: Array<string | undefined> = []
    const reporter = createChatPresentationReporter((sessionId) => sent.push(sessionId))

    await reporter.setSession('dev-session')
    await reporter.setSession('dev-session')
    await reporter.setSession('other-session')
    await reporter.setSession(undefined)

    expect(sent).toEqual(['dev-session', 'other-session', undefined])
  })

  test('serializes asynchronous updates and keeps later selection after an earlier failure', async () => {
    const sent: Array<string | undefined> = []
    let rejectFirst: ((error: Error) => void) | undefined
    const reporter = createChatPresentationReporter((sessionId) => {
      if (sessionId === 'first')
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        })
      sent.push(sessionId)
    })

    const first = reporter.setSession('first')
    const second = reporter.setSession('second')
    await Promise.resolve()
    rejectFirst?.(new Error('channel unavailable'))
    await Promise.all([first, second])

    expect(sent).toEqual(['second'])
  })

  test('swallows a presentation transport failure without failing the surface', async () => {
    const reporter = createChatPresentationReporter(() => {
      throw new Error('channel unavailable')
    })

    await expect(reporter.setSession('session')).resolves.toBeUndefined()
  })
})
