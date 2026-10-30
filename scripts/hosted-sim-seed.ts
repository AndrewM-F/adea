/**
 * One-time, opt-in seed for the isolated hosted Agent Sim rehearsal.
 *
 * This is deliberately an operator-run acceptance helper, not an app endpoint.
 * It creates one verified Better Auth account using the ordinary Better Auth
 * HTTP API with an in-memory recording delivery (no mail is sent), maps that
 * provider identity through the production principal resolver, creates one
 * empty HQ workspace, and grants only the `hq` Sim surface.
 *
 * Do not run until the parent has reviewed this exact source and the three
 * rehearsal Hyperdrive configurations are verified. It never logs credentials,
 * cookies, verification tokens, raw database errors, or password contents.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { and, eq } from 'drizzle-orm'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import {
  createBetterAuthServer,
  createBetterAuthServerAdapter,
  createPostgresAuthDatabase,
  handleBetterAuthRequest,
} from '../packages/auth/src/better-auth-server'
import { readBetterAuthConfig } from '../packages/auth/src/config'
import { createRecordingAuthDelivery } from '../packages/auth/src/delivery'
import { createDatabase } from '../packages/db/src/connection'
import {
  createUserWithAuthIdentity,
  findUserPrincipalsByAuthIdentity,
  setUserDisplayNameIfMissing,
} from '../packages/db/src/identity'
import { simWorkspaceAllowlist } from '../packages/db/src/schema/sim-allowlist'
import { createWorkspaceWithOwner } from '../packages/db/src/workspaces'
import { grantSimAllowlist } from '../packages/db/src/sim-allowlist'
import { resolveOrProvisionDesktopPrincipal } from '../apps/web/src/server/desktop-principal'
import {
  assertNoExistingAccount,
  assertPrivateDirectory,
  assertResumableReceipt,
  assertSameDirectoryIdentity,
  assertOperatorRole,
  assertPrivateOutputParent,
  assertRecoverableInitialReceipt,
  assertRehearsalDatabaseUrl,
  buildRehearsalAuthUrl,
  operationDisplayName,
  reconcileApplicationIdentity,
  reconcileProviderAccount,
  withRehearsalSeedLock,
  verificationRequestSearch,
  workspaceIdempotencyKey,
} from './hosted-sim-seed-guards'

const EMAIL = 'test@adea.dev'
const DISPLAY_NAME = 'Agent Sim rehearsal'
const APP_ORIGIN = 'https://agent-sim-rehearsal-app.adea-ai.workers.dev'
const SURFACE = 'hq'
const APP_IDENTITY_PROVIDER = 'better-auth'
const AUTH_RUNTIME_ROLE = 'sim_auth_runtime'
const EXPECTED_OPERATOR_ROLE = 'postgres'

type SeedReceipt = {
  operationId: string
  status: 'pending' | 'complete'
  stage: string
  createdAt: string
  database: 'sim_rehearsal'
  appOrigin: typeof APP_ORIGIN
  email: typeof EMAIL
  operatorRole?: string
  authRole: typeof AUTH_RUNTIME_ROLE
  providerUserId?: string
  providerSessionId?: string
  providerSessionIds: string[]
  appUserId?: string
  workspaceId?: string
  allowlistRowId?: string
  surface: typeof SURFACE
  signedOut?: boolean
}

type OutputFiles = Readonly<{
  directory: string
  directoryDev: number
  directoryIno: number
  parent: string
  parentDev: number
  parentIno: number
  password: string
  receipt: string
}>

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required setting ${name}`)
  return value
}

function assertOwnerOnlyFile(metadata: Awaited<ReturnType<typeof lstat>>): void {
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && metadata.uid !== process.getuid())
  ) {
    throw new Error('Seed file must be a regular owner-only file')
  }
}

async function inspectOutputDirectory(path: string): Promise<OutputFiles | null> {
  if (!isAbsolute(path)) throw new Error('SIM_SEED_OUTPUT_DIRECTORY must be absolute')
  const directory = resolve(path)
  const parent = dirname(directory)
  if ((await realpath(parent)) !== parent) {
    throw new Error('Seed output parent must not use a symbolic path')
  }
  const parentInfo = await lstat(parent)
  assertOutputParent(parentInfo)
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const repoRelative = relative(repoRoot, directory)
  if (repoRelative === '' || (!repoRelative.startsWith(`..${sep}`) && repoRelative !== '..')) {
    throw new Error('Seed output directory must stay outside the checkout')
  }
  try {
    const info = await lstat(directory)
    assertPrivateDirectory(
      {
        isDirectory: info.isDirectory(),
        isSymbolicLink: info.isSymbolicLink(),
        mode: info.mode,
        uid: info.uid,
      },
      typeof process.getuid === 'function' ? process.getuid() : info.uid
    )
    if ((await realpath(directory)) !== directory) {
      throw new Error('Seed output directory must not use a symbolic path')
    }
    return {
      directory,
      directoryDev: info.dev,
      directoryIno: info.ino,
      parent,
      parentDev: parentInfo.dev,
      parentIno: parentInfo.ino,
      password: join(directory, 'password'),
      receipt: join(directory, 'receipt.json'),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

async function createPrivateOutputDirectory(path: string): Promise<OutputFiles> {
  const directory = resolve(path)
  const parent = dirname(directory)
  if ((await realpath(parent)) !== parent) {
    throw new Error('Seed output parent must not use a symbolic path')
  }
  const parentInfo = await lstat(parent)
  assertOutputParent(parentInfo)
  await mkdir(directory, { mode: 0o700 })
  await chmod(directory, 0o700)
  const created = await lstat(directory)
  assertPrivateDirectory(
    {
      isDirectory: created.isDirectory(),
      isSymbolicLink: created.isSymbolicLink(),
      mode: created.mode,
      uid: created.uid,
    },
    typeof process.getuid === 'function' ? process.getuid() : created.uid
  )
  if ((await realpath(directory)) !== directory) {
    throw new Error('Seed output directory changed during creation')
  }
  return {
    directory,
    directoryDev: created.dev,
    directoryIno: created.ino,
    parent,
    parentDev: parentInfo.dev,
    parentIno: parentInfo.ino,
    password: join(directory, 'password'),
    receipt: join(directory, 'receipt.json'),
  }
}

async function assertPinnedDirectory(files: OutputFiles): Promise<void> {
  if ((await realpath(files.parent)) !== files.parent) {
    throw new Error('Seed output parent changed to a symbolic path')
  }
  const parent = await lstat(files.parent)
  assertOutputParent(parent)
  assertSameDirectoryIdentity(
    { dev: files.parentDev, ino: files.parentIno },
    { dev: parent.dev, ino: parent.ino }
  )
  const current = await lstat(files.directory)
  assertPrivateDirectory(
    {
      isDirectory: current.isDirectory(),
      isSymbolicLink: current.isSymbolicLink(),
      mode: current.mode,
      uid: current.uid,
    },
    typeof process.getuid === 'function' ? process.getuid() : current.uid
  )
  assertSameDirectoryIdentity(
    { dev: files.directoryDev, ino: files.directoryIno },
    { dev: current.dev, ino: current.ino }
  )
}

function assertOutputParent(info: Awaited<ReturnType<typeof lstat>>): void {
  assertPrivateOutputParent({
    isDirectory: info.isDirectory(),
    isSymbolicLink: info.isSymbolicLink(),
    mode: info.mode,
  })
}

async function writeNewPrivateFile(
  files: OutputFiles,
  path: string,
  contents: string
): Promise<void> {
  await assertPinnedDirectory(files)
  const handle = await open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600
  )
  try {
    await handle.writeFile(contents, { encoding: 'utf8' })
    await handle.chmod(0o600)
    await handle.sync()
  } finally {
    await handle.close()
  }
  const info = await lstat(path)
  assertOwnerOnlyFile(info)
  await syncPrivateDirectory(files)
}

async function syncPrivateDirectory(files: OutputFiles): Promise<void> {
  await assertPinnedDirectory(files)
  const handle = await open(
    files.directory,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
  )
  try {
    const opened = await handle.stat()
    assertSameDirectoryIdentity(
      { dev: files.directoryDev, ino: files.directoryIno },
      { dev: opened.dev, ino: opened.ino }
    )
    await handle.sync()
  } finally {
    await handle.close()
  }
  await assertPinnedDirectory(files)
}

async function writePrivateReceipt(files: OutputFiles, receipt: SeedReceipt, initial: boolean) {
  const temporary = join(files.directory, `receipt.${randomUUID()}.tmp`)
  await writeNewPrivateFile(files, temporary, `${JSON.stringify(receipt, null, 2)}\n`)
  if (initial) {
    try {
      await lstat(files.receipt)
      throw new Error('Initial seed receipt already exists')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await assertPinnedDirectory(files)
    await rename(temporary, files.receipt)
    await syncPrivateDirectory(files)
    return
  }
  const existing = await lstat(files.receipt)
  assertOwnerOnlyFile(existing)
  await assertPinnedDirectory(files)
  try {
    await rename(temporary, files.receipt)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  await syncPrivateDirectory(files)
}

async function readPrivateFile(files: OutputFiles, path: string): Promise<string | null> {
  await assertPinnedDirectory(files)
  try {
    const info = await lstat(path)
    assertOwnerOnlyFile(info)
    const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    try {
      const opened = await handle.stat()
      if (opened.dev !== info.dev || opened.ino !== info.ino) {
        throw new Error('Seed file changed while it was opened')
      }
      const content = await handle.readFile({ encoding: 'utf8' })
      await assertPinnedDirectory(files)
      return content
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function readReceipt(
  files: OutputFiles,
  receiptPath = files.receipt
): Promise<SeedReceipt | null> {
  const raw = await readPrivateFile(files, receiptPath)
  if (raw === null) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('Seed receipt is not valid JSON')
  }
  if (!value || typeof value !== 'object') throw new Error('Seed receipt is malformed')
  const receipt = value as SeedReceipt
  assertResumableReceipt(receipt)
  if (
    receipt.database !== 'sim_rehearsal' ||
    receipt.appOrigin !== APP_ORIGIN ||
    receipt.email !== EMAIL ||
    receipt.authRole !== AUTH_RUNTIME_ROLE ||
    receipt.surface !== SURFACE ||
    !Array.isArray(receipt.providerSessionIds) ||
    !receipt.providerSessionIds.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    throw new Error('Seed receipt does not belong to this rehearsal target')
  }
  return receipt
}

function validPassword(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9_-]{43}\n?$/.test(value)
}

function authUserRows(authRuntime: ReturnType<typeof createDatabase>) {
  return authRuntime.client<
    { id: string; name: string; emailVerified: boolean; createdAt: Date | string }[]
  >`
    SELECT id, name, "emailVerified", "createdAt"
    FROM auth."user" WHERE lower(email) = lower(${EMAIL}) LIMIT 2
  `
}

function saveReceipt(files: OutputFiles, previous: SeedReceipt, next: SeedReceipt): Promise<void> {
  return writePrivateReceipt(files, next, false).then(() => {
    Object.assign(previous, next)
  })
}

function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .filter(Boolean)
    .join('; ')
}

async function run(): Promise<void> {
  const operatorUrl = required('SIM_REHEARSAL_OPERATOR_DATABASE_URL')
  const authUrl = required('AUTH_DATABASE_URL')
  const operatorTarget = assertRehearsalDatabaseUrl(operatorUrl, EXPECTED_OPERATOR_ROLE)
  assertOperatorRole(operatorTarget.username, EXPECTED_OPERATOR_ROLE)
  assertRehearsalDatabaseUrl(authUrl, AUTH_RUNTIME_ROLE)

  const outputDirectory = required('SIM_SEED_OUTPUT_DIRECTORY')
  const operator = createDatabase(operatorUrl)
  const authRuntime = createDatabase(authUrl)
  let authDatabase: ReturnType<typeof createPostgresAuthDatabase> | undefined
  let output: OutputFiles | null = null
  let receipt: SeedReceipt | null = null
  let stage = 'read-only-target-check'
  let sideEffectsStarted = false
  try {
    const [operatorIdentity] = await operator.client<{ database: string; role: string }[]>`
      SELECT current_database() AS database, current_user AS role
    `
    const [authIdentity] = await authRuntime.client<{ database: string; role: string }[]>`
      SELECT current_database() AS database, current_user AS role
    `
    if (
      operatorIdentity?.database !== 'sim_rehearsal' ||
      operatorIdentity.role !== EXPECTED_OPERATOR_ROLE ||
      authIdentity?.database !== 'sim_rehearsal' ||
      authIdentity.role !== AUTH_RUNTIME_ROLE
    ) {
      throw new Error('Database identity does not match the approved rehearsal target')
    }
    const [operatorPolicy] = await operator.client<{ superuser: boolean; canLogin: boolean }[]>`
      SELECT rolsuper AS "superuser", rolcanlogin AS "canLogin"
      FROM pg_roles WHERE rolname = current_user
    `
    assertOperatorAttributes(operatorPolicy)

    await withRehearsalSeedLock(
      (runLocked) => operator.client.begin((lockConnection) => runLocked(lockConnection)),
      async () => {
        const outputExisting = await inspectOutputDirectory(outputDirectory)
        if (outputExisting) {
          output = outputExisting
          receipt = await readReceipt(outputExisting)
          if (!receipt) {
            const entries = await readdir(outputExisting.directory)
            let pendingReceipt: string
            try {
              pendingReceipt = assertRecoverableInitialReceipt(entries)
            } catch {
              throw new Error('Existing seed directory has no receipt; manual recovery required')
            }
            const pendingPath = join(outputExisting.directory, pendingReceipt)
            receipt = await readReceipt(outputExisting, pendingPath)
            if (!receipt)
              throw new Error('Atomic receipt recovery failed; manual recovery required')
            await assertPinnedDirectory(outputExisting)
            await rename(pendingPath, outputExisting.receipt)
            await syncPrivateDirectory(outputExisting)
          }
          if (receipt.operatorRole !== EXPECTED_OPERATOR_ROLE) {
            throw new Error('Seed receipt was created under a different operator identity')
          }
        }

        const existingAccounts = await authUserRows(authRuntime)
        if (!outputExisting) {
          assertNoExistingAccount(existingAccounts)
          output = await createPrivateOutputDirectory(outputDirectory)
          receipt = {
            operationId: randomUUID(),
            status: 'pending',
            stage: 'preflight-complete',
            createdAt: new Date().toISOString(),
            database: 'sim_rehearsal',
            appOrigin: APP_ORIGIN,
            email: EMAIL,
            operatorRole: EXPECTED_OPERATOR_ROLE,
            authRole: AUTH_RUNTIME_ROLE,
            providerSessionIds: [],
            surface: SURFACE,
          }
          await writePrivateReceipt(output, receipt, true)
          sideEffectsStarted = true
        }

        const files = output!
        const operation = receipt!
        assertResumableReceipt(operation)
        if (existingAccounts.length > 1)
          throw new Error('Duplicate provider accounts at test address')
        const existingAccount = existingAccounts[0] ?? null
        const providerUserId = reconcileProviderAccount(operation, existingAccount)
        if (providerUserId && operation.providerUserId !== providerUserId) {
          await saveReceipt(files, operation, {
            ...operation,
            providerUserId,
            stage: 'provider-account-reconciled',
          })
        }

        let passwordContent = await readPrivateFile(files, files.password)
        if (!validPassword(passwordContent)) {
          if (providerUserId) {
            throw new Error('Existing provider account has no recoverable protected password file')
          }
          if (passwordContent !== null) await unlink(files.password)
          const newPassword = randomBytes(32).toString('base64url')
          stage = 'password-persisted'
          await writeNewPrivateFile(files, files.password, `${newPassword}\n`)
          passwordContent = `${newPassword}\n`
          sideEffectsStarted = true
        }
        const password = passwordContent.trim()

        const authEnvironment = {
          ...process.env,
          AUTH_BASE_URL: APP_ORIGIN,
          AUTH_TRUSTED_ORIGINS: APP_ORIGIN,
          AUTH_EMAIL_VERIFICATION_REQUIRED: 'true',
        }
        const config = readBetterAuthConfig(authEnvironment)
        if (
          new URL(config.baseUrl).origin !== APP_ORIGIN ||
          config.trustedOrigins.length !== 1 ||
          config.trustedOrigins[0] !== APP_ORIGIN ||
          !config.emailVerificationRequired
        ) {
          throw new Error(
            'Auth config is not pinned to the rehearsal app with verification enabled'
          )
        }

        stage = 'better-auth-setup'
        const recorder = createRecordingAuthDelivery()
        authDatabase = createPostgresAuthDatabase(config.databaseUrl)
        const auth = createBetterAuthServer({
          config,
          database: authDatabase.database,
          delivery: recorder.delivery,
        })
        async function authRequest(
          path: Parameters<typeof buildRehearsalAuthUrl>[0],
          method: 'GET' | 'POST',
          body?: Record<string, unknown>,
          cookie = '',
          search = ''
        ) {
          const url = buildRehearsalAuthUrl(path, APP_ORIGIN, search)
          const headers = new Headers({ origin: APP_ORIGIN })
          if (cookie) headers.set('cookie', cookie)
          if (body) headers.set('content-type', 'application/json')
          return handleBetterAuthRequest(
            auth,
            method,
            new Request(url, {
              method,
              headers,
              ...(body ? { body: JSON.stringify(body) } : {}),
            }),
            config
          )
        }

        let account = existingAccount
        if (!account) {
          await saveReceipt(files, operation, { ...operation, stage: 'signup-started' })
          stage = 'better-auth-signup'
          const signup = await authRequest('/sign-up/email', 'POST', {
            email: EMAIL,
            name: operationDisplayName(operation.operationId),
            password,
          })
          account = (await authUserRows(authRuntime))[0] ?? null
          if (account) {
            const reconciledId = reconcileProviderAccount(operation, account)
            const responsePayload = (await signup
              .clone()
              .json()
              .catch(() => null)) as { user?: { id?: unknown } } | null
            const responseUserId = responsePayload?.user?.id
            if (typeof responseUserId === 'string' && responseUserId !== reconciledId) {
              throw new Error('Better Auth response identity does not match the stored account')
            }
            await saveReceipt(files, operation, {
              ...operation,
              providerUserId: reconciledId,
              stage: 'provider-account-recorded',
            })
          } else {
            throw new Error('Signup outcome is unresolved; retry only from the durable receipt')
          }
          if (signup.status !== 200) throw new Error('Better Auth signup did not succeed')
        }
        const reconciledProviderId = reconcileProviderAccount(operation, account)
        if (!reconciledProviderId) throw new Error('Rehearsal provider account is missing')
        if (operation.providerUserId && operation.providerUserId !== reconciledProviderId) {
          throw new Error('Provider user differs from the durable receipt')
        }
        if (operation.providerUserId === undefined) {
          await saveReceipt(files, operation, {
            ...operation,
            providerUserId: reconciledProviderId,
            stage: 'provider-account-reconciled',
          })
        }

        const staleSessions = await authRuntime.client<{ id: string }[]>`
        SELECT id FROM auth.session WHERE "userId" = ${reconciledProviderId}
      `
        if (staleSessions.length > 0) {
          const sessionIds = [
            ...new Set([...operation.providerSessionIds, ...staleSessions.map((r) => r.id)]),
          ]
          await saveReceipt(files, operation, {
            ...operation,
            providerSessionIds: sessionIds,
            stage: 'stale-sessions-recorded',
          })
          await authRuntime.client`
          DELETE FROM auth.session WHERE "userId" = ${reconciledProviderId}
        `
          const remainingSessions = await authRuntime.client<{ id: string }[]>`
          SELECT id FROM auth.session WHERE "userId" = ${reconciledProviderId} LIMIT 1
        `
          if (remainingSessions.length > 0)
            throw new Error('Unable to clear interrupted seed sessions')
          await saveReceipt(files, operation, { ...operation, stage: 'stale-sessions-cleared' })
        }

        let authentication: Awaited<
          ReturnType<ReturnType<typeof createBetterAuthServerAdapter>['getSession']>
        >
        let cookie = ''
        if (account.emailVerified) {
          await saveReceipt(files, operation, { ...operation, stage: 'sign-in-started' })
          const signedIn = await authRequest('/sign-in/email', 'POST', { email: EMAIL, password })
          if (signedIn.status !== 200) throw new Error('Verified rehearsal account sign-in failed')
          cookie = sessionCookie(signedIn)
        } else {
          await saveReceipt(files, operation, { ...operation, stage: 'verification-requested' })
          let verification = recorder.sent.find((entry) => entry.kind === 'verification')
          if (!verification) {
            const sent = await authRequest('/send-verification-email', 'POST', {
              email: EMAIL,
              callbackURL: APP_ORIGIN,
            })
            if (sent.status !== 200) throw new Error('Better Auth verification request failed')
            verification = recorder.sent.find((entry) => entry.kind === 'verification')
          }
          if (
            !verification ||
            recorder.sent.filter((entry) => entry.kind === 'verification').length !== 1
          ) {
            throw new Error('Better Auth did not record exactly one verification message')
          }
          if (verification.email.toLowerCase() !== EMAIL)
            throw new Error('Verification recipient mismatch')
          const verificationUrl = new URL(verification.url)
          if (
            verificationUrl.origin !== APP_ORIGIN ||
            verificationUrl.protocol !== 'https:' ||
            verificationUrl.username ||
            verificationUrl.password ||
            verificationUrl.pathname !== '/api/auth/verify-email' ||
            verificationUrl.hash
          ) {
            throw new Error('Verification callback did not target the rehearsal app')
          }
          const verificationSearch = verificationRequestSearch(verification.url, APP_ORIGIN)
          await saveReceipt(files, operation, {
            ...operation,
            stage: 'verification-consumption-started',
          })
          const verified = await authRequest(
            '/verify-email',
            'GET',
            undefined,
            '',
            verificationSearch
          )
          if (verified.status !== 200) throw new Error('Better Auth verification did not succeed')
          cookie = sessionCookie(verified)
          const updatedAccounts = await authUserRows(authRuntime)
          if (updatedAccounts.length !== 1 || !updatedAccounts[0]?.emailVerified) {
            throw new Error('Verified provider account was not persisted')
          }
          account = updatedAccounts[0]
        }
        if (!cookie) throw new Error('Authentication did not issue a session cookie')
        authentication = await createBetterAuthServerAdapter(
          auth,
          new Headers({ cookie, origin: APP_ORIGIN })
        ).getSession()
        if (
          !authentication ||
          authentication.profile.email?.toLowerCase() !== EMAIL ||
          authentication.identity.provider !== APP_IDENTITY_PROVIDER ||
          authentication.identity.subject !== reconciledProviderId
        ) {
          throw new Error('Verified session did not resolve to the created provider identity')
        }
        await saveReceipt(files, operation, {
          ...operation,
          providerSessionId: authentication.session.id,
          providerSessionIds: [
            ...new Set([...operation.providerSessionIds, authentication.session.id]),
          ],
          stage: 'provider-session-recorded',
        })
        await saveReceipt(files, operation, { ...operation, stage: 'auth-signout-started' })
        const signout = await authRequest('/sign-out', 'POST', {}, cookie)
        if (signout.status !== 200 && signout.status !== 204) {
          throw new Error('Could not revoke the seed request session')
        }
        await saveReceipt(files, operation, {
          ...operation,
          stage: 'account-verified-and-signed-out',
        })

        const identityMatches = await findUserPrincipalsByAuthIdentity(operator.db, {
          provider: APP_IDENTITY_PROVIDER,
          subject: reconciledProviderId,
        })
        const reconciledAppUserId = reconcileApplicationIdentity(
          reconciledProviderId,
          identityMatches.map((identity) => identity.userId)
        )
        if (operation.appUserId && operation.appUserId !== reconciledAppUserId) {
          throw new Error('Recorded app identity is missing or points to another user')
        }
        let principal: Awaited<ReturnType<typeof resolveOrProvisionDesktopPrincipal>>
        if (reconciledAppUserId) {
          principal = { kind: 'user', userId: reconciledAppUserId }
        } else {
          await saveReceipt(files, operation, {
            ...operation,
            stage: 'app-identity-create-started',
          })
          const mapping = {
            findUserPrincipals: (identity: Readonly<{ provider: string; subject: string }>) =>
              findUserPrincipalsByAuthIdentity(operator.db, identity),
            provision: (input: Parameters<typeof createUserWithAuthIdentity>[1]) =>
              createUserWithAuthIdentity(operator.db, input),
            setDisplayNameIfMissing: (input: Readonly<{ displayName: string; userId: string }>) =>
              setUserDisplayNameIfMissing(operator.db, input),
          }
          const appAuthentication = {
            ...authentication,
            profile: { ...authentication.profile, displayName: DISPLAY_NAME },
          }
          principal = await resolveOrProvisionDesktopPrincipal(appAuthentication, mapping)
        }
        if (!principal || principal.kind !== 'user') throw new Error('App principal mapping failed')
        await saveReceipt(files, operation, {
          ...operation,
          appUserId: principal.userId,
          stage: 'app-identity-recorded',
        })

        const idempotencyKey = workspaceIdempotencyKey(operation.operationId)
        await saveReceipt(files, operation, { ...operation, stage: 'workspace-create-started' })
        const { workspace } = await createWorkspaceWithOwner(operator.db, {
          idempotencyKey,
          name: DISPLAY_NAME,
          owner: principal,
          scene: 'home',
        })
        if (operation.workspaceId && operation.workspaceId !== workspace.id) {
          throw new Error('Idempotent workspace recovery returned another workspace')
        }
        await saveReceipt(files, operation, {
          ...operation,
          workspaceId: workspace.id,
          stage: 'workspace-recorded',
        })

        const existingGrants = await operator.db
          .select({ id: simWorkspaceAllowlist.id })
          .from(simWorkspaceAllowlist)
          .where(
            and(
              eq(simWorkspaceAllowlist.workspaceId, workspace.id),
              eq(simWorkspaceAllowlist.surface, SURFACE)
            )
          )
          .limit(2)
        if (existingGrants.length > 1) throw new Error('Duplicate HQ surface grants exist')
        await saveReceipt(files, operation, { ...operation, stage: 'hq-grant-started' })
        if (existingGrants.length === 0) {
          await grantSimAllowlist(operator.db, { workspaceId: workspace.id, surface: SURFACE })
        }
        const grants = await operator.db
          .select({ id: simWorkspaceAllowlist.id })
          .from(simWorkspaceAllowlist)
          .where(
            and(
              eq(simWorkspaceAllowlist.workspaceId, workspace.id),
              eq(simWorkspaceAllowlist.surface, SURFACE)
            )
          )
          .limit(2)
        if (grants.length !== 1) throw new Error('Expected exactly one HQ surface grant')
        if (operation.allowlistRowId && operation.allowlistRowId !== grants[0]!.id) {
          throw new Error('Recorded HQ grant does not match the current row')
        }
        const complete = {
          ...operation,
          allowlistRowId: grants[0]!.id,
          status: 'complete' as const,
          stage: 'complete',
          signedOut: true,
        }
        await writePrivateReceipt(files, complete, false)
        Object.assign(operation, complete)
        console.log(
          JSON.stringify({
            status: complete.status,
            receiptDirectory: files.directory,
            providerUserId: complete.providerUserId,
            appUserId: complete.appUserId,
            workspaceId: complete.workspaceId,
            allowlistRowId: complete.allowlistRowId,
          })
        )
      }
    )
  } catch {
    if (sideEffectsStarted || receipt || output) {
      console.error(
        `Hosted Sim seed stopped at ${stage}; reconcile database state using the private receipt directory ${output?.directory ?? outputDirectory} before retrying.`
      )
    } else {
      console.error(
        'Hosted Sim seed failed during preflight; no account or workspace writes started.'
      )
    }
    process.exitCode = 1
  } finally {
    await authDatabase?.close().catch(() => undefined)
    await authRuntime.close().catch(() => undefined)
    await operator.close().catch(() => undefined)
  }
}

if (import.meta.main) await run()
