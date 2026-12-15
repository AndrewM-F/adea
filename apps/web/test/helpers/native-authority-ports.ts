import { Effect } from 'effect'

/** Keep the existing fake port's results and errors while exercising native route composition. */
export function withNativeAuthorityPorts(factory: () => Record<string, unknown>) {
  return () => {
    const ports = factory()
    const native = { ...ports }
    for (const name of [
      'resolveWorkspacePrincipal',
      'resolveOrProvisionDesktopPrincipal',
      'authorizeWorkspace',
      'authorizeConversationWrite',
      'attestedLeadAnswers',
      'publishRelayKeyring',
      'relayEnvelope',
      'relayObject',
      'relayAccess',
      'proxyMarketplaceCatalog',
      'proxyMarketplaceInstallations',
      'proxyMarketplaceInstall',
      'proxyMarketplaceInstallationGet',
      'proxyMarketplaceUninstall',
      'initializeControlPlaneProjectState',
    ]) {
      const port = ports[name]
      const effectName = `${name}Effect`
      if (typeof port === 'function') {
        native[effectName] = (...args: unknown[]) =>
          Effect.uninterruptible(
            Effect.promise(async () => Reflect.apply(port, ports, args) as unknown)
          )
      }
    }
    const relayObject = ports.relayObject
    if (typeof relayObject === 'function') {
      native.relayObjectResponseEffect = (...args: unknown[]) =>
        Effect.acquireRelease(
          Effect.promise(async () => Reflect.apply(relayObject, ports, args) as Response),
          (response) =>
            Effect.promise(async () => {
              if (response.body && !response.bodyUsed)
                await response.body.cancel().catch(() => undefined)
            })
        )
    }
    for (const factoryName of ['createLeadTurnProduct', 'applicationManagementOperations']) {
      const createProduct = ports[factoryName]
      if (typeof createProduct !== 'function') continue
      native[`${factoryName}Effect`] = (...args: unknown[]) => {
        const product = Reflect.apply(createProduct, ports, args) as Record<string, unknown>
        return Object.fromEntries(
          Object.entries(product).map(([name, port]) => [
            name,
            name === 'project' || typeof port !== 'function'
              ? port
              : (...parameters: unknown[]) =>
                  Effect.uninterruptible(
                    Effect.promise(async () => Reflect.apply(port, product, parameters) as unknown)
                  ),
          ])
        )
      }
    }
    return native
  }
}
