import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { PairPhoneSection } = await import('../../src/pair-phone')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const button = (label: string) =>
  [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === label)

function show(code: string | null) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <PairPhoneSection
        client={{} as never}
        workspaceId="11111111-2222-4333-8444-555555555555"
        origin="https://octy.example"
        session={async () => ({ workspaceCode: async () => code })}
      />
    ),
    root
  )
}

test('the dialog draws the link as a QR code beside the code to type', async () => {
  show('WXYZ-0123-4567-89AB')
  button('Pair…')!.click()
  await until(() => document.querySelector('[role="dialog"] img') !== null, 'the QR code')
  expect(document.body.textContent).toContain('WXYZ-0123-4567-89AB')
  expect(
    document.querySelector('[role="dialog"] img')!.getAttribute('src')!.length
  ).toBeGreaterThan(1000)
})

test('a computer that does not trust the workspace yet shows no code', async () => {
  show(null)
  button('Pair…')!.click()
  await until(() => document.querySelector('[role="dialog"]') !== null, 'the dialog')
  await new Promise((done) => setTimeout(done, 20))
  expect(document.querySelector('[role="dialog"] img')).toBeNull()
})
