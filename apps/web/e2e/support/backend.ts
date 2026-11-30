// The app's own HTTP API, called in the test's browser session.
//
// Use it to arrange state a test is not about (a second workspace to switch to, an archived one
// to restore) so the journey under test starts where it should. Never use it to assert what the
// UI should have done: read that from the page.
import { expect, type APIRequestContext } from '@playwright/test'

export type WorkspaceSummary = Readonly<{ id: string; name: string; isPersonal?: boolean }>

export class Backend {
  constructor(private readonly request: APIRequestContext) {}

  /** Mints the session's temporary principal and its protected Home workspace. Idempotent. */
  async bootstrap(): Promise<{
    activeWorkspace: WorkspaceSummary
    workspaces: WorkspaceSummary[]
  }> {
    const response = await this.request.post('/api/workspaces/bootstrap')
    expect(response.ok(), `bootstrap: ${response.status()}`).toBe(true)
    return (await response.json()) as {
      activeWorkspace: WorkspaceSummary
      workspaces: WorkspaceSummary[]
    }
  }

  /** Creates a workspace the session owns and returns its id. */
  async createWorkspace(name: string, scene: 'work' | 'home' = 'work'): Promise<string> {
    await this.bootstrap()
    const response = await this.request.post('/api/workspaces', {
      data: { name, scene },
      headers: { 'Idempotency-Key': crypto.randomUUID() },
    })
    expect(response.ok(), `create workspace "${name}": ${response.status()}`).toBe(true)
    const body = (await response.json()) as { workspace?: { id: string }; id?: string }
    const id = body.workspace?.id ?? body.id
    if (!id) throw new Error(`create workspace "${name}" returned no id`)
    return id
  }

  async workspaces(): Promise<WorkspaceSummary[]> {
    return (await this.bootstrap()).workspaces
  }
}
