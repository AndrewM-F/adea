import { expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))
const { externalAgentSharedFileDownloadResponse, externalAgentSharedFileUploadResponse } =
  await import('../src/server/external-agent-files')

test('a malformed download token is refused before any lookup', async () => {
  const response = await externalAgentSharedFileDownloadResponse(
    new Request('https://octy.ink/api/external-agent-files/nope'),
    null as never,
    'nope'
  )
  expect(response.status).toBe(404)
})

test('an upload for a malformed connection is refused', async () => {
  const response = await externalAgentSharedFileUploadResponse(
    new Request('https://octy.ink/api/v1/account/external-agents/bad/files', {
      method: 'POST',
      body: JSON.stringify({ name: 'a.txt', contentBase64: 'YQ==' }),
    }),
    null as never,
    { userId: 'user' } as never,
    'bad'
  )
  expect(response.status).toBe(404)
})

test('an upload without a signed-in person is refused', async () => {
  const response = await externalAgentSharedFileUploadResponse(
    new Request('https://octy.ink/api/v1/account/external-agents/bad/files', { method: 'POST' }),
    null as never,
    undefined,
    '00000000-0000-4000-8000-000000000000'
  )
  expect(response.status).toBe(401)
})
