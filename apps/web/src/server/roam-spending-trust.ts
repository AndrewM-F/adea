/**
 * Workspace-paid Roam chats: which Control Plane pays for them, and the one key it may ask Adea
 * with. Off unless every value is set and valid; then only the named workspaces are concerned.
 * The names are documented in docs/control-plane-credentials.md. None of them is a secret.
 *
 * It lives apart from the verifier because the Worker entry reads it when an isolate starts.
 */

/** Where Control Plane asks. `product.url` in its `roam-spending/policy.json` ends with it. */
export const ROAM_SPENDING_PERSON_PATH = '/api/v1/roam-spending/person'

export type RoamSpendingTrust = Readonly<{
  /** Root origin, without a trailing slash. */
  origin: string
  issuer: string
  keyId: string
  publicKey: string
  /** Control Plane workspace ids. */
  workspaceIds: readonly string[]
}>

const WORKSPACE = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/

export function roamSpendingTrust(
  environment: Readonly<Record<string, string | undefined>>
): RoamSpendingTrust | undefined {
  const value = (name: string) => environment[`ROAM_SPENDING_${name}`]?.trim() ?? ''
  const issuer = value('ISSUER')
  const keyId = value('KEY_ID')
  const publicKey = value('PUBLIC_KEY')
  const workspaceIds = value('WORKSPACE_IDS')
    .split(',')
    .map((id) => id.trim())
  const origin = rootOrigin(value('ORIGIN'), environment.NODE_ENV === 'production')
  if (
    !origin ||
    !issuer ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(keyId) ||
    !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
    !workspaceIds.every((id) => WORKSPACE.test(id))
  )
    return undefined
  return { origin, issuer, keyId, publicKey, workspaceIds }
}

/** A ticket travels to this address, so it is https, or http to this machine in development. */
function rootOrigin(value: string, production: boolean): string | undefined {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  const local = !production && ['127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return undefined
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    return undefined
  return url.origin
}
