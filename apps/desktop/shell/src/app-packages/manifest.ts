// The app package manifest (`adea-app.json`, schema `adea.app/v1`): what an installable App Library
// app is, what it runs and what it may touch. Every field is checked here before anything of the
// package is trusted; unknown keys are refused so a later schema can't be half-read by this build.
// docs/specs/app-packages.md describes the format.

import { SIDECAR_CONFIG_GRANTS, SIDECAR_SOCKET_GRANTS } from './sidecar-sandbox'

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
  /** Read the clipboard. */
  'clipboard-read',
  /** Run the sidecar without the OS sandbox, as the user (shown with a warning at install). */
  'unsandboxed',
] as const
type AppPermission = (typeof APP_PERMISSIONS)[number]

/**
 * `network:<host>`: outbound HTTPS to one host, named exactly (no wildcards). `network:*` lets the
 * sidecar (not the view) reach any host, services on this computer included.
 */
type AppNetworkPermission = `network:${string}`
/**
 * Sidecar sandbox openings (sidecar-sandbox.ts): `loopback:<port>` reaches one port on this
 * computer, `config:<name>` reads one tool's settings folder (`SIDECAR_CONFIG_GRANTS`) and
 * `socket:<name>` talks to one local service (`SIDECAR_SOCKET_GRANTS`).
 */
type AppSandboxPermission = `loopback:${number}` | `config:${string}` | `socket:${string}`
export type AppPermissionGrant = AppPermission | AppNetworkPermission | AppSandboxPermission

export type AppKind = 'module' | 'content'

type AppSidecar = Readonly<{
  /** Arguments after the runtime, e.g. `["cli.js", "serve"]`. The first must be a package file. */
  command: readonly string[]
  /** Always Adea's own Bun; listed so a later schema can add others without a guess. */
  runtime: 'bun'
  /** One sidecar per project root (`project`) or one for the app (`app`). */
  scope: 'project' | 'app'
}>

type SettingBase = Readonly<{ key: string; label: string; description?: string; help?: string }>

/**
 * A setting the app declares in its manifest, the same shape as the App SDK's `AppSettingField`.
 * Declared here, the shell knows them without running the app: a `secret` key must be one of
 * them, and the window draws them when the app's own definition lists none.
 */
export type AppManifestSetting =
  | (SettingBase & Readonly<{ type: 'switch'; default: boolean }>)
  | (SettingBase &
      Readonly<{
        type: 'choice'
        default: string
        options: readonly Readonly<{ value: string; label: string }>[]
      }>)
  | (SettingBase &
      Readonly<{ type: 'text'; default: string; placeholder?: string; maxLength?: number }>)
  | (SettingBase &
      Readonly<{ type: 'number'; default: number; min?: number; max?: number; step?: number }>)
  | (SettingBase & Readonly<{ type: 'secret'; placeholder?: string }>)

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
  /**
   * The ES module the host imports (a `module` app); its default export is a `defineApp` result.
   * `css` is the stylesheet the host links while the app is loaded; without it, a `.css` file
   * beside the entry (`app/main.css`, as `@adea-ai/app-sdk/vite` writes it) is used.
   */
  module?: Readonly<{ entry: string; css?: string }>
  sidecar?: AppSidecar
  permissions: readonly AppPermissionGrant[]
  /** The oldest Adea that can run it. */
  minAdea: string
  /** Optional icon file inside the package (svg or png). */
  icon?: string
  /** Optional monochrome SVG icon inside the package used on the siderail. */
  railIcon?: string
  /** The app's settings, declared without running it. */
  settings?: readonly AppManifestSetting[]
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
  const split = value.indexOf('-')
  const core = split === -1 ? value : value.slice(0, split)
  return { core: core.split('.'), pre: split === -1 ? undefined : value.slice(split + 1) }
}

function compareNumeric(left: string, right: string): number {
  const byLength = left.length - right.length
  return byLength === 0 ? (left === right ? 0 : left < right ? -1 : 1) : Math.sign(byLength)
}

/** Compares two semver strings; prereleases sort before their release. */
export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left)
  const b = parseSemver(right)
  for (let index = 0; index < 3; index++) {
    const order = compareNumeric(a.core[index] ?? '0', b.core[index] ?? '0')
    if (order !== 0) return order
  }
  if (a.pre === b.pre) return 0
  if (a.pre === undefined) return 1
  if (b.pre === undefined) return -1
  const aFields = a.pre.split('.')
  const bFields = b.pre.split('.')
  for (let index = 0; index < Math.min(aFields.length, bFields.length); index++) {
    const leftField = aFields[index]!
    const rightField = bFields[index]!
    if (leftField === rightField) continue
    const leftNumeric = /^[0-9]+$/.test(leftField)
    const rightNumeric = /^[0-9]+$/.test(rightField)
    if (leftNumeric && rightNumeric) return compareNumeric(leftField, rightField)
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return leftField < rightField ? -1 : 1
  }
  return Math.sign(aFields.length - bFields.length)
}

/**
 * A relative package path: forward slashes, no empty, `.` or `..` segments, no leading slash or
 * drive letter, no backslashes or NULs. Every path the host resolves inside a package goes
 * through this check.
 */
export function isPackagePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  // Keep one spelling on Windows as well as POSIX: no alternate streams, DOS device
  // names or segments Windows would silently trim.
  if (/[<>:"\\|?*]/.test(value)) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return false
  }
  return value
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        !/[. ]$/.test(segment) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)
    )
}

/** The first word is a package file, and only the host can supply a project root. */
export function isSidecarCommand(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 16 &&
    isPackagePath(value[0]) &&
    value.every(
      (part) =>
        typeof part === 'string' && part.length > 0 && part.length < 256 && !part.includes('\0')
    ) &&
    !value.slice(1).some((part) => part === '--root' || part.startsWith('--root='))
  )
}

/** Grants that open the sidecar sandbox; an app without a sidecar can't ask for them. */
function isSidecarOnlyGrant(grant: string): boolean {
  return (
    grant === 'unsandboxed' ||
    grant === 'network:*' ||
    grant === 'network:direct' ||
    grant.startsWith('loopback:') ||
    grant.startsWith('config:') ||
    grant.startsWith('socket:')
  )
}

export function isPermissionGrant(value: unknown): value is AppPermissionGrant {
  if (typeof value !== 'string') return false
  if ((APP_PERMISSIONS as readonly string[]).includes(value)) return true
  if (value === 'network:*' || value === 'network:direct') return true
  if (value.startsWith('network:')) return HOST.test(value.slice('network:'.length))
  if (value.startsWith('loopback:')) {
    const port = value.slice('loopback:'.length)
    return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65_535
  }
  if (value.startsWith('config:')) return Object.hasOwn(SIDECAR_CONFIG_GRANTS, value.slice(7))
  if (value.startsWith('socket:')) return Object.hasOwn(SIDECAR_SOCKET_GRANTS, value.slice(7))
  return false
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

const SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const MAX_SETTINGS = 64

function optionalText(value: unknown, max: number): boolean {
  return value === undefined || text(value, max)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** One declared setting, checked field by field; undefined when anything is wrong. */
function parseSetting(raw: unknown): AppManifestSetting | undefined {
  if (!isRecord(raw)) return undefined
  const common = ['key', 'label', 'description', 'help', 'type']
  if (typeof raw.key !== 'string' || !SETTING_KEY.test(raw.key)) return undefined
  if (!text(raw.label, 80) || !optionalText(raw.description, 300) || !optionalText(raw.help, 300))
    return undefined
  const base = {
    key: raw.key,
    label: raw.label,
    ...(raw.description !== undefined ? { description: raw.description as string } : {}),
    ...(raw.help !== undefined ? { help: raw.help as string } : {}),
  }
  switch (raw.type) {
    case 'switch':
      if (!onlyKeys(raw, [...common, 'default']) || typeof raw.default !== 'boolean')
        return undefined
      return Object.freeze({ ...base, type: 'switch', default: raw.default })
    case 'choice': {
      if (!onlyKeys(raw, [...common, 'default', 'options'])) return undefined
      const options = raw.options
      if (!Array.isArray(options) || options.length === 0 || options.length > 50) return undefined
      if (
        !options.every(
          (option) =>
            isRecord(option) &&
            onlyKeys(option, ['value', 'label']) &&
            typeof option.value === 'string' &&
            option.value.length <= 200 &&
            text(option.label, 80)
        )
      )
        return undefined
      const values = options.map((option) => (option as { value: string }).value)
      if (new Set(values).size !== values.length || !values.includes(raw.default as string))
        return undefined
      return Object.freeze({
        ...base,
        type: 'choice',
        default: raw.default as string,
        options: Object.freeze(
          options.map((option) =>
            Object.freeze({
              value: (option as { value: string }).value,
              label: (option as { label: string }).label,
            })
          )
        ),
      })
    }
    case 'text': {
      if (!onlyKeys(raw, [...common, 'default', 'placeholder', 'maxLength'])) return undefined
      const maxLength = raw.maxLength
      if (
        maxLength !== undefined &&
        !(Number.isInteger(maxLength) && (maxLength as number) > 0 && (maxLength as number) <= 2000)
      )
        return undefined
      if (
        typeof raw.default !== 'string' ||
        raw.default.length > ((maxLength as number | undefined) ?? 2000) ||
        !(
          raw.placeholder === undefined ||
          (typeof raw.placeholder === 'string' && raw.placeholder.length <= 200)
        )
      )
        return undefined
      return Object.freeze({
        ...base,
        type: 'text',
        default: raw.default,
        ...(raw.placeholder !== undefined ? { placeholder: raw.placeholder as string } : {}),
        ...(maxLength !== undefined ? { maxLength: maxLength as number } : {}),
      })
    }
    case 'number': {
      if (!onlyKeys(raw, [...common, 'default', 'min', 'max', 'step'])) return undefined
      const { min, max, step } = raw
      if (!finite(raw.default)) return undefined
      if ((min !== undefined && !finite(min)) || (max !== undefined && !finite(max)))
        return undefined
      if (step !== undefined && !(finite(step) && step > 0)) return undefined
      if ((min !== undefined && raw.default < min) || (max !== undefined && raw.default > max))
        return undefined
      return Object.freeze({
        ...base,
        type: 'number',
        default: raw.default,
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(step !== undefined ? { step } : {}),
      })
    }
    case 'secret':
      if (!onlyKeys(raw, [...common, 'placeholder'])) return undefined
      if (
        !(
          raw.placeholder === undefined ||
          (typeof raw.placeholder === 'string' && raw.placeholder.length <= 200)
        )
      )
        return undefined
      return Object.freeze({
        ...base,
        type: 'secret',
        ...(raw.placeholder !== undefined ? { placeholder: raw.placeholder as string } : {}),
      })
    default:
      return undefined
  }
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
    'railIcon',
    'settings',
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
  if (
    raw.railIcon !== undefined &&
    (!isPackagePath(raw.railIcon) || !raw.railIcon.endsWith('.svg'))
  )
    return refuse('railIcon')

  let module: AppManifest['module']
  if (raw.kind === 'module') {
    const value = raw.module
    if (!isRecord(value) || !onlyKeys(value, ['entry', 'css'])) return refuse('module')
    if (!isPackagePath(value.entry) || !value.entry.endsWith('.js')) return refuse('module.entry')
    if (value.css !== undefined && (!isPackagePath(value.css) || !value.css.endsWith('.css')))
      return refuse('module.css')
    if (typeof raw.sdk !== 'number' || !Number.isInteger(raw.sdk) || raw.sdk < 1)
      return refuse('sdk')
    module = Object.freeze({
      entry: value.entry,
      ...(typeof value.css === 'string' ? { css: value.css } : {}),
    })
  } else if (raw.module !== undefined || raw.sdk !== undefined) return refuse('module')

  let sidecar: AppSidecar | undefined
  if (raw.sidecar !== undefined) {
    const value = raw.sidecar
    if (!isRecord(value) || !onlyKeys(value, ['command', 'runtime', 'scope']))
      return refuse('sidecar')
    if (!isSidecarCommand(value.command)) return refuse('sidecar.command')
    if (value.runtime !== 'bun') return refuse('sidecar.runtime')
    if (value.scope !== 'project' && value.scope !== 'app') return refuse('sidecar.scope')
    sidecar = Object.freeze({
      command: Object.freeze([...value.command]),
      runtime: 'bun',
      scope: value.scope,
    })
  }
  if (raw.kind === 'content' && sidecar) return refuse('sidecar')

  if (!Array.isArray(raw.permissions) || raw.permissions.length > 16) return refuse('permissions')
  if (!raw.permissions.every(isPermissionGrant)) return refuse('permissions')
  if (new Set(raw.permissions).size !== raw.permissions.length) return refuse('permissions')
  if (raw.permissions.includes('mcp-server') && !sidecar) return refuse('permissions')
  // Sandbox openings and network:* only mean something to a sidecar.
  if (!sidecar && (raw.permissions as string[]).some(isSidecarOnlyGrant))
    return refuse('permissions')

  let settings: AppManifestSetting[] | undefined
  if (raw.settings !== undefined) {
    if (!Array.isArray(raw.settings) || raw.settings.length > MAX_SETTINGS)
      return refuse('settings')
    settings = []
    for (const entry of raw.settings) {
      const setting = parseSetting(entry)
      if (!setting || settings.some((other) => other.key === setting.key)) return refuse('settings')
      settings.push(setting)
    }
  }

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
    ...(raw.railIcon ? { railIcon: raw.railIcon } : {}),
    ...(settings ? { settings: Object.freeze(settings) } : {}),
  })
}

export function isManifestRefusal(
  value: AppManifest | AppManifestRefusal
): value is AppManifestRefusal {
  return 'code' in value
}
