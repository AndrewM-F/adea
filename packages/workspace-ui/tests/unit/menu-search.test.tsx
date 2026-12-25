import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, For } = await import('solid-js')
const {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} = await import('@adea-ai/ui/components/ui/dropdown-menu')
const { MenuSearch } = await import('@adea-ai/app-ui/components/menu-search')

const { NavRowMenu } = await import('@adea-ai/workspace-nav/nav-row-menu')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const NAMES = ['Ada', 'Boris', 'Émile', 'Chloé', 'Dmitri', 'Erin', 'Faye', 'Gus', 'Hana', 'Ivo']

const settle = async () => {
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}
const field = () => document.querySelector<HTMLInputElement>('[data-slot="menu-search"] input')
const rows = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map((row) =>
    row.textContent!.trim()
  )
const highlighted = () => document.querySelector('[data-highlighted]')?.textContent?.trim()
const type = async (value: string) => {
  field()!.value = value
  field()!.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
}
const press = async (key: string) => {
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  )
  await settle()
}

async function openMenu(names: readonly string[]) {
  const host = document.body.appendChild(document.createElement('div'))
  const [items, setItems] = createSignal(names)
  const [picked, setPicked] = createSignal('Boris')
  dispose = render(
    () => (
      <DropdownMenu>
        <DropdownMenuTrigger>Agent</DropdownMenuTrigger>
        <DropdownMenuContent>
          <MenuSearch items={items()} text={(name) => name}>
            {(shown) => (
              <DropdownMenuRadioGroup value={picked()} onChange={setPicked}>
                <For each={shown()}>
                  {(name) => (
                    <DropdownMenuRadioItem value={name} closeOnSelect disabled={name === 'Erin'}>
                      {name}
                    </DropdownMenuRadioItem>
                  )}
                </For>
              </DropdownMenuRadioGroup>
            )}
          </MenuSearch>
          <DropdownMenuItem>Manage agents</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ),
    host
  )
  await open()
  return { picked, setItems }
}
const open = async () => {
  document.querySelector('button')!.click()
  await settle()
}

test('a menu of eight entries has no search field', async () => {
  await openMenu(NAMES.slice(0, 8))
  expect(field()).toBeNull()
  expect(rows()).toHaveLength(8)
})

test('a longer menu opens in its search field and finds names whatever their case and accents', async () => {
  await openMenu(NAMES)
  expect(document.activeElement).toBe(field())
  await type('EMIL')
  expect(rows()).toEqual(['Émile'])
  await type('é')
  expect(rows()).toEqual(['Émile', 'Chloé', 'Erin', 'Faye'])
  await type('zzz')
  expect(rows()).toEqual([])
  expect(document.querySelector('[data-slot="menu-search-empty"]')?.textContent).toContain(
    'No matches'
  )
})

test('the arrow keys and Enter pick a match while focus stays in the field', async () => {
  const { picked } = await openMenu(NAMES)
  await type('a')
  expect(rows()).toEqual(['Ada', 'Faye', 'Hana'])
  expect(highlighted()).toBe('Ada')
  await press('ArrowDown')
  expect(highlighted()).toBe('Faye')
  expect(document.activeElement).toBe(field())
  expect(field()!.getAttribute('aria-activedescendant')).toBe(
    document.querySelector('[data-highlighted]')!.id
  )
  await press('Enter')
  expect(picked()).toBe('Faye')
  expect(field()).toBeNull()
})

test('letters and Space typed in the field never pick or jump to a row', async () => {
  const { picked } = await openMenu(NAMES)
  await press('h')
  expect(highlighted()).toBe('Ada')
  await press(' ')
  expect(picked()).toBe('Boris')
  expect(field()).not.toBeNull()
})

test('Escape empties the search first, and a menu opened again starts empty', async () => {
  await openMenu(NAMES)
  await type('ha')
  await press('Escape')
  expect(field()!.value).toBe('')
  expect(rows()).toHaveLength(NAMES.length)
  await type('ha')
  await press('Escape')
  await press('Escape')
  expect(field()).toBeNull()
  await open()
  expect(field()!.value).toBe('')
  expect(rows()).toHaveLength(NAMES.length)
})

test('the match stays highlighted when the shrinking menu slides from under the pointer', async () => {
  const { picked } = await openMenu(NAMES)
  await type('ha')
  document
    .querySelector('[role="menu"]')!
    .dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }))
  await settle()
  expect(highlighted()).toBe('Hana')
  await press('Enter')
  expect(picked()).toBe('Hana')
})

test('emptying the search leaves nothing highlighted, so Enter picks nothing', async () => {
  const { picked } = await openMenu(NAMES)
  await type('ha')
  await press('Escape')
  expect(highlighted()).toBeUndefined()
  expect(document.activeElement).toBe(field())
  await press('Enter')
  expect(picked()).toBe('Boris')
})

test('a list that shrinks while open keeps the field, and the chosen entry keeps its mark', async () => {
  const { setItems } = await openMenu(NAMES)
  setItems(NAMES.slice(0, 5))
  await settle()
  expect(document.activeElement).toBe(field())
  await type('bor')
  expect(document.querySelector('[aria-checked="true"]')?.textContent).toContain('Boris')
})

test('a long submenu searches the same way, and Escape empties the field before closing it', async () => {
  const picks: (string | undefined)[] = []
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <NavRowMenu
        label="Row options"
        items={[
          { id: 'rename', label: 'Rename' },
          {
            id: 'add-to-group',
            label: 'Add to group',
            choices: NAMES.map((label) => ({ value: label, label })),
          },
        ]}
        onSelect={(id, choice) => picks.push(`${id}:${choice}`)}
      />
    ),
    host
  )
  host.querySelector<HTMLElement>('button')!.click()
  await settle()
  await press('ArrowDown')
  if (highlighted() !== 'Add to group') await press('ArrowDown')
  await press('ArrowRight')
  expect(document.activeElement).toBe(field())
  await type('CHLOE')
  await press('Escape')
  expect(field()?.value).toBe('')
  await type('CHLOE')
  await press('Enter')
  expect(picks).toEqual(['add-to-group:Chloé'])
})
