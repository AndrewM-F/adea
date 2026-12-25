/** Client dependency boundary shared by the Vite plugin and regression tests. */
export function forbiddenClientModule(id: string): boolean {
  const path = id.replaceAll('\\', '/')
  return (
    /\/node_modules\/next\//.test(path) ||
    /(?:^|\/)next\/(?:dist|server|headers|navigation)(?:[/.?]|$)/.test(path) ||
    /(?:^|\/)server-only(?:\/|$|\?)/.test(path) ||
    /\/packages\/db\/(?:src|dist)\//.test(path) ||
    /\/@adea-ai\/db\//.test(path) ||
    // The published Control Plane client and schemas are host-only packages. The exceptions are
    // three pure modules the browser's device relay uses: the canonical-JSON digest helper, the
    // device-sync wire schemas (zod only, no other import) that Agent view's Synced section reads
    // the encrypted log through, and the shared primitive schemas (digests, timestamps) both of
    // those and the runtime gateway protocol import.
    /\/@adea-ai\/(?:sdk|contracts)\/(?!dist\/(?:canonical-json|device-sync|primitives)\.js$)/.test(
      path
    ) ||
    /\/apps\/web\/src\/server\//.test(path) ||
    // Effect is the server runtime (adea#284); no Effect runtime crosses into the browser.
    /\/node_modules\/(?:effect|@effect\/[^/]+)\//.test(path) ||
    /\/packages\/auth\/(?:src|dist)\/(?:server|start|desktop-server|desktop-http-server|config|security|better-auth-server)\./.test(
      path
    ) ||
    /\/@adea-ai\/auth\/(?:src|dist)\/(?:server|start|desktop-server|desktop-http-server|config|security|better-auth-server)\./.test(
      path
    ) ||
    // Better Auth's server-only entry points (the framework-neutral client stays
    // allowed through `better-auth/client`).
    /\/node_modules\/better-auth\/(?:dist\/)?(?:api|adapters|db|cookies|test-utils)\//.test(path) ||
    /\/node_modules\/better-auth\/dist\/index\./.test(path) ||
    /\/apps\/web\/src\/start\/worker\.ts/.test(path) ||
    // One Solid UI stack: the React runtime and the React-only libraries it
    // replaced must never re-enter the browser graph.
    /\/node_modules\/(?:react|react-dom|scheduler)\//.test(path) ||
    /\/node_modules\/@types\/react(?:-dom)?\//.test(path) ||
    /\/node_modules\/@(?:radix-ui|base-ui)\//.test(path) ||
    /\/node_modules\/(?:next-themes|nuqs|lucide-react)\//.test(path) ||
    /\/node_modules\/@tanstack\/react-(?:query|router|start|store)\//.test(path)
  )
}

/** Native-only hosts must be absent from the rendered production web graph. */
export function desktopOnlyClientModule(id: string): boolean {
  const path = id.replaceAll('\\', '/')
  return (
    /\/apps\/web\/src\/components\/(?:desktop-workspace-entry|dev-session-chat|version-dialog)\.tsx$/.test(
      path
    ) || path.endsWith('/packages/workspace-ui/src/native-session-inventory-diagnostic.tsx')
  )
}

/** Octy's phone and browser pages must be absent from the rendered desktop graph, which cannot open them. */
export function octyPageClientModule(id: string): boolean {
  return /\/apps\/web\/src\/(?:components\/remote\/|start\/routes\/_remote(?:\/|\.tsx))/.test(
    id.replaceAll('\\', '/')
  )
}

export const PRIVATE_ENV_NAMES: readonly string[] = [
  'DATABASE_URL',
  'DATABASE_URL_UNPOOLED',
  'DATABASE_MIGRATION_URL',
  'AUTH_SECRET',
  'AUTH_DATABASE_URL',
  'AUTH_BASE_URL',
  'CONTROL_PLANE_API_TOKEN',
  // ADR 0013 per-request signer: the Ed25519 private key (Worker secret) and
  // its key id/issuer stay server-only.
  'CONTROL_PLANE_SIGNING_KEY',
  'CONTROL_PLANE_SIGNING_KEY_ID',
  'CONTROL_PLANE_SIGNING_ISSUER',
  'ADEA_ALLOWED_EMAILS',
]

/** Only these already-public values may be substituted into the shared browser code. */
export const PUBLIC_ENV_NAMES: readonly string[] = [
  'ADEA_PUBLIC_WORLD_URL',
  'ADEA_PUBLIC_HQ_URL',
  'ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA',
]
