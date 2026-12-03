// The Customize pins in a narrow composer: each trigger leads with an icon, so it can fold to that
// icon (app-ui base.css hides `[data-control-label]` under the composer's container breakpoint),
// and names its full choice in a tooltip. The harness and model selector's trigger draws the
// selected model's harness mark, which needs the selector's options to keep one identity between
// reads. The DOM is registered before the components load.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatComposer } = await import('../src/chat/chat-composer')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

const conversation = {
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'ready',
  archived: false,
  projection: 'chat',
  generation: 1,
  version: 1,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
}

function mount(customization: Record<string, unknown>, mode: 'auto' | 'customize' = 'customize') {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ChatComposer
          conversation={conversation as never}
          createPasteBlockId={() => 'block'}
          mode={mode}
          decisionRequest={(() => ({})) as never}
          decisionConsumer={
            { client: { resolve: async () => ({}) }, onResolved: async () => {} } as never
          }
          customization={customization as never}
        />
      ),
      host
    )
  )
  flush()
  const pins = host.querySelector('[aria-label="Launch pins"]')
  if (!pins) throw new Error('no launch pins')
  return pins
}

const trigger = (pins: Element, name: RegExp) => {
  const button = Array.from(pins.querySelectorAll('button')).find((element) =>
    name.test(element.getAttribute('aria-label') ?? '')
  )
  if (!button) throw new Error(`no trigger named ${name}`)
  return button
}

test('the harness and model trigger wears the selected harness mark and names the model', () => {
  const pins = mount({
    harnessOptions: [],
    modelOptions: [],
    harnessModels: [
      { id: 'pi', label: 'Pi', models: [{ id: 'pi-model', label: 'Pi model' }] },
      {
        id: 'claude-code',
        label: 'Claude Code',
        models: [{ id: 'sonnet', label: 'A long Claude model name' }],
      },
    ],
    harnessId: 'claude-code',
    modelId: 'sonnet',
    effortOptions: [{ id: 'high', label: 'High' }],
    effortId: 'high',
  })
  const model = trigger(pins, /^Model: /)
  expect(model.getAttribute('aria-label')).toBe('Model: A long Claude model name')
  expect(model.getAttribute('title')).toBe('Model: A long Claude model name')
  expect(model.querySelector('[data-harness-mark="claude-code"]')).not.toBeNull()
  // The icon leads and the name is the label a narrow composer folds away.
  expect(model.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
  expect(model.querySelector('[data-control-label]')?.textContent).toBe('A long Claude model name')

  const effort = trigger(pins, /^Reasoning: /)
  expect(effort.getAttribute('title')).toBe('Reasoning: High')
  expect(effort.firstElementChild?.tagName.toLowerCase()).toBe('svg')
  expect(effort.querySelector('[data-control-label]')?.textContent).toBe('High')
})

test('the plain model trigger leads with a model icon once a model is pinned', () => {
  const pins = mount({
    harnessOptions: [{ id: 'pi', label: 'Pi' }],
    modelOptions: [{ id: 'model-1', label: 'Fixture model one', provider: 'Fixture' }],
    harnessId: 'pi',
    modelId: 'model-1',
    onModelChange: () => {},
  })
  const model = trigger(pins, /^Model: /)
  expect(model.getAttribute('title')).toBe('Model: Fixture model one')
  expect(model.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
  expect(model.querySelector('svg')).not.toBeNull()
  expect(trigger(pins, /^Harness: /).getAttribute('title')).toBe('Harness: Pi')
})

test('Auto shows the pins too, each at its default, as Customize would launch without a pick', () => {
  const pins = mount(
    {
      harnessOptions: [{ id: 'pi', label: 'Pi' }],
      modelOptions: [{ id: 'model-1', label: 'Fixture model one', provider: 'Fixture' }],
      effortOptions: [
        { id: 'low', label: 'Low' },
        { id: 'medium', label: 'Medium' },
        { id: 'high', label: 'High' },
      ],
      // A level alone is no pick: the launch stays Auto.
      effortId: 'high',
      onHarnessChange: () => {},
      onModelChange: () => {},
      onEffortChange: () => {},
    },
    'auto'
  )
  expect(trigger(pins, /^Harness: /).getAttribute('title')).toBe('Harness: Control Plane default')
  expect(trigger(pins, /^Reasoning: /).getAttribute('title')).toBe('Reasoning: Medium')
})

// Mac check of !885: Dev chat draws Agent view's pills and nothing else, so there is no Mode pill to
// turn Customize on: a pick the host already holds (the last one on this device) is the launch's.
test('a pick the host holds shows and launches as Customize, with no Agent or Mode pill', () => {
  const pins = mount(
    {
      harnessOptions: [{ id: 'pi', label: 'Pi' }],
      modelOptions: [{ id: 'model-1', label: 'Fixture model one', provider: 'Fixture' }],
      harnessId: 'pi',
      modelId: 'model-1',
      onHarnessChange: () => {},
      onModelChange: () => {},
    },
    'auto'
  )
  expect(trigger(pins, /^Harness: /).getAttribute('title')).toBe('Harness: Pi')
  expect(trigger(pins, /^Model: /).getAttribute('title')).toBe('Model: Fixture model one')
  const labels = [...document.querySelectorAll('[aria-label]')].map((element) =>
    element.getAttribute('aria-label')
  )
  expect(labels.some((label) => label?.startsWith('Mode:') || label?.startsWith('Agent:'))).toBe(
    false
  )
  expect(document.querySelector('textarea')?.getAttribute('placeholder')).toBe('Type something...')
})
