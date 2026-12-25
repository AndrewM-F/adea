import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/approvals' })

const { render } = await import('@solidjs/web')
const { ApiClientError } = await import('@adea-ai/api-client')
const { ApprovalRow } = await import('../src/components/remote/remote-approvals-view')
const { remoteClient } = await import('../src/lib/remote-client')

const answer = mock(async (_workspace: string, _input: unknown): Promise<unknown> => ({}))
remoteClient().answerLeadApproval = answer as never
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === name)!
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

function mount(onDecided: () => void) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () =>
      ApprovalRow({
        approval: {
          workspaceId: 'wsp_1',
          workspaceName: 'Home',
          channelId: 'chn_1',
          channelTitle: 'Launch',
          dispatchId: 'dsp_1',
          approvalId: 'apr_1',
          prompt: 'Run it',
          effectDigest: 'sha256:a',
        },
        onDecided,
      }),
    host
  )
}

test('an answered request takes no second answer while the list is read again', async () => {
  const decided = mock(() => undefined)
  mount(decided)
  button('Approve').click()
  await settle()
  expect(decided).toHaveBeenCalledTimes(1)
  // The row stays until the new list arrives, which crosses to the machine and can take seconds.
  button('Deny').click()
  await settle()
  expect(answer).toHaveBeenCalledTimes(1)
  expect(button('Deny').disabled).toBe(true)
})

test('a refused answer can be given again', async () => {
  answer.mockClear()
  answer.mockImplementationOnce(async () => {
    throw new ApiClientError('Refused', 503, undefined as never)
  })
  mount(() => undefined)
  button('Approve').click()
  await settle()
  expect(button('Approve').disabled).toBe(false)
  button('Approve').click()
  await settle()
  expect(answer).toHaveBeenCalledTimes(2)
})

test('a request answered on another device goes, and takes no answer here', async () => {
  answer.mockClear()
  answer.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Refused'), { code: 'PI_APPROVAL_NOT_PENDING' })
  })
  const decided = mock(() => undefined)
  mount(decided)
  button('Approve').click()
  await settle()
  // The list is read again at once, not with the next poll, up to a minute later.
  expect(decided).toHaveBeenCalledTimes(1)
  expect(button('Approve').disabled).toBe(true)
  button('Deny').click()
  await settle()
  expect(answer).toHaveBeenCalledTimes(1)
})
