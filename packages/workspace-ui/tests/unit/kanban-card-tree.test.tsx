/** A card an app draws: its buttons act on the task, and its words stay inside the card. */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ComponentNode } from '@adea-ai/app-sdk/define'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { KanbanCardTree } = await import('../../src/kanban-card-tree')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const tree: ComponentNode = {
  type: 'stack',
  children: [
    { type: 'title' },
    { type: 'badge', value: { field: 'project' } },
    { type: 'text', value: { field: 'objective' } },
    { type: 'button', action: 'start', label: 'Go' },
    { type: 'button', action: 'open', label: 'Details' },
  ],
}

function mountCard() {
  const did: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <KanbanCardTree
        app="dev.example.card"
        taskId="task-1"
        tree={tree}
        card={{
          field: (name) => name,
          objective: () => 'objective',
          badge: () => ({ variant: 'info', icon: undefined }),
          canStart: () => true,
          open: () => did.push('open'),
          start: () => did.push('start'),
        }}
      />
    ),
    root
  )
  const button = (label: string) =>
    [...root.querySelectorAll('button')].find((node) => node.textContent === label)!
  return { button, did, root }
}

test('the title and buttons act on the task', () => {
  const { button, did } = mountCard()
  button('Go').click()
  button('Details').click()
  button('title').click()
  expect(did).toEqual(['start', 'open', 'open'])
})

test('a long name ends in an ellipsis or wraps instead of running past the card', () => {
  const { button, root } = mountCard()
  const project = [...root.querySelectorAll('span')].find((node) => node.textContent === 'project')!
  const label = [...root.querySelectorAll('.truncate')].map((node) => node.textContent)
  expect(label).toContain('project')
  expect(project.closest('.max-w-full')).not.toBeNull()
  expect(label).toContain('Go')
  expect(button('Go').className).toContain('max-w-full')
  const text = [...root.querySelectorAll('.wrap-anywhere')].map((node) => node.textContent)
  expect(text).toContain('objective')
})
