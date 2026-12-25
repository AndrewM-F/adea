// The New workspace dialog on a desktop with no account: the form could only fail there, so the
// dialog says what a second workspace needs and offers it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { CreateWorkspaceDialog } = await import('../../src/create-workspace-dialogs')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(onSignIn?: () => void) {
  const calls: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(
    render(
      () => (
        <CreateWorkspaceDialog
          busy={false}
          open
          onClose={() => calls.push('close')}
          onCreate={async () => void calls.push('create')}
          {...(onSignIn ? { onSignIn } : {})}
        />
      ),
      root
    )
  )
  return calls
}
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === name)

test('signed out, New workspace offers the sign-in it needs instead of a form that fails', () => {
  let signIns = 0
  const calls = mount(() => void (signIns += 1))
  expect(document.body.textContent).toContain('More workspaces need an ADEA account.')
  expect(document.querySelector('input')).toBeNull()
  button('Sign in')!.click()
  expect(signIns).toBe(1)
  expect(calls).toEqual(['close'])
})

test('with an account, New workspace asks for a name', () => {
  mount()
  expect(document.querySelector('input[name="name"]')).not.toBeNull()
  expect(button('Sign in')).toBeUndefined()
})
