// Agent view › Octy chat › "Pi host isn't running" › Start Pi host. A refused Start used to leave
// only a console line; it now says why in a toast and leaves the button ready for another try.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ModelSetupLine, useModelSetup } = await import('../../src/model-setup')
const { PI_HOST_START_FAILED, piHostStartFailureText } = await import('../../src/pi-host-status')
const { until } = await import('./until')
const { onSystem } = await import('./on-system')

const disposers: (() => void)[] = []
// The recorder is process-wide, including toasts from fixtures that only inspect the UI.
beforeEach(clearRecordedToasts)
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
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

    const expected = [
      {
        tone: 'error',
        title: PI_HOST_START_FAILED,
        description: "It started but didn't become ready. Try again.",
      },
    ]
    startButton(host)!.click()
    await until(() => recordedToasts.length > 0, 'the toast')
    expect(starts).toEqual(['wsp_1'])
    expect(recordedToasts).toEqual(expected)
    // No inline alert: the line keeps its one status, and the button is usable again.
    expect(host.querySelector('[role="alert"]')).toBeNull()
    await until(() => startButton(host)?.disabled === false, 'the button to be usable again')

    clearRecordedToasts()
    startButton(host)!.focus()
    startButton(host)!.click()
    // A browser takes focus from a button once it is disabled.
    startButton(host)!.blur()
    await until(() => recordedToasts.length > 0, 'the retry toast')
    await until(() => document.activeElement === startButton(host), 'focus back on the button')
    expect(starts).toEqual(['wsp_1', 'wsp_1'])
    expect(recordedToasts).toEqual(expected)
  })

  test('the toast names each refusal in words', () => {
    onSystem('MacIntel', () =>
      expect(piHostStartFailureText(hostDown('credential_store_unavailable'))).toBe(
        "Pi host can't open the Keychain. Unlock it, then start the host."
      )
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
