import { REMOTE_SECTIONS } from '../lib/remote-navigation.ts'

type Environment = Readonly<Record<string, string | undefined>>

// The builds that open octy.ink (`apps/mobile/src/channels.ts`); the dev app opens a local origin.
const APP_IDS = ['dev.adea.octy', 'dev.adea.octy.preview'] as const
const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/

/** iOS reads this before it opens an Octy link, or fills an Octy password, in the app. */
function appleAssociation(environment: Environment) {
  const team = environment.OCTY_APPLE_TEAM_ID?.trim()
  if (!team || !/^[A-Z0-9]{10}$/.test(team)) return null
  const appIDs = APP_IDS.map((id) => `${team}.${id}`)
  return {
    applinks: {
      details: [
        {
          appIDs,
          components: REMOTE_SECTIONS.flatMap((path) => [{ '/': path }, { '/': `${path}/*` }]),
        },
      ],
    },
    webcredentials: { apps: appIDs },
  }
}

/** Android's half: the certificates that sign the app, separated by commas. */
function androidAssociation(environment: Environment) {
  const prints = (environment.OCTY_ANDROID_CERT_SHA256 ?? '')
    .split(',')
    .map((print) => print.trim())
    .filter(Boolean)
  if (prints.length === 0 || !prints.every((print) => FINGERPRINT.test(print))) return null
  return APP_IDS.map((id) => ({
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: id, sha256_cert_fingerprints: prints },
  }))
}

/**
 * Which apps may open this site's links. Each file is a 404 until its signing identity is set, so a
 * site without a published app vouches for none. Null for any other path.
 */
export function appLinkAssociation(request: Request, environment: Environment): Response | null {
  const { pathname } = new URL(request.url)
  const apple = pathname === '/.well-known/apple-app-site-association'
  if (!apple && pathname !== '/.well-known/assetlinks.json') return null
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  const body = apple ? appleAssociation(environment) : androidAssociation(environment)
  if (!body) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  return Response.json(body, { headers: { 'Cache-Control': 'public, max-age=3600' } })
}
