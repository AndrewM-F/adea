// The composer's own width decides when its control pills (lead model, reasoning, who pays) fold
// to their icons: the section is the `composer` query container that app-ui base.css answers to,
// so a slim conversation pane folds them even in a wide window.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MessageComposer } = await import('../../src/message-composer')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the message composer is the container its control pills fold against', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="channel-1"
        draft=""
        onDraftChange={() => {}}
        onSubmit={async () => undefined}
        controls={<span data-testid="controls" />}
      />
    ),
    root
  )
  const section = root.querySelector('section[aria-label="Message composer"]')
  expect(section?.classList.contains('@container/composer')).toBe(true)
  expect(section?.querySelector('[data-testid="controls"]')).not.toBeNull()
})
