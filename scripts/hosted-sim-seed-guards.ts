import { readDatabaseTarget } from '../packages/db/src/config'

const HOST = 'tokaido.proxy.rlwy.net'
const PORT = '23573'
const DATABASE = 'sim_rehearsal'
const VERIFICATION_PATH = '/api/auth/verify-email'
export const REHEARSAL_SEED_LOCK_KEY = Object.freeze({ first: 1397312852, second: 1397050436 })

export type RehearsalAuthPath =
  | '/sign-up/email'
  | '/sign-in/email'
  | '/send-verification-email'
  | '/sign-out'
  | '/verify-email'
const REHEARSAL_AUTH_PATHS = new Set<RehearsalAuthPath>([
  '/sign-up/email',
  '/sign-in/email',
  '/send-verification-email',
  '/sign-out',
  '/verify-email',
])

type SeedLockQuery = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

export type RehearsalTarget = Readonly<{
  database: typeof DATABASE
  hostname: typeof HOST
  port: typeof PORT
  username: string
}>

/** Parse only the approved Railway rehearsal endpoint; never return URL credentials. */
export function assertRehearsalDatabaseUrl(
  value: string,
  expectedUsername?: string
): RehearsalTarget {
  let targetHostname: string
  let url: URL
  try {
    const target = readDatabaseTarget(value, 'SIM_REHEARSAL_DATABASE_URL')
    targetHostname = target.hostname
    url = new URL(value)
  } catch {
    throw new Error('Database URL is invalid or has ambiguous transport settings')
  }
  const queryEntries = [...url.searchParams.entries()]
  const username = decodeURIComponent(url.username)
  const sslmode = url.searchParams.get('sslmode')?.toLowerCase()
  if (
    targetHostname !== HOST ||
    url.hostname !== HOST ||
    url.port !== PORT ||
    url.pathname !== `/${DATABASE}` ||
    url.hash !== '' ||
    queryEntries.length !== 1 ||
    queryEntries[0]?.[0] !== 'sslmode' ||
    sslmode !== 'require' ||
    !username ||
    (expectedUsername !== undefined && username !== expectedUsername)
  ) {
    throw new Error('Database URL does not name the approved TLS rehearsal target')
  }
  return Object.freeze({ database: DATABASE, hostname: HOST, port: PORT, username })
}

export function assertOperatorRole(role: string, reviewedRole: string): void {
  if (
    !reviewedRole ||
    role !== reviewedRole ||
    ['sim_host', 'sim_launch_runtime', 'sim_app_runtime', 'sim_auth_runtime'].includes(role)
  ) {
    throw new Error('Operator role does not match the reviewed rehearsal identity')
  }
}

export function assertOperatorAttributes(
  attributes: Readonly<{ superuser: boolean; canLogin: boolean }> | undefined
): void {
  if (!attributes?.superuser || !attributes.canLogin) {
    throw new Error('Pinned rehearsal operator lacks its reviewed login attributes')
  }
}

export function buildRehearsalAuthUrl(
  path: RehearsalAuthPath,
  appOrigin: string,
  search = ''
): URL {
  let origin: URL
  try {
    origin = new URL(appOrigin)
  } catch {
    throw new Error('Rehearsal auth origin is invalid')
  }
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== appOrigin ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !REHEARSAL_AUTH_PATHS.has(path) ||
    (search !== '' && (!search.startsWith('?') || search.includes('#'))) ||
    (path !== '/verify-email' && search !== '') ||
    (path === '/verify-email' && search === '')
  ) {
    throw new Error('Rehearsal auth request is not pinned to an approved path and origin')
  }
  const url = new URL(`/api/auth${path}${search}`, origin)
  if (
    url.protocol !== 'https:' ||
    url.origin !== appOrigin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== `/api/auth${path}`
  ) {
    throw new Error('Rehearsal auth request escaped its pinned origin')
  }
  return url
}

export function verificationRequestSearch(value: string, appOrigin: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Verification link is not an absolute URL')
  }
  const tokens = url.searchParams.getAll('token')
  const callbacks = url.searchParams.getAll('callbackURL')
  const allowedParameters = new Set(['token', 'callbackURL'])
  if (
    url.protocol !== 'https:' ||
    url.origin !== appOrigin ||
    url.username ||
    url.password ||
    url.pathname !== VERIFICATION_PATH ||
    url.hash ||
    tokens.length !== 1 ||
    !tokens[0] ||
    callbacks.length > 1 ||
    [...url.searchParams.keys()].some((key) => !allowedParameters.has(key))
  ) {
    throw new Error('Verification link is not the exact rehearsal callback')
  }
  if (callbacks[0] !== undefined) {
    let callback: URL
    try {
      callback = new URL(callbacks[0], appOrigin)
    } catch {
      throw new Error('Verification callback target is invalid')
    }
    if (
      callback.protocol !== 'https:' ||
      callback.origin !== appOrigin ||
      callback.username ||
      callback.password ||
      callback.hash
    ) {
      throw new Error('Verification callback target is outside the rehearsal app')
    }
  }
  return url.search
}

export function assertNoExistingAccount(rows: readonly unknown[]): void {
  if (rows.length !== 0) throw new Error('Disposable account collision; no changes made')
}

export type SeedOperationReceipt = Readonly<{
  operationId: string
  createdAt: string
  status: 'pending' | 'complete'
  providerUserId?: string
}>

export function operationDisplayName(operationId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(operationId)) throw new Error('Seed operation id is malformed')
  return `Agent Sim rehearsal [seed-${operationId}]`
}

export function workspaceIdempotencyKey(operationId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(operationId)) throw new Error('Seed operation id is malformed')
  return `sim-rehearsal-hq:${operationId}`
}

export function assertResumableReceipt(receipt: SeedOperationReceipt): void {
  if (!/^[0-9a-f-]{36}$/i.test(receipt.operationId)) {
    throw new Error('Seed receipt operation id is malformed')
  }
  if (!Number.isFinite(Date.parse(receipt.createdAt))) {
    throw new Error('Seed receipt timestamp is malformed')
  }
  if (receipt.status !== 'pending' && receipt.status !== 'complete') {
    throw new Error('Seed receipt state is malformed')
  }
  if (receipt.status === 'complete') throw new Error('Seed operation is already complete')
}

export function assertRecoverableInitialReceipt(entries: readonly string[]): string {
  const receipts = entries.filter((entry) => /^receipt\.[0-9a-f-]{36}\.tmp$/i.test(entry))
  if (entries.length !== 1 || receipts.length !== 1) {
    throw new Error('Initial receipt recovery requires exactly one private receipt temporary file')
  }
  return receipts[0]!
}

export function reconcileProviderAccount(
  receipt: SeedOperationReceipt,
  account: Readonly<{ id: string; name: string; createdAt: Date | string }> | null
): string | null {
  if (!account) {
    if (receipt.providerUserId) throw new Error('Recorded rehearsal account is missing')
    return null
  }
  const marker = operationDisplayName(receipt.operationId)
  const createdAt = new Date(account.createdAt).valueOf()
  if (
    !account.id ||
    account.name !== marker ||
    !Number.isFinite(createdAt) ||
    createdAt < Date.parse(receipt.createdAt) - 2_000 ||
    (receipt.providerUserId !== undefined && receipt.providerUserId !== account.id)
  ) {
    throw new Error('Account at the test address does not match this seed operation')
  }
  return account.id
}

export function reconcileApplicationIdentity(
  providerUserId: string,
  userIds: readonly string[]
): string | null {
  if (!providerUserId) throw new Error('Provider user id is required for identity reconciliation')
  if (userIds.length > 1) throw new Error('Provider identity resolves to multiple app users')
  return userIds[0] ?? null
}

export function assertPrivateDirectory(
  metadata: Readonly<{ isDirectory: boolean; isSymbolicLink: boolean; mode: number; uid: number }>,
  expectedUid: number
): void {
  if (
    !metadata.isDirectory ||
    metadata.isSymbolicLink ||
    metadata.uid !== expectedUid ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new Error('Seed directory must be a real owner-only directory')
  }
}

export function assertPrivateOutputParent(
  metadata: Readonly<{ isDirectory: boolean; isSymbolicLink: boolean; mode: number }>
): void {
  if (!metadata.isDirectory || metadata.isSymbolicLink) {
    throw new Error('Seed output parent must be a real directory')
  }
  const writableByOthers = (metadata.mode & 0o022) !== 0
  const stickyProtected = (metadata.mode & 0o1000) !== 0
  if (writableByOthers && !stickyProtected) {
    throw new Error('Seed output parent must not be shared-writable without sticky protection')
  }
}

export function withRehearsalSeedLock<T>(
  transaction: (run: (query: SeedLockQuery) => Promise<T>) => Promise<T>,
  action: () => Promise<T>
): Promise<T> {
  return transaction(async (query) => {
    const rows = await query`
      SELECT pg_try_advisory_xact_lock(
        ${REHEARSAL_SEED_LOCK_KEY.first}, ${REHEARSAL_SEED_LOCK_KEY.second}
      ) AS acquired
    `
    if (!Array.isArray(rows) || rows[0]?.acquired !== true) {
      throw new Error('Another rehearsal seed operation is active; retry after it finishes')
    }
    return action()
  })
}

export function assertSameDirectoryIdentity(
  original: Readonly<{ dev: number; ino: number }>,
  current: Readonly<{ dev: number; ino: number }>
): void {
  if (original.dev !== current.dev || original.ino !== current.ino) {
    throw new Error('Seed output directory changed during the operation')
  }
}
