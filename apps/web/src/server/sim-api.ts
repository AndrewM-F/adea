import { createSimApi } from './sim-http'
import { desktopTrustedOrigins, withDesktopWorkspaceCors } from './desktop-workspace'
import { createSimDatabaseApplicationApi } from './sim-launch-service'

/** Explicit, opt-in app composition. The existing route below does not call this factory. */
export async function createConfiguredSimApi(request: Request, frameOrigin: string) {
  const trustedHostOrigins = [new URL(request.url).origin, ...desktopTrustedOrigins()]
  try {
    const [{ applicationDatabase }, { resolveWorkspacePrincipal }, { authorizeWorkspace }] =
      await Promise.all([
        import('./database'),
        import('./workspace-principal'),
        import('./workspace-authorization'),
      ])
    return await createSimDatabaseApplicationApi({
      frameOrigin,
      trustedHostOrigins,
      database: applicationDatabase(),
      resolvePrincipal: async (incoming) => {
        const resolution = await resolveWorkspacePrincipal(incoming, { createTemporary: false })
        return resolution && !resolution.temporary ? resolution.principal : null
      },
      authorizeWorkspace: async (principal, action, workspaceId) =>
        (await authorizeWorkspace(principal, action, workspaceId)).allowed,
    })
  } catch {
    return createSimApi({ frameOrigin, trustedHostOrigins })
  }
}

/**
 * Production stays closed until an approved entitlement authority and durable
 * code/session stores are supplied. A configured hostname alone grants nothing.
 * The local acceptance service composes the same HTTP boundary with explicit fixtures.
 */
function api(request: Request) {
  return createSimApi({
    frameOrigin: process.env.ADEA_SIM_ORIGIN,
    trustedHostOrigins: [new URL(request.url).origin, ...desktopTrustedOrigins()],
  })
}

export function simConfiguration(request: Request) {
  return withDesktopWorkspaceCors(api(request).configuration(), request)
}

export async function simLaunch(request: Request) {
  return withDesktopWorkspaceCors(await api(request).launch(request), request)
}
