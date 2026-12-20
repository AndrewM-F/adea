// A turn the spend cap refused is a toast in plain words, with the way to Settings › Octy
// (Dec 20 omarchy run: the card read "Octy couldn't prepare this turn: PREPARE_ANSWER_UNKNOWN_FIELD").
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { LeadTurnSpendCapToast, openLeadTurnSpendSettings } =
  await import('../../src/lead-turn-spend-toast')
const { LEAD_TURN_SPEND_CAP_COPY } = await import('../../src/lead-turn-presentation')

let dispose: (() => void) | undefined
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

test('the spend cap is a toast once, in plain words, and nothing while the turn is not refused', async () => {
  const [shown, setShown] = createSignal(false)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <LeadTurnSpendCapToast shown={shown()} workspaceId="wsp" />, host)
  await settle()
  expect(recordedToasts).toEqual([])
  setShown(true)
  await settle()
  expect(recordedToasts).toEqual([{ tone: 'error', title: LEAD_TURN_SPEND_CAP_COPY }])
  expect(LEAD_TURN_SPEND_CAP_COPY).not.toMatch(/[A-Z]{2,}_[A-Z_]+/)
  // Nothing renders inside the card: the toast is the only place it says so.
  expect(host.textContent).toBe('')
})

test('its action opens Settings › Octy, where the model and payer are chosen', () => {
  globalThis.location.hash = ''
  openLeadTurnSpendSettings()
  expect(globalThis.location.hash).toBe('#settings/machine-octy')
})
