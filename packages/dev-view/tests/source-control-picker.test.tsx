// The reviewer, assignee and label picker's search starts empty each time and ignores accents.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { labelLoader, Picker } = await import('../src/source-control-app/components/picker')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const load = labelLoader(async () => ({
  items: [{ name: 'Défaut' }, { name: 'docs', description: 'Écriture' }],
}))

const search = () => document.querySelector<HTMLInputElement>('input[type="search"]')
const choices = () =>
  [...document.querySelectorAll('[role="group"] button')].map((button) => button.textContent)

test('labels are found without their accents', async () => {
  expect((await load('DEFAUT')).map((label) => label.value)).toEqual(['Défaut'])
  expect(await load('nothing')).toEqual([])
})

test('a reopened picker starts with an empty search and the whole list', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(
    () => (
      <Picker
        noun="labels"
        searchLabel="Filter labels"
        trigger="field"
        selected={[]}
        load={load}
        onToggle={() => {}}
      />
    ),
    host
  )
  const trigger = host.querySelector('button')!
  trigger.click()
  await until(() => choices().length === 2, 'every label')
  search()!.value = 'docs'
  search()!.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await until(() => choices().length === 1, 'the match')
  trigger.click()
  await until(() => search() === null, 'the picker to close')
  trigger.click()
  await until(() => search() !== null, 'the picker to open again')
  expect(search()!.value).toBe('')
  await until(() => choices().length === 2, 'every label again')
  dispose()
  host.remove()
})
