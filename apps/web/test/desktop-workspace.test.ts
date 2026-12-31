import { describe, expect, test } from 'bun:test'

import {
  applyDesktopWorkspaceCors,
  desktopTrustedOrigins,
  desktopWorkspacePreflight,
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
  rejectUntrustedDesktopWorkspaceRequest,
  trustedDesktopWorkspaceRequest,
} from '../src/server/desktop-workspace'

const SHELL_ORIGIN = 'http://127.0.0.1:4789'
const trustedOrigins = [SHELL_ORIGIN, 'http://127.0.0.1:1420']

function request(origin: string, client = 'desktop') {
  return new Request('https://hq.example/api/workspaces/bootstrap', {
    headers: { origin, 'x-adea-client': client },
    method: 'POST',
  })
}

describe('desktop workspace HTTP boundary', () => {
  test('trusts the shell loopback origin and the fixed local development origin', () => {
    const origins = desktopTrustedOrigins({ NODE_ENV: 'production' })

    // The Electrobun shell's page origin comes first as the live desktop origin.
    expect(origins[0]).toBe(SHELL_ORIGIN)
    expect(origins).toContain('http://127.0.0.1:1420')
    expect(
      desktopTrustedOrigins({
        DESKTOP_AUTH_TRUSTED_ORIGINS: SHELL_ORIGIN,
        NODE_ENV: 'production',
      })
    ).toContain('http://127.0.0.1:1420')
  })

  test('trusts the live development shell origin, and only that extra port', () => {
    const live = 'http://127.0.0.1:4799'
    for (const environment of [
      { NODE_ENV: 'production' },
      { DESKTOP_AUTH_TRUSTED_ORIGINS: SHELL_ORIGIN, NODE_ENV: 'production' },
    ])
      expect(desktopTrustedOrigins(environment)).toContain(live)
    const origins = desktopTrustedOrigins({ NODE_ENV: 'production' })
    expect(origins).toEqual([SHELL_ORIGIN, 'http://127.0.0.1:1420', live])
    // A marked request from the live shell passes the workspace boundary.
    expect(trustedDesktopWorkspaceRequest(request(live), origins)).toBe(true)
    expect(rejectUntrustedDesktopWorkspaceRequest(request(live), origins)).toBeNull()
    expect(trustedDesktopWorkspaceRequest(request('http://127.0.0.1:4800'), origins)).toBe(false)
  })

  test('refuses a non-HTTP scheme in configured origins', () => {
    expect(() =>
      desktopTrustedOrigins({
        DESKTOP_AUTH_TRUSTED_ORIGINS: 'app://localhost',
        NODE_ENV: 'production',
      })
    ).toThrow('Desktop auth trusted origins are invalid')
  })

  test('parses the configured origins once per value, and never keeps an invalid one (adea#324)', () => {
    const configured = { DESKTOP_AUTH_TRUSTED_ORIGINS: SHELL_ORIGIN, NODE_ENV: 'production' }
    const first = desktopTrustedOrigins(configured)
    expect(desktopTrustedOrigins({ ...configured })).toBe(first)
    const other = desktopTrustedOrigins({ NODE_ENV: 'production' })
    expect(other).not.toBe(first)
    expect(() =>
      desktopTrustedOrigins({ DESKTOP_AUTH_TRUSTED_ORIGINS: 'app://localhost' })
    ).toThrow('Desktop auth trusted origins are invalid')
    expect(() =>
      desktopTrustedOrigins({ DESKTOP_AUTH_TRUSTED_ORIGINS: 'app://localhost' })
    ).toThrow('Desktop auth trusted origins are invalid')
    expect(desktopTrustedOrigins(configured)).toEqual(first)
  })

  test('recognizes only an explicitly marked request from a trusted packaged origin', () => {
    expect(trustedDesktopWorkspaceRequest(request(SHELL_ORIGIN), trustedOrigins)).toBe(true)
    expect(
      trustedDesktopWorkspaceRequest(request('https://hq.example', 'browser'), trustedOrigins)
    ).toBe(false)
    expect(trustedDesktopWorkspaceRequest(request('https://evil.example'), trustedOrigins)).toBe(
      false
    )
  })

  test('rejects untrusted desktop markers before workspace provisioning', async () => {
    expect(rejectUntrustedDesktopWorkspaceRequest(request(SHELL_ORIGIN), trustedOrigins)).toBeNull()
    const rejected = rejectUntrustedDesktopWorkspaceRequest(
      request('https://evil.example'),
      trustedOrigins
    )
    expect(rejected?.status).toBe(403)
    expect(rejected?.headers.get('access-control-allow-origin')).toBeNull()
    expect(await rejected?.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
  })

  test('limits preflight and response CORS to trusted desktop origins', () => {
    const preflight = desktopWorkspacePreflight(request(SHELL_ORIGIN), trustedOrigins)
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
    expect(preflight.headers.get('access-control-allow-headers')).toContain(
      'X-Adea-Temporary-Session'
    )

    const response = applyDesktopWorkspaceCors(
      Response.json({ ok: true }),
      request(SHELL_ORIGIN),
      trustedOrigins
    )
    expect(response.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
    expect(response.headers.get('vary')).toContain('Origin')

    const untrustedPreflight = desktopWorkspacePreflight(
      request('https://evil.example'),
      trustedOrigins
    )
    expect(untrustedPreflight.status).toBe(403)
    expect(untrustedPreflight.headers.get('access-control-allow-origin')).toBeNull()
  })
})

const limited = () => new Response(null, { headers: { 'Retry-After': '30' }, status: 429 })

describe('desktop workspace requests under the configured origins', () => {
  test('the guard lets the shell through and refuses a page that claims to be it', async () => {
    const environment = { NODE_ENV: 'production' } as NodeJS.ProcessEnv
    expect(guardDesktopWorkspaceRequest(request(SHELL_ORIGIN), environment)).toBeNull()
    const refused = guardDesktopWorkspaceRequest(request('https://evil.example'), environment)
    expect(refused?.status).toBe(403)
    expect(refused?.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('a preflight is answered for the shell only', () => {
    expect(
      handleDesktopWorkspacePreflight(request(SHELL_ORIGIN)).headers.get(
        'access-control-allow-origin'
      )
    ).toBe(SHELL_ORIGIN)
    expect(
      handleDesktopWorkspacePreflight(request('https://evil.example')).headers.get(
        'access-control-allow-origin'
      )
    ).toBeNull()
  })

  test('the desktop can read how long to wait before it asks again', () => {
    const shared = applyDesktopWorkspaceCors(limited(), request(SHELL_ORIGIN), trustedOrigins)
    expect(shared.headers.get('access-control-expose-headers')).toBe('Retry-After')
    const other = applyDesktopWorkspaceCors(
      limited(),
      request('https://evil.example'),
      trustedOrigins
    )
    expect(other.headers.get('access-control-expose-headers')).toBeNull()
  })
})
