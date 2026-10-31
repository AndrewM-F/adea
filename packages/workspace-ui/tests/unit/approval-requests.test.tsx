import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { ApprovalRequests } = await import('../../src/approval-requests')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

const requests = [
  { id: 'r1', kind: 'device', name: 'Pixel 9', code: 'ABCD-EFGH' },
  {
    id: 'r2',
    kind: 'member',
    name: 'Dana',
    code: 'WXYZ-0123',
    conversation: 'Launch group',
    access: 'content',
  },
] as const

const mount = (props: Parameters<typeof ApprovalRequests>[0]) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <ApprovalRequests {...props} />, root)
}

test('each request names who asks, shows the code to compare, and decides once', async () => {
  const decided: string[] = []
  mount({
    requests,
    onApprove: async (id) => decided.push(`approve:${id}`),
    onDeny: async (id) => decided.push(`deny:${id}`),
  })
  const text = document.body.textContent ?? ''
  expect(text).toContain('Pixel 9 wants to use Octy on this machine.')
  expect(text).toContain('Dana wants to read Launch group.')
  expect(text).toContain('ABCD-EFGH')
  expect(text).toContain('WXYZ-0123')
  expect(text).toContain('Read history only.')

  button('Approve Dana')!.click()
  await settle()
  button('Deny Pixel 9')!.click()
  await settle()
  expect(decided).toEqual(['approve:r2', 'deny:r1'])
})

test('a failed decision keeps the row and says so', async () => {
  mount({
    requests: [requests[0]],
    onApprove: async () => {
      throw new Error('offline')
    },
    onDeny: async () => undefined,
  })
  button('Approve Pixel 9')!.click()
  await settle()
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'That did not work. Try again.'
  )
  expect(button('Approve Pixel 9')).not.toBeNull()
})

test('no requests renders nothing', () => {
  mount({ requests: [], onApprove: async () => undefined, onDeny: async () => undefined })
  expect(document.querySelector('[aria-label="Requests"]')).toBeNull()
})
