import { bindings, defineConfig, exports } from 'cf/config'

// Deploy source of truth for `cf deploy --prebuilt`. The Vite plugin keeps
// reading wrangler.jsonc at build time (configPath); the emitted
// dist/server redirect is only used by the legacy wrangler path.
//
// Every hosted value the Worker reads from `process.env` MUST be declared
// here: this config replaces the whole binding set on each deploy, so a
// value that only exists as a dashboard secret silently disappears on the
// next `cf deploy`. That is how the 2026-10-01 migration lost the Control
// Plane proxy configuration and took the Plugins marketplace down with it.
// Production secrets come from the account Secrets Store; the isolated Sim rehearsal app
// declares its own per-script AUTH_SECRET binding. Plain identifiers stay in `text` bindings.
const productionAuthHyperdriveId = '9a8c286d8b374a8c83cf05534195a53a'
export const SIM_REHEARSAL_APP_WORKER = 'agent-sim-rehearsal-app'
export const SIM_REHEARSAL_APP_ORIGIN = 'https://agent-sim-rehearsal-app.adea-ai.workers.dev'
export const SIM_REHEARSAL_FRAME_ORIGIN = 'https://agent-sim-rehearsal.adea-ai.workers.dev'
export const SIM_REHEARSAL_APP_SELECTION = {
  appHyperdriveId: 'ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID',
  authHyperdriveId: 'ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID',
} as const
const productionHyperdriveId = '5faad934a0a14a29bbb4780ca2f53fa6'
const ACCOUNT_ID = 'aa2dc82d7e02aff12b77800a8201df3f'
const controlPlaneStore = 'b3a1b4e8427a4d23ac7925cc18a7a2ac'

// A Preview build is evaluated with `ctx.isPreview` (cf-wrangler build --mode
// preview with CLOUDFLARE_PREVIEW_BUILD=true). Nothing below swaps bindings by
// itself, so this file does: a Preview Worker runs unreviewed pull-request code
// and must never carry the production Hyperdrive, the production database and
// auth secrets, the auth secret, or the Control Plane signer. Without the
// explicit preview selection below there is nothing safe to deploy, so the
// build stops (see `previewEnv`): an assets-only Worker answers every API route
// with a 500, and a preview that cannot work must not be reported as one.
type EnvSource = Record<string, string | undefined>

export const PREVIEW_SELECTION = {
  hyperdriveId: 'ADEA_PREVIEW_HYPERDRIVE_ID',
  authHyperdriveId: 'ADEA_PREVIEW_AUTH_HYPERDRIVE_ID',
  storeId: 'ADEA_PREVIEW_SECRETS_STORE_ID',
  databaseUrl: 'ADEA_PREVIEW_DATABASE_URL_SECRET',
  authBaseUrl: 'ADEA_PREVIEW_AUTH_BASE_URL_SECRET',
  cookieSecret: 'ADEA_PREVIEW_AUTH_COOKIE_SECRET_NAME',
  trustedOrigins: 'ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS_SECRET',
} as const

// The auth service reads its own database through `AUTH_DATABASE_URL`, and that
// database is the one the auth schema lives in. Its secret name is fixed while
// the connection config is selected separately, so both preview Hyperdrives can
// target the same isolated database using different least-privilege login roles.
export const PREVIEW_AUTH_DATABASE_SECRET = 'ADEA_PREVIEW_AUTH_DATABASE_URL'

// The two origin-bearing records have a second, separately named pair for the octy.ink product
// Worker. The first pair stays in the store unchanged for the previous `adea-web` deployments, so a
// rollback keeps the bindings it was deployed with. Both pairs are production records.
export const PRODUCT_ORIGIN_SECRETS = {
  authBaseUrl: 'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL',
  authTrustedOrigins: 'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS',
} as const

const productionSecretNames = [
  'ADEA_RAILWAY_PRODUCTION_DATABASE_URL',
  'ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL',
  'ADEA_RAILWAY_PRODUCTION_AUTH_DATABASE_URL',
  'ADEA_RAILWAY_PRODUCTION_AUTH_SECRET',
  'ADEA_RAILWAY_PRODUCTION_AUTH_TRUSTED_ORIGINS',
  PRODUCT_ORIGIN_SECRETS.authBaseUrl,
  PRODUCT_ORIGIN_SECRETS.authTrustedOrigins,
  'ADEA_CONTROL_PLANE_SIGNING_KEY',
  'ADEA_RESEND_AUTH_EMAIL_API_KEY',
]

// A Preview Worker needs dedicated preview resources. The selection is all or
// nothing, and every value must be a preview resource, never a production one.
// With no selection the build fails closed: deploying the production bindings
// would hand pull-request code production data, and deploying assets only would
// publish a "preview" whose API answers 500. Blocking is the truthful result
// until isolated preview resources exist and are selected.
export function previewEnv(source: EnvSource = process.env) {
  const assets = { ASSETS: bindings.assets() }
  const selected = Object.fromEntries(
    Object.entries(PREVIEW_SELECTION).map(([key, name]) => [key, source[name]?.trim() || undefined])
  ) as Record<keyof typeof PREVIEW_SELECTION, string | undefined>
  const present = Object.values(selected).filter(Boolean).length
  if (present === 0) {
    throw new Error(
      'Preview deployment blocked: no isolated preview resources are configured. ' +
        `Select dedicated preview resources with ${Object.values(PREVIEW_SELECTION).join(', ')} ` +
        '(see apps/web/CLOUDFLARE.md); a preview never falls back to production bindings or to an assets-only Worker.'
    )
  }
  if (present !== Object.keys(PREVIEW_SELECTION).length) {
    throw new Error(
      `Preview data bindings are all or nothing: set every one of ${Object.values(PREVIEW_SELECTION).join(', ')} or none`
    )
  }
  const {
    hyperdriveId,
    authHyperdriveId,
    storeId,
    databaseUrl,
    authBaseUrl,
    cookieSecret,
    trustedOrigins,
  } = selected as Record<keyof typeof PREVIEW_SELECTION, string>
  for (const [name, id] of [
    [PREVIEW_SELECTION.hyperdriveId, hyperdriveId],
    [PREVIEW_SELECTION.authHyperdriveId, authHyperdriveId],
  ]) {
    if (!/^[a-f0-9]{32}$/u.test(id)) {
      throw new Error(`Preview Hyperdrive ID ${name} must be lowercase 32-character hexadecimal`)
    }
  }
  const productionHyperdriveIds = [productionHyperdriveId, productionAuthHyperdriveId]
  if (
    productionHyperdriveIds.includes(hyperdriveId) ||
    productionHyperdriveIds.includes(authHyperdriveId) ||
    storeId === controlPlaneStore
  ) {
    throw new Error('Preview bindings must not use the production Hyperdrive or Secrets Store')
  }
  if (hyperdriveId === authHyperdriveId) {
    throw new Error('Preview app and auth databases must use separate Hyperdrive configs')
  }
  for (const name of [databaseUrl, authBaseUrl, cookieSecret, trustedOrigins]) {
    if (productionSecretNames.includes(name) || !/preview/i.test(name)) {
      throw new Error(`Preview secret "${name}" must be a dedicated preview secret`)
    }
  }
  // The auth database record is fixed rather than selected, so it carries the same
  // guarantee by inspection: it is a dedicated preview record and never a production one.
  if (
    productionSecretNames.includes(PREVIEW_AUTH_DATABASE_SECRET) ||
    !/preview/i.test(PREVIEW_AUTH_DATABASE_SECRET)
  ) {
    throw new Error(
      `Preview secret "${PREVIEW_AUTH_DATABASE_SECRET}" must be a dedicated preview secret`
    )
  }
  const secret = (secretName: string) => bindings.secretsStoreSecret({ storeId, secretName })
  return {
    ...assets,
    HYPERDRIVE: bindings.hyperdrive({ id: hyperdriveId }),
    AUTH_HYPERDRIVE: bindings.hyperdrive({ id: authHyperdriveId }),
    ADEA_SIM_ORIGIN: bindings.text('https://agent-sim-rehearsal.adea-ai.workers.dev'),
    DATABASE_URL: secret(databaseUrl),
    AUTH_BASE_URL: secret(authBaseUrl),
    AUTH_SECRET: secret(cookieSecret),
    AUTH_DATABASE_URL: secret(PREVIEW_AUTH_DATABASE_SECRET),
    AUTH_TRUSTED_ORIGINS: secret(trustedOrigins),
  }
}

/**
 * Isolated Adea API Worker used only by the hosted Sim rehearsal desktop client.
 * It intentionally has no Secrets Store or direct database URL binding: the two dedicated
 * scratch Hyperdrives are the only database paths, while AUTH_SECRET is a script-scoped secret.
 */
export function simRehearsalAppEnv(source: EnvSource = process.env) {
  const appHyperdriveId = source[SIM_REHEARSAL_APP_SELECTION.appHyperdriveId]?.trim()
  const authHyperdriveId = source[SIM_REHEARSAL_APP_SELECTION.authHyperdriveId]?.trim()
  if (!appHyperdriveId || !authHyperdriveId) {
    throw new Error(
      `Sim rehearsal app needs both ${Object.values(SIM_REHEARSAL_APP_SELECTION).join(', ')}`
    )
  }
  for (const [name, id] of Object.entries({ appHyperdriveId, authHyperdriveId })) {
    if (!/^[a-f0-9]{32}$/u.test(id)) {
      throw new Error(`Sim rehearsal app ${name} must be a Hyperdrive ID`)
    }
  }
  if (
    appHyperdriveId === productionHyperdriveId ||
    appHyperdriveId === productionAuthHyperdriveId ||
    authHyperdriveId === productionHyperdriveId ||
    authHyperdriveId === productionAuthHyperdriveId
  ) {
    throw new Error('Sim rehearsal app must not use a production Hyperdrive')
  }
  if (appHyperdriveId === authHyperdriveId) {
    throw new Error('Sim rehearsal app and auth Hyperdrives must be distinct')
  }
  return {
    ASSETS: bindings.assets(),
    HYPERDRIVE: bindings.hyperdrive({ id: appHyperdriveId }),
    AUTH_HYPERDRIVE: bindings.hyperdrive({ id: authHyperdriveId }),
    AUTH_BASE_URL: bindings.text(SIM_REHEARSAL_APP_ORIGIN),
    AUTH_SECRET: bindings.secret(),
    AUTH_TRUSTED_ORIGINS: bindings.text(`${SIM_REHEARSAL_APP_ORIGIN},http://127.0.0.1:4789`),
    DESKTOP_AUTH_TRUSTED_ORIGINS: bindings.text('http://127.0.0.1:4789'),
    ADEA_SIM_REHEARSAL_APP: bindings.text('true'),
    ADEA_SIM_ORIGIN: bindings.text(SIM_REHEARSAL_FRAME_ORIGIN),
  }
}

export function productionEnv() {
  return {
    AUTH_EMAIL: bindings.sendEmail({ allowedSenderAddresses: ['team@adea.dev'] }),
    AUTH_EMAIL_PROVIDER: bindings.text('resend'),
    AUTH_RESEND_API_KEY: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: 'ADEA_RESEND_AUTH_EMAIL_API_KEY',
    }),
    ASSETS: bindings.assets(),
    HYPERDRIVE: bindings.hyperdrive({ id: productionHyperdriveId }),
    AUTH_HYPERDRIVE: bindings.hyperdrive({ id: productionAuthHyperdriveId }),
    // Marketplace proxy: production Control Plane (Railway).
    CONTROL_PLANE_ORIGIN: bindings.text(
      'https://control-planecontrol-api-production.up.railway.app'
    ),
    // Per-request signer (ADR 0013, docs/control-plane-credentials.md).
    // The issuer must equal the Control Plane's
    // CONTROL_PLANE_SERVICE_AUTH_ISSUER. Mirrored in wrangler.jsonc.
    CONTROL_PLANE_SIGNING_KEY: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: 'ADEA_CONTROL_PLANE_SIGNING_KEY',
    }),
    CONTROL_PLANE_SIGNING_KEY_ID: bindings.text('adea-web-signer-2026-10'),
    CONTROL_PLANE_SIGNING_ISSUER: bindings.text('https://m9-certification.control-plane.invalid'),
    // Railway-managed PostgreSQL: the runtime role's URL. The Worker prefers the
    // Hyperdrive binding above and falls back to this one where the binding is
    // absent (local development, tests).
    DATABASE_URL: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: 'ADEA_RAILWAY_PRODUCTION_DATABASE_URL',
    }),
    // The self-hosted auth service reads its own configuration under these
    // names. `AUTH_BASE_URL` is the public app origin that serves the
    // same-origin `/api/auth/*` proxy, so Better Auth scopes its cookies to the
    // app host; it is kept in the store so the value can follow the origin
    // without a code change. The product origin is octy.ink and is bound from
    // its own record, `ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL` stays as it was.
    AUTH_BASE_URL: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: PRODUCT_ORIGIN_SECRETS.authBaseUrl,
    }),
    // Rotating the auth secret invalidates every Worker session.
    AUTH_SECRET: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: 'ADEA_RAILWAY_PRODUCTION_AUTH_SECRET',
    }),
    // The database the auth schema lives in. It is a separate schema on the
    // same Railway-managed PostgreSQL, with its own runtime role.
    AUTH_DATABASE_URL: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: 'ADEA_RAILWAY_PRODUCTION_AUTH_DATABASE_URL',
    }),
    // Browser-auth trusted origins (Better Auth and the same-origin check on browser routes). The
    // desktop lane is separate: `DESKTOP_AUTH_TRUSTED_ORIGINS`, or its fixed loopback shell origin.
    AUTH_TRUSTED_ORIGINS: bindings.secretsStoreSecret({
      storeId: controlPlaneStore,
      secretName: PRODUCT_ORIGIN_SECRETS.authTrustedOrigins,
    }),
    // The Pi device relay (src/server/pi-device-relay.ts), production only: it routes lead calls
    // to the user's own machine and stores nothing. Mirrored in wrangler.jsonc.
    PI_DEVICE_RELAY: bindings.durableObject({ worker: 'octy-web', exportName: 'PiDeviceRelay' }),
  }
}

/** The Durable Object classes the production Worker defines (`src/start/worker.ts`). */
export const productionExports = {
  PiDeviceRelay: exports.durableObject({ storage: 'sqlite' }),
}

export default defineConfig(({ isPreview, mode }) => {
  const isSimRehearsalApp = mode === 'sim-rehearsal-app'
  return {
    accountId: ACCOUNT_ID,
    worker: {
      name: isSimRehearsalApp ? SIM_REHEARSAL_APP_WORKER : 'octy-web',
      compatibilityDate: '2026-08-01',
      compatibilityFlags: [
        'nodejs_compat',
        'global_fetch_strictly_public',
        'enable_request_signal',
      ],
      entrypoint: 'dist/server/index.js',
      exports: isSimRehearsalApp || isPreview || mode === 'preview' ? undefined : productionExports,
      // The dedicated rehearsal script is intentionally reachable on workers.dev so the
      // loopback desktop shell can proxy its authenticated API requests. The product Worker
      // remains on octy.ink with no workers.dev hostname.
      workersDev: isSimRehearsalApp,
      // The live product Custom Domain is declared only for production. Neither rehearsal nor
      // Preview may claim the production hostname.
      domains: isPreview || mode === 'preview' || isSimRehearsalApp ? undefined : ['octy.ink'],
      // Keep production's existing Preview URL setting. The rehearsal uses only its fixed
      // workers.dev name, with no per-deployment preview URL.
      previewUrls: isSimRehearsalApp ? false : isPreview || mode === 'preview' ? undefined : true,
      observability: {
        enabled: true,
        headSamplingRate: 1,
      },
      assets: {
        notFoundHandling: 'none',
        runWorkerFirst: ['/api/*'],
      },
      env: isSimRehearsalApp
        ? simRehearsalAppEnv()
        : isPreview || mode === 'preview'
          ? previewEnv()
          : productionEnv(),
    },
  }
})
