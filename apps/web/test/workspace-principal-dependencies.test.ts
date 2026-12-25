import { describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

mock.module('server-only', () => ({}))
const { WorkspacePrincipalUnavailableError, principalFailureLog, resolveWorkspacePrincipal } =
  await import('../src/server/workspace-principal')
const inertDatabase = () => ({}) as never
const unusedBudget = () => Effect.die(new Error('no guest is created here'))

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
          takeGuestCreation: unusedBudget,
        },
      })
      expect(resolution).toBeNull()
    } finally {
      if (previous !== undefined) process.env.ADEA_ALLOWED_EMAILS = previous
    }
  })

  test('a failed lookup logs the database code and limit, never a statement or its parameters', async () => {
    const limit = Object.assign(new Error('daily query limit exceeded'), { code: '58000' })
    const failed = new Error('Failed query: select secret\nparams: person@example.invalid', {
      cause: limit,
    })
    const logged: unknown[] = []
    const consoleError = console.error
    console.error = (line: unknown) => logged.push(line)
    try {
      const error = await resolveWorkspacePrincipal(
        new Request('https://octy.ink/api/v1/workspaces/x/tasks', {
          headers: { authorization: 'Desktop opaque' },
        }),
        {
          dependencies: {
            authConnectionString: () => undefined,
            database: () => {
              throw failed
            },
            environment: {},
            now: () => Date.now(),
            takeGuestCreation: unusedBudget,
          },
        }
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(WorkspacePrincipalUnavailableError)
    } finally {
      console.error = consoleError
    }
    expect(logged.map((line) => JSON.parse(String(line)))).toEqual([
      {
        event: 'principal_unavailable',
        name: 'Error',
        code: '58000',
        message: 'daily query limit exceeded',
      },
    ])
    // A row's own error can quote its values, so only the code is kept.
    const row = Object.assign(new Error('Key (email)=(person@example.invalid)'), { code: '23505' })
    expect(principalFailureLog(row)).toEqual({
      event: 'principal_unavailable',
      name: 'Error',
      code: '23505',
    })
    expect(principalFailureLog(failed.message)).toEqual({
      event: 'principal_unavailable',
      name: 'unknown',
    })
  })
})
