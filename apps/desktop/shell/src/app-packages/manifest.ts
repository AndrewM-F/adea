// The app package manifest (`adea-app.json`, schema `adea.app/v1`): what an installable App Library
// app is, what it runs and what it may touch. Every field is checked here before anything of the
// package is trusted; unknown keys are refused so a later schema can't be half-read by this build.
// docs/specs/app-packages.md describes the format.

export const APP_MANIFEST_FILE = 'adea-app.json'
const APP_MANIFEST_SCHEMA = 'adea.app/v1'

/**
 * Everything an app can be granted. Anything not listed is denied: the SDK host API and the sidecar
 * launcher check grants, never the manifest itself.
 */
const APP_PERMISSIONS = [
  /** Read/write files inside the project the app is opened for, never outside it. */
  'project-files',
  /** Offer an MCP server to agent harness launches. */
  'mcp-server',
  /** Start agent harness sessions in the open project. */
  'harness-launch',
  /** Show desktop notifications. */
  'notifications',
  /** Write to the clipboard after a user gesture in the app. */
  'clipboard-write',
] as const
type AppPermission = (typeof APP_PERMISSIONS)[number]

/** `network:<host>`: outbound HTTPS to one host, named exactly (no wildcards). */
type AppNetworkPermission = `network:${string}`
export type AppPermissionGrant = AppPermission | AppNetworkPermission

export type AppKind = 'module' | 'content'

type AppSidecar = Readonly<{
  /** Arguments after the runtime, e.g. `["cli.js", "serve"]`. The first must be a package file. */
  command: readonly string[]
  /** Always Adea's own Bun; listed so a later schema can add others without a guess. */
  runtime: 'bun'
  /** One sidecar per project root (`project`) or one for the app (`app`). */
  scope: 'project' | 'app'
}>

export type AppManifest = Readonly<{
  schema: typeof APP_MANIFEST_SCHEMA
  id: string
  version: string
  name: string
  publisher: string
  description: string
  kind: AppKind
  /** The SDK major the module was built against; the host refuses one it does not serve. */
  sdk?: number
  /** The ES module the host imports (a `module` app). Its default export is a `defineApp` result. */
  module?: Readonly<{ entry: string }>
  sidecar?: AppSidecar
  permissions: readonly AppPermissionGrant[]
  /** The oldest Adea that can run it. */
  minAdea: string
  /** Optional icon file inside the package (svg or png). */
  icon?: string
}>

const APP_ID = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){1,4}$/
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export function isAppId(value: unknown): value is string {
  return typeof value === 'string' && APP_ID.test(value)
}

export function isSemver(value: unknown): value is string {
  return typeof value === 'string' && SEMVER.test(value)
}

function parseSemver(value: string) {
  const [core, pre] = value.split('-', 2) as [string, string | undefined]
  return { core: core.split('.').map(Number), pre }
}

/** Compares two semver strings; prereleases sort before their release. */
export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left)
  const b = parseSemver(right)
  for (let index = 0; index < 3; index++) {
    const delta = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (delta !== 0) return Math.sign(delta)
  }
  if (a.pre === b.pre) return 0
  if (a.pre === undefined) return 1
  if (b.pre === undefined) return -1
  return a.pre < b.pre ? -1 : 1
}

/**
 * A relative package path: forward slashes, no empty, `.` or `..` segments, no leading slash or
 * drive letter, no backslashes or NULs. Every path the host resolves inside a package goes
 * through this check.
 */
export function isPackagePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  if (value.includes('\\') || value.includes('\0')) return false
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

export function isPermissionGrant(value: unknown): value is AppPermissionGrant {
  if (typeof value !== 'string') return false
  if ((APP_PERMISSIONS as readonly string[]).includes(value)) return true
  return value.startsWith('network:') && HOST.test(value.slice('network:'.length))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

export type AppManifestRefusal = Readonly<{ code: 'manifest_invalid'; field: string }>

function refuse(field: string): AppManifestRefusal {
  return { code: 'manifest_invalid', field }
}

/** Parses `adea-app.json`. Returns the manifest, or the first field that is wrong. */
export function parseAppManifest(raw: unknown): AppManifest | AppManifestRefusal {
  if (!isRecord(raw)) return refuse('root')
  const keys = [
    'schema',
    'id',
    'version',
    'name',
    'publisher',
    'description',
    'kind',
    'sdk',
    'module',
    'sidecar',
    'permissions',
    'minAdea',
    'icon',
  ]
  if (!onlyKeys(raw, keys)) return refuse('root')
  if (raw.schema !== APP_MANIFEST_SCHEMA) return refuse('schema')
  if (!isAppId(raw.id)) return refuse('id')
  if (!isSemver(raw.version)) return refuse('version')
  if (!text(raw.name, 40)) return refuse('name')
  if (!text(raw.publisher, 80)) return refuse('publisher')
  if (!text(raw.description, 200)) return refuse('description')
  if (raw.kind !== 'module' && raw.kind !== 'content') return refuse('kind')
  if (!isSemver(raw.minAdea)) return refuse('minAdea')
  if (raw.icon !== undefined && (!isPackagePath(raw.icon) || !/\.(svg|png)$/.test(raw.icon)))
    return refuse('icon')

  let module: AppManifest['module']
  if (raw.kind === 'module') {
    const value = raw.module
    if (!isRecord(value) || !onlyKeys(value, ['entry'])) return refuse('module')
    if (!isPackagePath(value.entry) || !value.entry.endsWith('.js')) return refuse('module.entry')
    if (typeof raw.sdk !== 'number' || !Number.isInteger(raw.sdk) || raw.sdk < 1)
      return refuse('sdk')
    module = Object.freeze({ entry: value.entry })
  } else if (raw.module !== undefined || raw.sdk !== undefined) return refuse('module')

  let sidecar: AppSidecar | undefined
  if (raw.sidecar !== undefined) {
    const value = raw.sidecar
    if (!isRecord(value) || !onlyKeys(value, ['command', 'runtime', 'scope']))
      return refuse('sidecar')
    if (
      !Array.isArray(value.command) ||
      value.command.length === 0 ||
      value.command.length > 16 ||
      !value.command.every(
        (part) => typeof part === 'string' && part.length > 0 && part.length < 256
      ) ||
      !isPackagePath(value.command[0])
    )
      return refuse('sidecar.command')
    if (value.runtime !== 'bun') return refuse('sidecar.runtime')
    if (value.scope !== 'project' && value.scope !== 'app') return refuse('sidecar.scope')
    sidecar = Object.freeze({
      command: Object.freeze([...(value.command as string[])]),
      runtime: 'bun',
      scope: value.scope,
    })
  }
  if (raw.kind === 'content' && sidecar) return refuse('sidecar')

  if (!Array.isArray(raw.permissions) || raw.permissions.length > 16) return refuse('permissions')
  if (!raw.permissions.every(isPermissionGrant)) return refuse('permissions')
  if (new Set(raw.permissions).size !== raw.permissions.length) return refuse('permissions')
  if (raw.permissions.includes('mcp-server') && !sidecar) return refuse('permissions')

  return Object.freeze({
    schema: APP_MANIFEST_SCHEMA,
    id: raw.id,
    version: raw.version,
    name: raw.name,
    publisher: raw.publisher,
    description: raw.description,
    kind: raw.kind,
    ...(module ? { module, sdk: raw.sdk as number } : {}),
    ...(sidecar ? { sidecar } : {}),
    permissions: Object.freeze([...(raw.permissions as AppPermissionGrant[])]),
    minAdea: raw.minAdea,
    ...(raw.icon ? { icon: raw.icon } : {}),
  })
}

export function isManifestRefusal(
  value: AppManifest | AppManifestRefusal
): value is AppManifestRefusal {
  return 'code' in value
}
