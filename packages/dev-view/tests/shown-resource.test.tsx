// A pane under `<Loading>` that re-reads a resource it already shows must stay mounted and must not
// hold the frame: a plain async memo would wait on every refetch, which keeps the rest of the page
// from updating while the read is out. A load for another source waits as Solid 2 waits: the first
// shows the fallback, a later one holds the frame on what it showed, so the old source's value is
// never shown beside the new source. The DOM is registered before Solid loads because its browser
// build decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading, createSignal, flush, untrack } = await import('solid-js')
const { createShownResource } = await import('../src/shown-resource')
type ShownResourceOptions<S> = import('../src/shown-resource').ShownResourceOptions<S>

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

type Source = Readonly<{ key: string; tick: number }>

const pane = () => document.querySelector<HTMLElement>('[data-pane]')
/** The committed source, rendered outside the boundary: it moves only when the frame is not held. */
const committedSource = () => document.querySelector<HTMLElement>('[data-source]')?.textContent

/** Mounts a pane reading `key:fetch count` under a boundary that counts its fallbacks. */
async function mountPane(options?: ShownResourceOptions<Source>) {
  const fallbacks: string[] = []
  const [key, setKey] = createSignal('a')
  const [tick, setTick] = createSignal(0)
  let fetches = 0
  let refetch!: () => unknown
  const Fallback = () => {
    // Records which source the fallback was shown for, once, as it mounts.
    fallbacks.push(untrack(key))
    return <p>Loading</p>
  }
  const Pane = () => {
    const [value, actions] = createShownResource(
      () => ({ key: key(), tick: tick() }),
      async (source) => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        fetches += 1
        return `${source.key}:${fetches}`
      },
      options
    )
    refetch = actions.refetch
    return <div data-pane="">{value()}</div>
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <>
        <span data-source="">{`${key()}:${tick()}`}</span>
        <Loading fallback={<Fallback />}>
          <Pane />
        </Loading>
      </>
    ),
    root
  )
  await settle()
  return { fallbacks, setKey, setTick, refetch: () => refetch() }
}

/** Every node taken out of the document while `run` runs. */
async function removedDuring(run: () => Promise<void>) {
  const removed: Node[] = []
  const observer = new MutationObserver((records) => {
    for (const record of records) removed.push(...record.removedNodes)
  })
  observer.observe(document.body, { childList: true, subtree: true })
  await run()
  observer.disconnect()
  return removed
}

test('the first load suspends until there is a value', async () => {
  const { fallbacks } = await mountPane({ identity: (source) => source.key })
  expect(fallbacks).toEqual(['a'])
  expect(pane()?.textContent).toBe('a:1')
})

test('a refetch keeps the pane mounted, its scroll position and the shown value until it lands', async () => {
  const { fallbacks, refetch, setTick } = await mountPane({
    identity: (source) => source.key,
  })
  const shown = pane()!
  shown.scrollTop = 120
  const removed = await removedDuring(async () => {
    void refetch()
    // While the read is out the pane still shows the previous value.
    await Promise.resolve()
    expect(pane()?.textContent).toBe('a:1')
    await settle()
    // A new source with the same identity (a bumped tick) is a refetch too.
    setTick(1)
    await settle()
    setTick(2)
    await settle()
  })
  expect(fallbacks).toEqual(['a'])
  expect(pane()).toBe(shown)
  expect(removed.filter((node) => node === shown || node.contains(shown))).toHaveLength(0)
  expect(shown.scrollTop).toBe(120)
  expect(shown.textContent).toBe('a:4')
})

test('a load for another source holds the frame on the shown value, then later refetches of it do not', async () => {
  const { fallbacks, refetch, setKey } = await mountPane({
    identity: (source) => source.key,
  })
  setKey('b')
  flush()
  // Held: the page still shows source a with a's value, never b beside a's value.
  expect(committedSource()).toBe('a:0')
  expect(pane()?.textContent).toBe('a:1')
  await settle()
  expect(committedSource()).toBe('b:0')
  expect(fallbacks).toEqual(['a'])
  expect(pane()?.textContent).toBe('b:2')
  const shown = pane()!
  void refetch()
  flush()
  // A refetch of the shown source holds nothing.
  expect(committedSource()).toBe('b:0')
  await settle()
  expect(fallbacks).toEqual(['a'])
  expect(pane()).toBe(shown)
  expect(shown.textContent).toBe('b:3')
})

test('a source rebuilt on every change needs an identity, or each change is another source', async () => {
  const { setTick } = await mountPane()
  setTick(1)
  flush()
  // Without an identity the new tick is another source: the frame waits for its value.
  expect(committedSource()).toBe('a:0')
  await settle()
  expect(committedSource()).toBe('a:1')
  expect(pane()?.textContent).toBe('a:2')

  dispose?.()
  document.body.innerHTML = ''
  const keyed = await mountPane({ identity: (source) => source.key })
  keyed.setTick(1)
  flush()
  // With one, the tick is a reload of the shown source: nothing waits.
  expect(committedSource()).toBe('a:1')
  expect(pane()?.textContent).toBe('a:1')
})

test("'any' keeps the shown value through a load for another source", async () => {
  const { fallbacks, setKey } = await mountPane({ identity: 'any' })
  const shown = pane()!
  setKey('b')
  await Promise.resolve()
  expect(pane()?.textContent).toBe('a:1')
  await settle()
  expect(fallbacks).toEqual(['a'])
  expect(pane()).toBe(shown)
  expect(shown.textContent).toBe('b:2')
})

test('a sourceless resource keeps its value through a refetch', async () => {
  const fallbacks: number[] = []
  let fetches = 0
  let refetch!: () => unknown
  const Fallback = () => {
    fallbacks.push(fetches)
    return <p>Loading</p>
  }
  const Pane = () => {
    const [value, actions] = createShownResource(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      return ++fetches
    })
    refetch = actions.refetch
    return <div data-pane="">{value()}</div>
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <Loading fallback={<Fallback />}>
        <Pane />
      </Loading>
    ),
    root
  )
  await settle()
  const shown = document.querySelector('[data-pane]')!
  void refetch()
  await settle()
  expect(fallbacks).toHaveLength(1)
  expect(document.querySelector('[data-pane]')).toBe(shown)
  expect(shown.textContent).toBe('2')
})

test('suspend: false never suspends: nothing to show for the source reads undefined', async () => {
  const { fallbacks, setKey, refetch } = await mountPane({
    identity: (source) => source.key,
    suspend: false,
  })
  expect(fallbacks).toEqual([])
  const shown = pane()!
  expect(shown.textContent).toBe('a:1')
  void refetch()
  await Promise.resolve()
  // A reload of the shown source keeps the value.
  expect(shown.textContent).toBe('a:1')
  await settle()
  setKey('b')
  await Promise.resolve()
  // Another source has nothing to show yet: the panel gets undefined, never the old value.
  expect(shown.textContent).toBe('')
  await settle()
  expect(fallbacks).toEqual([])
  expect(pane()).toBe(shown)
  expect(shown.textContent).toBe('b:3')
})
