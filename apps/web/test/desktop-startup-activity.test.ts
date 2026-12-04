import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import {
  createStartupRestoreHandoff,
  watchStartupWorkspaceActivity,
} from '../src/lib/desktop-workspace-session'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const saved = {
  credential: 'saved-session',
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: 'saved',
}

test.each([
  'paste',
  'drop',
  'input',
  'change',
  'compositionstart',
  'cut',
  'adea:insert-text',
  'adea:insert-files',
])(
  'captures %s before a workspace target consumes it and defers identity replacement',
  async (eventName) => {
    let draft = ''
    let restored = false
    let pending: typeof saved | undefined
    const handoff = createStartupRestoreHandoff({
      isLocalWorkspaceActive: () => true,
      defer: (session) => {
        pending = session
      },
      open: async () => {
        restored = true
        draft = ''
      },
    })
    const stop = watchStartupWorkspaceActivity(window, handoff.recordActivity)
    const target = document.createElement('div')
    document.body.append(target)
    target.addEventListener(
      eventName,
      (event) => {
        event.preventDefault()
        event.stopPropagation()
        draft = 'local work'
      },
      true
    )
    // Internal insert events do not bubble; capture must still observe their actual path.
    target.dispatchEvent(
      new Event(eventName, { bubbles: !eventName.startsWith('adea:'), cancelable: true })
    )
    await handoff.openRestored(saved)
    expect(draft).toBe('local work')
    expect(restored).toBe(false)
    expect(pending).toEqual(saved)
    stop()
    target.remove()
  }
)

test('cleanup removes the capture listeners', async () => {
  let recorded = 0
  const stop = watchStartupWorkspaceActivity(window, () => {
    recorded++
  })
  stop()
  const target = document.createElement('div')
  document.body.append(target)
  target.dispatchEvent(new Event('paste', { bubbles: true }))
  expect(recorded).toBe(0)
  target.remove()
})
