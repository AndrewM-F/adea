import type { Plugin, ResolveModulePreloadDependenciesFn } from 'vite'

/** A dynamic import runs only after its host's static module graph has loaded.
 * Keep the target and every new dependency, including styles, in Vite's order. */
export function desktopPreloadDependencies(): Plugin {
  return {
    name: 'adea-desktop-static-imports',
    // Vite writes the preload table after hashing. Give the changed tables new
    // URLs even when the imported modules themselves are unchanged.
    augmentChunkHash(chunk) {
      if (this.environment.name === 'client' && chunk.dynamicImports.length > 0)
        return 'desktop-static-preloads-v1'
    },
    generateBundle: {
      order: 'pre',
      handler(_options, bundle) {
        if (this.environment.name !== 'client') return
        const preload = this.environment.config.build.modulePreload
        if (!preload) return
        const imports = new Map<string, readonly string[]>()
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === 'chunk') imports.set(chunk.fileName, chunk.imports)
        }
        // Bind the resolver to this output graph before Vite generates import hints.
        preload.resolveDependencies = desktopPreloadResolver(imports)
      },
    },
  }
}

export function desktopPreloadResolver(
  imports: ReadonlyMap<string, readonly string[]>
): ResolveModulePreloadDependenciesFn {
  return (target, dependencies, { hostId, hostType }) => {
    if (hostType !== 'js' || !imports.has(hostId)) return dependencies
    const loaded = new Set<string>()
    function visit(file: string) {
      if (loaded.has(file)) return
      loaded.add(file)
      for (const dependency of imports.get(file) ?? []) visit(dependency)
    }
    visit(hostId)
    return dependencies.filter(
      (file) => file === target || !file.endsWith('.js') || !loaded.has(file)
    )
  }
}
