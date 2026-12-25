// The invitation page (`/invite#token=…`): what it says when an answer does not come, and what it
// keeps. The routes behind it are answered through `fetch`, so the page's own client is the real one.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/invite' })

const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { AcceptInvitation } = await import('../src/components/accept-invitation')

const TOKEN = 'A'.repeat(43)
const preview = {
  alreadyMember: false,
  expiresAt: '2026-10-20T00:00:00.000Z',
  memberCount: 4,
  ownerName: 'Acme Ops',
  role: 'member',
  workspaceName: 'Acme',
}
const unauthenticated = () => Response.json({ code: 'unauthenticated' }, { status: 401 })
const refused = () => Response.json({ code: 'workspace_unavailable' }, { status: 404 })

let signedIn: object | null = null
let dispose: (() => void) | undefined
let answers: Record<'preview' | 'accept', () => Response>
const fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/auth/get-session')) return Response.json(signedIn)
  return answers[url.endsWith('/accept') ? 'accept' : 'preview']()
}) as typeof fetch)

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  sessionStorage.clear()
  signedIn = null
})
afterAll(async () => {
  fetched.mockRestore()
  await GlobalRegistrator.unregister()
})

async function open(outcome: Partial<typeof answers>, fragment = `#token=${TOKEN}`) {
  answers = { preview: () => Response.json(preview), accept: refused, ...outcome }
  window.location.hash = fragment
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <AgentHqQueryProvider>
        <AcceptInvitation />
      </AgentHqQueryProvider>
    ),
    host
  )
}

async function heading(text: string) {
  const deadline = Date.now() + 3000
  for (;;) {
    if (document.querySelector('h1')?.textContent?.includes(text)) return
    if (Date.now() > deadline)
      throw new Error(`No "${text}"; the page says: ${document.body.textContent}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
async function press(name: string) {
  const deadline = Date.now() + 3000
  for (;;) {
    const button = [...document.querySelectorAll('button')].find(
      (element) => element.textContent?.trim() === name && !element.disabled
    )
    if (button) return button.click()
    if (Date.now() > deadline) throw new Error(`No "${name}" to press`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test.each([
  ['the server fails', () => new Response('Unavailable', { status: 503 })],
  [
    'the network drops',
    () => {
      throw new TypeError('Failed to fetch')
    },
  ],
])('an invitation is still good after accepting it while %s', async (_name, accept) => {
  await open({ accept })
  await press('Accept invitation')
  await heading('could not be checked')
  await press('Try again')
  await heading('You’ve been invited to Acme')
})

test('an invitation the server refuses says every reason it may have, and is forgotten', async () => {
  await open({ preview: refused })
  await heading('This invitation can’t be used')
  expect(document.body.textContent).toContain('sent to another email')
  expect(sessionStorage.length).toBe(0)
})

test('a tab that never had the link asks for it instead of calling the invitation used up', async () => {
  // The verification email of a new account opens here in a tab of its own.
  await open({}, '')
  await heading('Open your invitation link again')
  expect(document.body.textContent).not.toContain('expired')
})

test('each answer gives focus to the title that replaced the page', async () => {
  let status = 503
  await open({ preview: () => Response.json({ code: 'refused' }, { status }) })
  await heading('could not be checked')
  expect(document.activeElement).toBe(document.querySelector('h1'))

  status = 404
  const again = document.querySelector('button')!
  again.focus()
  again.click()
  await heading('This invitation can’t be used')
  expect(document.activeElement).toBe(document.querySelector('h1'))
})

test('an account without access is told so, not sent to sign in as itself again', async () => {
  await open({ preview: unauthenticated })
  await heading('Sign in to join')
  dispose?.()
  document.body.replaceChildren()

  signedIn = { user: { id: 'person' }, session: { id: 'session' } }
  await open({ preview: unauthenticated })
  await heading('ADEA is in early access')
  // The link is kept for the account the person signs in with next.
  expect(document.querySelector('a')?.getAttribute('href')).toBe('/auth/sign-in?returnTo=%2Finvite')
  expect(sessionStorage.length).toBe(1)
})
