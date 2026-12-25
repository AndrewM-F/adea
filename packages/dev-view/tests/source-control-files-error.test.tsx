// A failed read of the changed files said both "could not be loaded" and "No files changed". The
// DOM is registered before the components load.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { FilesChanged } = await import('../src/source-control-app/components/files')

afterAll(() => GlobalRegistrator.unregister())

const text = (files: readonly unknown[] | undefined, error?: string) => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FilesChanged
        pr={{ id: 'gh:acme/widgets#7', headSha: 'sha-7', state: 'open' } as never}
        files={files as never}
        loading={false}
        {...(error ? { error } : {})}
        threads={[]}
        client={{} as never}
        storage={{ loadViewed: () => new Set(), loadDraft: () => undefined } as never}
        canRequestChanges
        now={0}
        layout="unified"
        actions={{} as never}
        onLayout={() => {}}
        onThread={() => {}}
        onSubmitted={() => {}}
      />
    ),
    host
  )
  const shown = host.textContent ?? ''
  dispose()
  host.remove()
  return shown
}

test('a failed read says so and does not claim that nothing changed', () => {
  const failed = text(undefined, 'The host did not answer.')
  expect(failed).toContain('Changed files could not be loaded')
  expect(failed).toContain('The host did not answer.')
  expect(failed).not.toContain('No files changed')
  expect(text([])).toContain('No files changed')
})
