// The disposable workspace API and desktop bridge the hosted-Sim desktop checks run the
// actual built UI against. Nothing here grants native authority or reaches a cloud.
import type { BrowserContext } from '@playwright/test'

export const simWorkspace = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Local Sim qualification',
  scene: 'home',
  accent: null,
  logo: { kind: 'monogram' },
  sortOrder: 0,
  version: 1,
  updatedAt: '2026-10-17T00:00:00Z',
}
export const simTemporaryCredential = `adea_tmp_${'c'.repeat(43)}`

/** Answer the workspace and account routes the UI reads; undefined for anything else. */
export function stubWorkspaceApi(path: string): Response | undefined {
  if (path === '/api/workspaces/bootstrap')
    return Response.json({
      activeWorkspace: simWorkspace,
      principal: { temporary: true, userId: '00000000-0000-4000-8000-000000000001' },
      temporaryCredential: simTemporaryCredential,
      workspaces: [simWorkspace],
    })
  if (path === '/api/workspaces') return Response.json([simWorkspace])
  if (path === '/api/v1/account/summary') return Response.json({ workspaces: [] })
  if (path.startsWith('/api/v1/account/agents')) return Response.json({ agents: [] })
  if (path.startsWith('/api/v1/account/conversations')) return Response.json({ conversations: [] })
  if (path.endsWith('/events'))
    return new Response('', { headers: { 'content-type': 'text/event-stream' } })
  if (path.startsWith('/api/')) {
    if (path.endsWith('/read-state')) return Response.json({ readState: [] })
    if (
      ['/projects', '/agents', '/tasks', '/channels', '/artifacts'].some((suffix) =>
        path.endsWith(suffix)
      )
    )
      return Response.json([])
    return Response.json({})
  }
  return undefined
}

/** A desktop bridge that answers the boot reads with nothing and refuses native authority. */
export function installDesktopBridgeStub(context: BrowserContext) {
  return context.addInitScript(() => {
    const win = window as unknown as { __adeaDesktop: unknown }
    win.__adeaDesktop = {
      invoke: async (command: string) => {
        if (command === 'adea_app_version') return 'local-fixture'
        if (
          command === 'desktop_user_session_load' ||
          command === 'desktop_auth_take_callback' ||
          command === 'desktop_temporary_workspace_load' ||
          command === 'desktop_temporary_workspace_save' ||
          command === 'local_content_authorize_workspace'
        )
          return null
        throw new Error('Local fixture supplies no native authority')
      },
      listen: async () => () => {},
    }
  })
}
