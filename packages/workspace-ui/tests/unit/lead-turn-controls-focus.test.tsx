// A turn's actions leave its card once pressed. The keyboard stays in the card instead of falling
// back to the top of the window.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { LeadTurnControls } = await import('../../src/lead-turn-controls')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const action = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)

test('asking to cancel a turn keeps the keyboard in its card', async () => {
  const running = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-1',
    messageId: 'm-1',
    state: 'running',
    availability: 'available',
  }
  let cancelled = false
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: running }),
    getLeadTurnStatus: async () => ({ leadTurn: running }),
    getLeadTurnProgress: async () => ({ events: [], nextSequence: 0, leadTurn: running }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    // The machine has not answered the request yet.
    cancelLeadTurn: () => {
      cancelled = true
      return new Promise(() => undefined)
    },
    hasLocalAgent: () => false,
    localAgentPort: () => undefined,
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <LeadTurnControls
          client={client as never}
          workspaceId="w-1"
          channelId="c-1"
          audienceEpoch={1}
          onTimelineChange={() => undefined}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => action('Request cancellation') !== null, 'the running turn')
  action('Request cancellation')!.focus()
  action('Request cancellation')!.click()
  await until(() => cancelled && action('Request cancellation') === null, 'the request')
  expect(document.activeElement === action('Refresh status')).toBe(true)
})
