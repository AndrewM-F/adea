import { describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))
const { WorkspacePrincipalUnavailableError, resolveWorkspacePrincipal } =
  await import('../src/server/workspace-principal')
const inertDatabase = () => ({}) as never

// The resolver takes its database, auth connection, environment and clock from the caller (adea#284
// C1). A caller that does not provide them is refused as unavailable: it never falls back.
describe('workspace principal dependencies', () => {
  test('a caller without dependencies is refused as unavailable (503), never resolved by default', async () => {
    const request = new Request('https://octy.ink/api/v1/workspaces/x/tasks', {
      headers: { authorization: 'Temporary never-issued' },
    })
    const error = await resolveWorkspacePrincipal(request).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WorkspacePrincipalUnavailableError)
    expect((error as WorkspacePrincipalUnavailableError).response.status).toBe(503)
  })

  test('the account allowlist is read from the provided environment, not process.env', async () => {
    const previous = process.env.ADEA_ALLOWED_EMAILS
    delete process.env.ADEA_ALLOWED_EMAILS
    try {
      const request = new Request('https://octy.ink/api/v1/workspaces/x/tasks')
      // The provided environment carries an allowlist, so guest creation is refused. process.env has no
      // allowlist, so only the provided environment can refuse it.
      const resolution = await resolveWorkspacePrincipal(request, {
        createTemporary: true,
        dependencies: {
          authConnectionString: () => undefined,
          database: inertDatabase,
          environment: { ADEA_ALLOWED_EMAILS: 'listed@example.invalid' },
          now: () => Date.now(),
        },
      })
      expect(resolution).toBeNull()
    } finally {
      if (previous !== undefined) process.env.ADEA_ALLOWED_EMAILS = previous
    }
  })
})
