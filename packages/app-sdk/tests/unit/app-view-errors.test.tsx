// One broken app never breaks the shell: a view that throws while it draws is replaced by its own
// empty state, and what is beside it stays. The DOM is registered before Solid loads because its
// browser build decides what it is when imported.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { Dynamic, render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { defineApp, fullWidth } = await import('../../src/define')
const { createAppHost } = await import('../../src/host')
const { registerApps, registeredApps, resetAppRegistryForTests } =
  await import('../../src/registry')
const { AppView, preloadAppRegion } = await import('../../src/shell')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function app(id: string, view: () => import('@solidjs/web').JSX.Element) {
  return defineApp({
    id,
    name: id,
    description: `${id} view`,
    icon: () => null,
    surface: 'dev',
    layout: fullWidth,
    main: async () => view,
  })
}

async function mount(...apps: ReturnType<typeof app>[]) {
  await Promise.all(apps.map((each) => preloadAppRegion(each)))
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(
    render(
      () => (
        <>
          {apps.map((each) => (
            <AppView app={each} host={createAppHost({ app: each })} view="main" load={each.main} />
          ))}
        </>
      ),
      root
    )
  )
  flush()
  return root
}

test('a view that throws while it draws offers Try again, and the view beside it stays', async () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const root = await mount(
    app('broken', () => {
      throw new Error('boom')
    }),
    app('fine', () => <p>still here</p>)
  )
  expect(root.textContent).toContain("broken couldn't open")
  // The error's own words are for the console, not for the person.
  expect(root.textContent).not.toContain('boom')
  expect(root.querySelector('button')?.textContent).toBe('Try again')
  expect(root.textContent).toContain('still here')
  expect(logged).toHaveBeenCalled()
  logged.mockRestore()
})

test('Try again draws a view that threw once more', async () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  let bad = true
  const root = await mount(
    app('once', () => {
      if (bad) throw new Error('boom')
      return <p>drawn</p>
    })
  )
  expect(root.textContent).toContain("once couldn't open")
  bad = false
  root.querySelector('button')!.click()
  flush()
  expect(root.textContent).toBe('drawn')
  logged.mockRestore()
})

test('a view that throws later, on a change, is replaced the same way', async () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const [bad, setBad] = createSignal(false)
  const read = () => {
    if (bad()) throw new Error('late boom')
    return 'drawn'
  }
  const root = await mount(app('late', () => <p>{read()}</p>))
  expect(root.textContent).toBe('drawn')
  setBad(true)
  flush()
  expect(root.textContent).toContain("late couldn't open")
  expect(root.textContent).not.toContain('late boom')
  logged.mockRestore()
})

const broken = () => {
  throw new Error('icon boom')
}

test("an installed app's icon that throws is drawn as the package glyph, not an error in ADEA", () => {
  registerApps(
    [
      {
        ...app('broken', () => null),
        icon: broken,
        railIcon: broken,
        widgets: [{ id: 'today', title: 'Today', icon: broken, body: async () => () => null }],
      },
    ],
    'installed'
  )
  // Another test file in this process may have registered apps before this one.
  const listed = registeredApps().find(({ id }) => id === 'broken')
  const root = document.createElement('div')
  for (const icon of [listed!.icon, listed!.railIcon!, listed!.widgets![0]!.icon]) {
    const dispose = render(
      () => (
        <p>
          <Dynamic component={icon} /> rail
        </p>
      ),
      root
    )
    flush()
    expect(root.querySelector('svg')).not.toBeNull()
    expect(root.textContent).toContain('rail')
    dispose()
  }
  resetAppRegistryForTests()
})

test('a framed view that throws leaves the message to the window', async () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const reasons: string[] = []
  const each = app('framed', () => {
    throw new Error('boom')
  })
  await preloadAppRegion(each)
  const root = document.createElement('div')
  disposers.push(
    render(
      () => (
        <AppView
          app={each}
          host={createAppHost({ app: each })}
          view="main"
          load={each.main}
          failed={(reason) => {
            reasons.push(reason)
            return <></>
          }}
        />
      ),
      root
    )
  )
  flush()
  expect(reasons).toEqual(['boom'])
  expect(root.textContent).toBe('')
  logged.mockRestore()
})
