// Agent view › Octy chat › "Pi host isn't running" › Start Pi host. A refused Start used to leave
// only a console line; it now says why in a toast and leaves the button ready for another try.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'

GlobalRegistrator.register()

// Record toasts instead of mounting a toaster; the real module goes back afterwards.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: { tone: string; title: string; description?: string }[] = []
let toastId = 0
const shown = (tone: string) => (title: string, options?: { description?: string }) => {
  toasts.push({
    tone,
    title,
    ...(options?.description ? { description: options.description } : {}),
  })
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: shown('error'),
    warning: shown('warning'),
    info: shown('info'),
    success: shown('success'),
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ModelSetupLine, useModelSetup } = await import('../../src/model-setup')
const { PI_HOST_START_FAILED, piHostStartFailureText } = await import('../../src/pi-host-status')
const { until } = await import('./until')

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  toasts.length = 0
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const hostDown = (reason?: string) =>
  new ApiClientError(
    'This machine could not complete the request',
    503,
    'pi_device_unavailable',
    reason
  )

/** A client whose host is down: the keys read refuses, and Start refuses with `refusal`. */
function downClient(refusal: unknown) {
  const starts: string[] = []
  const client = new Proxy(
    {
      listProviderKeys: () => Promise.reject(hostDown()),
      startPiHost: (workspaceId: string) => {
        starts.push(workspaceId)
        return Promise.reject(refusal)
      },
    } as Record<string, unknown>,
    {
      // Anything else the setup reads (the model inventory) has nothing to answer with.
      get: (target, key) =>
        key in target ? target[key as string] : () => Promise.reject(new Error('not answered')),
    }
  ) as unknown as AgentHqApiClient
  return { client, starts }
}

function mount(client: AgentHqApiClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          {(() => {
            const setup = useModelSetup(client, () => 'wsp_1')
            return <ModelSetupLine setup={setup} />
          })()}
        </QueryClientProvider>
      ),
      host
    )
  )
  return host
}

const startButton = (host: HTMLElement) =>
  [...host.querySelectorAll('button')].find((button) => button.textContent === 'Start Pi host')

describe('Start Pi host', () => {
  test('a refused Start says why in a toast and keeps the button for another try', async () => {
    const { client, starts } = downClient(hostDown('host_not_ready'))
    const host = mount(client)
    await until(() => Boolean(startButton(host)), 'the Start Pi host button')

    startButton(host)!.click()
    await until(() => toasts.length > 0, 'the toast')
    expect(starts).toEqual(['wsp_1'])
    expect(toasts).toEqual([
      {
        tone: 'error',
        title: PI_HOST_START_FAILED,
        description: "It started but didn't become ready. Try again.",
      },
    ])
    // No inline alert: the line keeps its one status, and the button is usable again.
    expect(host.querySelector('[role="alert"]')).toBeNull()
    await until(() => startButton(host)?.disabled === false, 'the button to be usable again')

    startButton(host)!.click()
    await until(() => starts.length === 2, 'a second Start')
  })

  test('the toast names each refusal in words', () => {
    expect(piHostStartFailureText(hostDown('credential_store_unavailable'))).toBe(
      "Pi host can't open the Keychain. Unlock it, then start the host."
    )
    expect(piHostStartFailureText(hostDown())).toBe('It stopped before it was ready. Try again.')
    expect(piHostStartFailureText(new ApiClientError('Forbidden', 403, 'forbidden'))).toBe(
      'Only a workspace manager can start it.'
    )
    expect(piHostStartFailureText(new Error('offline'))).toBe(
      "ADEA couldn't reach it on this computer. Try again."
    )
  })
})
