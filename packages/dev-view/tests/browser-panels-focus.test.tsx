// The Browser pane's panels change what they show with the button that was pressed: a cookie
// import moves on a step, the chat to send to is asked for, an annotation batch is cleared. The
// keyboard's place used to fall back to the page each time.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading, createSignal } = await import('solid-js')
const { BrowserPane } = await import('../src/browser/browser-pane')
const { CookieImportPanel } = await import('../src/browser/cookie-import-panel')
const { SendTargetPicker } = await import('../src/browser/send-to-chat')
const { promisesSettled, until } = await import('./until')
type SendToChat = import('../src/browser/send-to-chat').SendToChat
type DevUtilityContext = import('../src/utility-context').DevUtilityContext

afterAll(() => GlobalRegistrator.unregister())

const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === name
  )
const focusedName = () =>
  document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim()

/** Presses a button the way the keyboard does: it has focus first. */
async function press(name: string) {
  const button = buttonNamed(name)
  if (!button) throw new Error(`no button ${name}`)
  button.focus()
  button.click()
  await promisesSettled()
}

function mount(view: () => ReturnType<typeof CookieImportPanel>) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view, container)
  return () => {
    dispose()
    container.remove()
  }
}

test('a cookie import keeps the keyboard in the step it moved to', async () => {
  let refusePlan = true
  const run = async (operation: string) => {
    if (operation === 'dev.browser.cookieSources')
      return {
        items: ['Personal', 'Work'].map((label) => ({
          id: `chrome:${label}`,
          kind: 'chrome',
          label,
          availability: 'available',
        })),
      }
    if (operation === 'dev.browser.cookieSourceDomains')
      return { items: [{ domain: 'example.com', cookies: 1, importable: true }] }
    if (refusePlan) throw new Error('not now')
    return {
      id: 'plan-1',
      digest: 'digest-1',
      expiresAt: '2099-01-01T00:00:00Z',
      factVersions: { domains: 'example.com', stagedWrites: '1' },
      blockers: [],
    }
  }
  const unmount = mount(() => (
    <CookieImportPanel laneId="lane-1" generation={1} run={run} onClose={() => undefined} />
  ))
  await until(() => buttonNamed('Choose domains from Work') !== undefined, 'the profiles')

  await press('Choose domains from Work')
  expect(focusedName()).toBe('Back')
  await press('Back')
  expect(focusedName()).toBe('Preview import from Personal')
  // The button is off while the plan is read, and the read fails.
  await press('Preview import from Work')
  expect(focusedName()).toBe('Preview import from Work')
  refusePlan = false
  await press('Preview import from Work')
  // What the preview says, not its Import button: a second Enter must not import unread.
  expect(focusedName()).toBe('1 cookie to import across 1 family.')
  await press('Discard')
  expect(focusedName()).toBe('Preview import from Personal')
  unmount()
})

test('the question which chat to send to takes the keyboard and gives it back', async () => {
  const [pending, setPending] = createSignal<ReturnType<SendToChat['pending']>>()
  const sent: string[] = []
  const controller = {
    pending,
    cancelPick: () => setPending(undefined),
  } as unknown as SendToChat
  const ask = () =>
    setPending({
      what: 'element',
      targets: ['Chat 1', 'Chat 2'].map((label) => ({ id: label, label })) as never,
      send: (target) => sent.push(target.label),
    })
  const opener = document.createElement('button')
  opener.textContent = 'Send element'
  opener.addEventListener('click', ask)
  document.body.append(opener)
  const unmount = mount(() => <SendTargetPicker controller={controller} />)
  await promisesSettled()

  await press('Send element')
  expect(focusedName()).toBe('Chat 1')
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
  )
  await promisesSettled()
  expect(buttonNamed('Chat 1')).toBeUndefined()
  expect(focusedName()).toBe('Send element')

  await press('Send element')
  await press('Chat 2')
  expect(sent).toEqual(['Chat 2'])
  expect(focusedName()).toBe('Send element')
  unmount()
  opener.remove()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function browserContext(): () => DevUtilityContext {
  const answers: Record<string, unknown[]> = {
    'dev.browser.lanes': [
      {
        id: 'lane-1',
        scope: SCOPE,
        runtimeSessionId: 'session-1',
        kind: 'task_owned',
        state: 'ready',
        generation: 1,
        automationOwner: 'human_takeover',
        profileId: 'profile-000000000000000000',
      },
    ],
    'dev.browser.targets': [
      {
        id: 'page-1',
        type: 'page',
        browserLaneId: 'lane-1',
        generation: 1,
        url: 'https://example.com/',
        title: 'Example',
      },
    ],
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    streams: () => ({
      connect: () => ({ open: true, send: () => undefined, close: () => undefined }),
    }),
    execute: async (command: DevCommand): Promise<DevReply> =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value: { items: answers[command.operation] ?? [] },
      }) as DevReply,
  }
  return () =>
    ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      projectId: 'project-1',
      runtimeSessionId: 'session-1',
      sessionGeneration: 1,
      revision: 1,
    }) as unknown as DevUtilityContext
}

const annotate = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.trim().startsWith('Annotate frame')
  )
const frame = () => document.querySelector<HTMLElement>('[role="application"]')!

test('discarding an annotation goes back to the frame', async () => {
  const context = browserContext()
  const unmount = mount(() => (
    <Loading fallback={null}>
      <BrowserPane context={context} />
    </Loading>
  ))
  await until(() => buttonNamed('More browser actions') !== undefined, 'the browser')
  await press('More browser actions')
  await until(() => annotate()?.getAttribute('aria-disabled') !== 'true', 'the page to annotate')
  annotate()!.click()
  await until(() => frame() !== null, 'the frame')
  frame().focus()
  frame().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
  await promisesSettled()
  expect(buttonNamed('Discard draft')!.disabled).toBe(false)
  await press('Discard draft')
  expect(document.activeElement === frame()).toBe(true)
  unmount()
})
