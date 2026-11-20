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
