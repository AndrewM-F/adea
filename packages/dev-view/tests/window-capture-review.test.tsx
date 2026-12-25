// Window capture review (adea#406): the capture is taken once, shown with what is and is not
// read, attached only to a chat that takes files, and forgotten when the review closes without it.
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// Refusals are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { WindowCaptureReview } = await import('../src/window-capture/review')
const { captureContextNote, captureFileName, captureSummary, captureTarget } =
  await import('../src/window-capture/model')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const settle = () => pause(20)
const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)

const METADATA = {
  capturedAt: '2026-12-15T10:42:07.123Z',
  width: 1280,
  height: 720,
  bytes: 4096,
  method: 'macos_screencapture',
  appName: null,
  windowTitle: null,
  accessibilityStatus: 'unavailable',
} as const

function mount(service: {
  take(id: string): Promise<unknown>
  discard(id: string): Promise<void>
}) {
  const container = document.createElement('div')
  document.body.append(container)
  let closed = 0
  const dispose = render(
    () => (
      <WindowCaptureReview
        captureId="00000000-0000-4000-8000-000000000001"
        service={service as never}
        onClose={() => {
          closed += 1
        }}
      />
    ),
    container
  )
  return {
    closed: () => closed,
    dispose: () => {
      dispose()
      container.remove()
      document.body.innerHTML = ''
    },
  }
}

describe('what the review says', () => {
  test('size and time, and that only the image goes', () => {
    expect(captureSummary(METADATA, 'en-GB')).toMatch(/^1280 × 720 · \d\d:\d\d$/)
    expect(captureContextNote(METADATA)).toBe(
      'Only the image is attached. The window’s name and accessibility text are not read.'
    )
    expect(captureFileName(METADATA)).toBe('Window capture 20261215T104207Z.jpg')
  })

  test('only a chat that takes files can receive a capture', () => {
    const terminal = {
      id: 't',
      kind: 'terminal',
      label: 'T',
      takesFiles: false,
      focused: true,
    } as const
    expect(captureTarget([terminal])).toEqual({ kind: 'none' })
    const chat = { id: 'c', kind: 'chat', label: 'Chat', takesFiles: true, focused: false } as const
    expect(captureTarget([terminal, chat])).toEqual({ kind: 'target', target: chat })
  })
})

describe('the review', () => {
  test('takes the capture once and shows it', async () => {
    const taken: string[] = []
    const view = mount({
      take: async (id) => {
        taken.push(id)
        return { contentType: 'image/png', contentBase64: btoa('png'), metadata: METADATA }
      },
      discard: async () => undefined,
    })
    try {
      await settle()
      expect(taken).toEqual(['00000000-0000-4000-8000-000000000001'])
      expect(document.querySelector('img[alt="The captured window"]')).not.toBeNull()
      expect(document.body.textContent).toContain('Nothing is sent on its own.')
    } finally {
      view.dispose()
    }
  })

  test('with no chat on screen it asks for one instead of sending anywhere', async () => {
    const view = mount({
      take: async () => ({
        contentType: 'image/png',
        contentBase64: btoa('png'),
        metadata: METADATA,
      }),
      discard: async () => undefined,
    })
    try {
      await settle()
      buttonNamed('Attach to draft')!.click()
      await settle()
      expect(toasts).toContain('Open a session’s chat to attach this capture.')
      expect(view.closed()).toBe(0)
    } finally {
      view.dispose()
    }
  })

  test('finds the chat behind it, which the open dialog makes inert', async () => {
    const page = document.createElement('div')
    page.innerHTML =
      '<div data-insert-text data-chat-composer data-insert-files>One</div>' +
      '<div data-insert-text data-chat-composer data-insert-files>Two</div>'
    document.body.append(page)
    // happy-dom lays nothing out, so the composers say they are drawn.
    for (const composer of page.children)
      composer.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList
    const view = mount({
      take: async () => ({
        contentType: 'image/png',
        contentBase64: btoa('png'),
        metadata: METADATA,
      }),
      discard: async () => undefined,
    })
    try {
      await settle()
      expect(page.closest('[inert]')).not.toBeNull()
      buttonNamed('Attach to draft')!.focus()
      buttonNamed('Attach to draft')!.click()
      await settle()
      expect(document.querySelector('[aria-label="Choose a chat"]')).not.toBeNull()
      expect(buttonNamed('Chat 1')).toBeDefined()
      expect(buttonNamed('Chat 2')).toBeDefined()
      // It asks above the button that was pressed, so the first answer takes the keyboard.
      expect(document.activeElement === buttonNamed('Chat 1')).toBe(true)
    } finally {
      view.dispose()
    }
  })

  test('discard closes, and closing without attaching tells the shell to forget it', async () => {
    const discarded: string[] = []
    const view = mount({
      take: async () => ({
        contentType: 'image/png',
        contentBase64: btoa('png'),
        metadata: METADATA,
      }),
      discard: async (id) => {
        discarded.push(id)
      },
    })
    await settle()
    buttonNamed('Discard')!.click()
    expect(view.closed()).toBe(1)
    view.dispose()
    await settle()
    expect(discarded).toEqual(['00000000-0000-4000-8000-000000000001'])
  })

  test('a capture from another workspace is refused with its reason', async () => {
    const view = mount({
      take: async () => {
        throw new Error('window_capture_wrong_workspace')
      },
      discard: async () => undefined,
    })
    try {
      await settle()
      expect(toasts.join('\n')).toContain('belongs to another workspace')
      expect(buttonNamed('Attach to draft')!.disabled).toBe(true)
    } finally {
      view.dispose()
    }
  })
})
