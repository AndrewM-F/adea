/**
 * What tells the three builds of the Octy app apart: its id, name, link scheme and the one web origin
 * it opens. Capacitor's config, the Android build and the iOS build all read these values, so an id
 * is written down once.
 */

const CHANNELS = ['dev', 'preview', 'production'] as const
type Channel = (typeof CHANNELS)[number]

/**
 * The version of what the app offers the web client: its plugins and how they behave. Raise it with
 * a change the web client has to know about, and raise the web client's minimum
 * (`apps/web/src/lib/native/shell.ts`) only once every channel's stores carry that version.
 */
const BRIDGE_VERSION = 1

const IDENTITY = {
  dev: { appId: 'dev.adea.octy.dev', appName: 'Octy Dev', scheme: 'octy-dev' },
  preview: { appId: 'dev.adea.octy.preview', appName: 'Octy Preview', scheme: 'octy-preview' },
  production: { appId: 'dev.adea.octy', appName: 'Octy', scheme: 'octy' },
} as const satisfies Record<Channel, { appId: string; appName: string; scheme: string }>

const PRODUCTION_ORIGIN = 'https://octy.ink'
const LOOPBACK = new Set(['localhost', '127.0.0.1', '10.0.2.2'])

export type ShellIdentity = Readonly<{
  channel: Channel
  appId: string
  appName: string
  scheme: string
  /** The only origin the app opens itself; any other link goes to the system browser. */
  origin: string
  host: string
  cleartext: boolean
  /** Names the bridge to the web client, which reads it before it calls a plugin. */
  userAgent: (push: boolean) => string
}>

function shellOrigin(channel: Channel, webUrl: string | undefined): URL {
  if (channel === 'production') {
    if (webUrl && webUrl !== PRODUCTION_ORIGIN)
      throw new Error(`The production app opens ${PRODUCTION_ORIGIN} only`)
    return new URL(PRODUCTION_ORIGIN)
  }
  const url = new URL(webUrl ?? (channel === 'dev' ? 'http://localhost:3000' : PRODUCTION_ORIGIN))
  if (url.origin !== (webUrl ?? url.origin).replace(/\/$/, ''))
    throw new Error('OCTY_WEB_URL must be an origin, without a path')
  const loopback = channel === 'dev' && url.protocol === 'http:' && LOOPBACK.has(url.hostname)
  if (url.protocol !== 'https:' && !loopback)
    throw new Error('OCTY_WEB_URL must be https; only the dev app opens http, on this computer')
  return url
}

/** Reads the build from `OCTY_CHANNEL` (`dev` unless set) and `OCTY_WEB_URL`. */
export function shellIdentity(
  environment: Readonly<Record<string, string | undefined>>
): ShellIdentity {
  const named = environment.OCTY_CHANNEL?.trim() || 'dev'
  const channel = CHANNELS.find((entry) => entry === named)
  if (!channel) throw new Error(`OCTY_CHANNEL must be one of ${CHANNELS.join(', ')}`)
  const url = shellOrigin(channel, environment.OCTY_WEB_URL?.trim() || undefined)
  return {
    channel,
    ...IDENTITY[channel],
    origin: url.origin,
    host: url.hostname,
    cleartext: url.protocol === 'http:',
    userAgent: (push) => `OctyShell/${BRIDGE_VERSION} (${channel}${push ? '; push' : ''})`,
  }
}

const OFFLINE_ORIGIN = /<meta name="octy-origin" content="[^"]*" \/>/

/** The offline page with the web address it reopens. An origin holds nothing HTML has to escape. */
export function offlinePage(html: string, origin: string): string {
  if (!OFFLINE_ORIGIN.test(html)) throw new Error('The offline page has no octy-origin to fill in')
  return html.replace(OFFLINE_ORIGIN, `<meta name="octy-origin" content="${origin}" />`)
}

/** The stores need a whole number that only grows: 1.24.3 becomes 1024003. */
export function buildNumber(version: string): number {
  const parts = /^(\d+)\.(\d{1,3})\.(\d{1,3})$/.exec(version)
  if (!parts) throw new Error(`Unsupported app version: ${version}`)
  return Number(parts[1]) * 1_000_000 + Number(parts[2]) * 1000 + Number(parts[3])
}
