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

  test('a window that comes back to the front names its session again', async () => {
    const sent: Array<string | undefined> = []
    const page = new EventTarget()
    const reporter = createChatPresentationReporter((id) => void sent.push(id))
    const stop = reporter.resendOnFocus(page)
    // Nothing is on screen yet, so there is nothing to repeat.
    page.dispatchEvent(new Event('focus'))
    await reporter.setSession('session-main')
    // Another window reported its own session meanwhile; the shell keeps one for the whole app.
    page.dispatchEvent(new Event('focus'))
    await reporter.setSession('session-main')
    expect(sent).toEqual(['session-main', 'session-main'])
    stop()
    page.dispatchEvent(new Event('focus'))
    await reporter.setSession('session-main')
    expect(sent).toHaveLength(2)
  })
})
