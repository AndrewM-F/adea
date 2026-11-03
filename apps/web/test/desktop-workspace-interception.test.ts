import { expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import { desktopWorkspaceFailureMessage } from '../src/lib/desktop-workspace-session'

test('access interception is a service issue, never a registration requirement', () => {
  const message = desktopWorkspaceFailureMessage(
    new ApiClientError(
      'untrusted https://login.invalid/?credential=secret',
      502,
      'cloud_access_required'
    )
  )
  expect(message).toContain('service configuration issue')
  expect(message).toContain('not a request to register')
  expect(message).not.toContain('secret')
  expect(message).not.toContain('https://')
})

test('unexpected HTML and ordinary failures remain distinct and redact upstream messages', () => {
  expect(
    desktopWorkspaceFailureMessage(new ApiClientError('private', 502, 'cloud_response_invalid'))
  ).toContain('web page instead of data')
  for (const error of [
    new Error('private'),
    new ApiClientError('private', 502, 'cloud_unreachable'),
    null,
  ]) {
    expect(desktopWorkspaceFailureMessage(error)).toBe(
      'Adea could not reach the workspace service. Your local credentials are safe.'
    )
  }
})
