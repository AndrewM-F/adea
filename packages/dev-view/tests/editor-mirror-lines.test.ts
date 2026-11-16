// The editor keeps a file's bytes: CodeMirror breaks lines at LF only, so a
// bare carriage return the document model kept as content is not turned into
// a new line (and saved back as LF). The DOM is registered before CodeMirror
// loads.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createMirror } = await import('../src/editor/editor-mirror')

afterAll(() => GlobalRegistrator.unregister())

test('a bare carriage return stays inside its line', () => {
  const parent = document.createElement('div')
  document.body.append(parent)
  const mirror = createMirror({
    parent,
    initialText: 'progress 10%\rprogress 100%\nnext\r',
    editable: true,
    onDocChanged: () => {},
    onSave: () => {},
  })
  expect(mirror.getText()).toBe('progress 10%\rprogress 100%\nnext\r')
  mirror.destroy()
  parent.remove()
})
