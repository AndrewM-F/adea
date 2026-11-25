import type { RuntimeEnvironment } from './effect/runtime-config'

/**
 * Who may open hosted Agent Sim by account email, on top of the per-workspace grants an operator
 * adds through the "Sim allowlist" workflow.
 *
 * A signed-in member whose verified email matches opens Sim in any workspace they can read: the
 * launch route adds that workspace's grant row the first time (`grantSimAllowlistForEmail`), so the
 * asset host, the session fence and revocation keep working off grant rows exactly as before. An
 * operator revoke, an archive or a deletion request records a denial that this path never lifts;
 * only an operator grant does. Removing an address here stops new grants; withdrawing one that
 * already exists stays an operator action.
 *
 * Every address at a domain in `SIM_ALLOWED_EMAIL_DOMAINS` matches. Individual addresses are not
 * kept in source: `ADEA_SIM_ALLOWED_EMAILS` is a Worker secret holding a comma-separated list, where
 * an entry is an exact address or `*@domain`. Only verified emails ever reach this check: the
 * session layer drops an unverified address before a principal carries it.
 */
const SIM_ALLOWED_EMAIL_DOMAINS: readonly string[] = ['adea.dev']

const ADDRESS = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/

function configuredEntries(environment: RuntimeEnvironment): string[] {
  return (environment.ADEA_SIM_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

/** Whether a verified account email may open hosted Agent Sim. */
export function isSimAllowedEmail(
  email: string | null | undefined,
  environment: RuntimeEnvironment
): boolean {
  if (typeof email !== 'string') return false
  const address = email.trim().toLowerCase()
  const match = ADDRESS.exec(address)
  if (!match) return false
  const domain = match[1]
  if (SIM_ALLOWED_EMAIL_DOMAINS.includes(domain)) return true
  return configuredEntries(environment).some((entry) =>
    entry.startsWith('*@') ? entry.slice(2) === domain : entry === address
  )
}
