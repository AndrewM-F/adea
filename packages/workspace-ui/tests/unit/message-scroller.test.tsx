import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, For } = await import('solid-js')
const { MessageScroller: SharedMessageScroller } =
  await import('@adea-ai/ui/components/composites/message-scroller')
const { MessageScroller } = await import('../../../ui/src/components/message-scroller')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function transcriptBuilds(Scroller: typeof MessageScroller) {
  let builds = 0
  const [rows, setRows] = createSignal(['a', 'b'])
  const Row = (props: { id: string }) => {
    builds += 1
    return <p data-row={props.id}>{props.id}</p>
  }
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <Scroller>
        <For each={rows()}>{(id) => <Row id={id} />}</For>
      </Scroller>
    ),
    root
  )
  setRows(['a', 'b', 'c'])
  flush()
  const result = { builds, shown: root.querySelectorAll('[data-row]').length }
  dispose()
  root.remove()
  return result
}

test('the transcript is built once, not once per read of the shared surface', () => {
  // The published surface now reads children once too; keep both paths bounded.
  expect(transcriptBuilds(SharedMessageScroller).builds).toBe(3)
  expect(transcriptBuilds(MessageScroller)).toEqual({ builds: 3, shown: 3 })
})

test('a reader at the end is at the end again when a kept view shows, and one who scrolled up stays', () => {
  const real = globalThis.IntersectionObserver
  let show: (() => void) | undefined
  globalThis.IntersectionObserver = class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      show = () => callback([{ isIntersecting: true }])
    }
    observe() {}
    disconnect() {}
  } as never
  let scroller: HTMLDivElement | undefined
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <MessageScroller ref={(element: HTMLDivElement) => (scroller = element)}>
        <p>row</p>
      </MessageScroller>
    ),
    root
  )
  try {
    let height = 1000
    Object.defineProperties(scroller!, {
      clientHeight: { get: () => 100 },
      scrollHeight: { get: () => height },
    })
    // The rows took less room while the view was hidden, and the offset went up with their end.
    scroller!.scrollTop = 700
    height = 900
    show!()
    expect(scroller!.scrollTop).toBeGreaterThanOrEqual(800)

    scroller!.scrollTop = 800
    scroller!.dispatchEvent(new Event('scroll'))
    scroller!.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    scroller!.scrollTop = 200
    scroller!.dispatchEvent(new Event('scroll'))
    show!()
    expect(scroller!.scrollTop).toBe(200)
  } finally {
    dispose()
    root.remove()
    globalThis.IntersectionObserver = real
  }
})
