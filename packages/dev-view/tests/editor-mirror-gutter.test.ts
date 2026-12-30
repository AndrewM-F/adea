// The mirror's git gutter updates synchronously with document transactions and
// leaves dirty/save reporting, text, selection and accessibility attributes alone.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { ChangeSet } from '@codemirror/state'

import { until } from './until'

GlobalRegistrator.register()
const { createMirror } = await import('../src/editor/editor-mirror')
afterAll(() => GlobalRegistrator.unregister())

function gutterMarkers(parent: HTMLElement): string[] {
  return [...parent.querySelectorAll('.cm-git-change')].map((element) => element.className)
}

test('the gutter follows edits against the base, clears, and keeps the editor other contracts', async () => {
  const parent = document.createElement('div')
  document.body.append(parent)
  const docChanges: Array<{ edited: boolean; local: boolean }> = []
  const mirror = createMirror({
    parent,
    initialText: 'a\nb\nc',
    editable: true,
    label: 'example.txt',
    describedBy: 'keys-hint',
    onDocChanged: (edited, local) => docChanges.push({ edited, local }),
    onSave: () => {},
  })

  expect(gutterMarkers(parent)).toEqual([])

  // Setting the base is an effect, not a document edit: it must not mark the file dirty.
  mirror.setGitBase('a\nb\nc')
  await until(() => parent.querySelector('.cm-editor') !== null, 'editor mounted')
  expect(gutterMarkers(parent)).toEqual([])
  expect(docChanges).toEqual([])

  // A remote edit still updates the gutter without marking the edit local.
  mirror.applyRemoteChanges(ChangeSet.of({ from: 2, to: 3, insert: 'B' }, 5))
  await until(() => gutterMarkers(parent).length === 1, 'modified gutter marker')
  expect(gutterMarkers(parent)).toEqual(['cm-git-change cm-git-change--modified'])
  expect(docChanges).toEqual([{ edited: true, local: false }])
  expect(parent.querySelector('.cm-content')?.getAttribute('aria-label')).toBe('example.txt')
  expect(parent.querySelector('.cm-content')?.getAttribute('aria-describedby')).toBe('keys-hint')

  // A base matching the text clears the markers; unsetting the base removes them entirely.
  mirror.setGitBase('a\nB\nc')
  await until(() => gutterMarkers(parent).length === 0, 'cleared gutter markers')
  mirror.applyRemoteChanges(ChangeSet.of({ from: 2, to: 3, insert: 'b' }, 5))
  await until(() => gutterMarkers(parent).length === 1, 'modified marker after revert')
  mirror.setGitBase(undefined)
  await until(() => gutterMarkers(parent).length === 0, 'gutter markers removed')
  expect(mirror.getText()).toBe('a\nb\nc')
  expect(docChanges).toEqual([
    { edited: true, local: false },
    { edited: true, local: false },
  ])

  mirror.destroy()
  expect(parent.querySelector('.cm-editor')).toBeNull()
  parent.remove()
})

test('a bare carriage return stays line content for the gutter too', async () => {
  const parent = document.createElement('div')
  document.body.append(parent)
  const mirror = createMirror({
    parent,
    initialText: 'progress 10%\rprogress 100%\nnext',
    editable: true,
    onDocChanged: () => {},
    onSave: () => {},
  })
  mirror.setGitBase('progress 10%\rprogress 100%\nNEXT')
  await until(() => gutterMarkers(parent).length === 1, 'modified marker for CR content line')
  expect(gutterMarkers(parent)).toEqual(['cm-git-change cm-git-change--modified'])
  expect(mirror.getText()).toBe('progress 10%\rprogress 100%\nnext')
  mirror.destroy()
  parent.remove()
})
