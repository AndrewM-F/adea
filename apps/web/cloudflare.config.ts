import { bindings, defineConfig, exports, triggers } from 'cf/config'

// Deploy source of truth for `cf deploy --prebuilt`. The Vite plugin keeps
// reading wrangler.jsonc at build time (configPath); the emitted
// dist/server redirect is only used by the legacy wrangler path.
//
// Every hosted value the Worker reads from `process.env` MUST be declared
// here: this config replaces the whole binding set on each deploy, so a
// value that only exists as a dashboard secret silently disappears on the
// next `cf deploy`. That is how the 2026-10-01 migration lost the Control
// Plane proxy configuration and took the Plugins marketplace down with it.
// Production credentials are script-scoped secrets. Public origins and
// identifiers use text bindings; preview credentials use an isolated Secrets Store.
const productionAuthHyperdriveId = '9a8c286d8b374a8c83cf05534195a53a'
const productionHyperdriveId = '5faad934a0a14a29bbb4780ca2f53fa6'
const ACCOUNT_ID = 'aa2dc82d7e02aff12b77800a8201df3f'
const controlPlaneStore = 'b3a1b4e8427a4d23ac7925cc18a7a2ac'
/** The Workers VPC service `octy-control-api`: control-api's private host and port on Railway. */
export const CONTROL_PLANE_VPC_SERVICE_ID = '01a28981-6a63-7a33-b74c-9c876d9e2829'
export const CONTROL_PLANE_PRIVATE_ORIGIN = 'http://control-planecontrol-api.railway.internal:8080'
/** Names no real workspace: the release chain's readiness check signs for this one only. */
const CONTROL_PLANE_PROBE_WORKSPACE_ID = 'wsp_00000000000000000000000000'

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

const productionSecretNames = [
  'ADEA_RAILWAY_PRODUCTION_DATABASE_URL',
  'ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL',
  'ADEA_RAILWAY_PRODUCTION_AUTH_DATABASE_URL',
  'ADEA_RAILWAY_PRODUCTION_AUTH_SECRET',
  'ADEA_RAILWAY_PRODUCTION_AUTH_TRUSTED_ORIGINS',
  'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL',
  'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS',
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
    DATABASE_URL: secret(databaseUrl),
    AUTH_BASE_URL: secret(authBaseUrl),
    AUTH_SECRET: secret(cookieSecret),
    AUTH_DATABASE_URL: secret(PREVIEW_AUTH_DATABASE_SECRET),
    AUTH_TRUSTED_ORIGINS: secret(trustedOrigins),
  }
}

/**
 * When the Worker's `scheduled` handler sweeps ended guest links (#409, src/server/guest-share-sweep.ts):
 * hourly, off the top of the hour. Production only; wrangler.jsonc's `triggers.crons` matches it.
 */
export const GUEST_SHARE_SWEEP_SCHEDULE = '17 * * * *'

/** The guest link routes' per-address budget; wrangler.jsonc's `ratelimits` entry matches it. */
export const GUEST_SHARE_LIMIT = { namespace: '4090', simple: { limit: 30, period: 60 } } as const

export function productionEnv() {
  return {
    AUTH_EMAIL: bindings.sendEmail({ allowedSenderAddresses: ['team@adea.dev'] }),
    AUTH_EMAIL_PROVIDER: bindings.text('resend'),
    AUTH_RESEND_API_KEY: bindings.secret(),
    ASSETS: bindings.assets(),
    HYPERDRIVE: bindings.hyperdrive({ id: productionHyperdriveId }),
    AUTH_HYPERDRIVE: bindings.hyperdrive({ id: productionAuthHyperdriveId }),
    // The production Control Plane (Railway), reached only over Railway's private network: the
    // CONTROL_PLANE_API Workers VPC service (Cloudflare Tunnel to control-api's private host and
    // port) carries every request for this origin (src/server/control-plane-transport.ts). Without
    // the binding a plain-HTTP origin fails closed. Mirrored in wrangler.jsonc.
    CONTROL_PLANE_ORIGIN: bindings.text(CONTROL_PLANE_PRIVATE_ORIGIN),
    CONTROL_PLANE_API: bindings.vpcService({ id: CONTROL_PLANE_VPC_SERVICE_ID }),
    // The release chain's readiness check (src/server/production-private-probe.ts). Mirrored in
    // wrangler.jsonc.
    CONTROL_PLANE_PROBE_WORKSPACE_ID: bindings.text(CONTROL_PLANE_PROBE_WORKSPACE_ID),
    // Per-request signer (ADR 0013, docs/control-plane-credentials.md).
    // The issuer must equal the Control Plane's
    // CONTROL_PLANE_SERVICE_AUTH_ISSUER. Mirrored in wrangler.jsonc.
    CONTROL_PLANE_SIGNING_KEY: bindings.secret(),
    CONTROL_PLANE_SIGNING_KEY_ID: bindings.text('octy-web-signer-2026-10-30'),
    CONTROL_PLANE_SIGNING_ISSUER: bindings.text('https://m9-certification.control-plane.invalid'),
    // Railway-managed PostgreSQL: the runtime role's URL. The Worker prefers the
    // Hyperdrive binding above and falls back to this one where the binding is
    // absent (local development, tests).
    DATABASE_URL: bindings.secret(),
    // Product cookie scope and auth-mail links use the canonical public origin.
    AUTH_BASE_URL: bindings.text('https://octy.ink'),
    // The Agent Sim frame Worker (scripts/build/write-sim-host-wrangler-config.ts). Production only:
    // wrangler.jsonc drives local dev and the visual lane, which must not point at the production
    // frame (its frame-ancestors admit only octy.ink and the desktop shell).
    ADEA_SIM_ORIGIN: bindings.text('https://agent-sim.adea-ai.workers.dev'),
    // Rotating the auth secret invalidates every Worker session.
    AUTH_SECRET: bindings.secret(),
    // The database the auth schema lives in. It is a separate schema on the
    // same Railway-managed PostgreSQL, with its own runtime role.
    AUTH_DATABASE_URL: bindings.secret(),
    // Signs notifications to browsers (src/server/push/send.ts): a P-256 private key as a JWK. The
    // public half goes to each browser that subscribes, so a new key ends every subscription.
    PUSH_VAPID_KEY: bindings.secret(),
    // Browser-auth trusted origins (Better Auth and the same-origin check on browser routes). The
    // desktop lane is separate: `DESKTOP_AUTH_TRUSTED_ORIGINS`, or its fixed loopback shell origin.
    AUTH_TRUSTED_ORIGINS: bindings.text('https://octy.ink,https://adea.dev'),
    // The Pi device relay (src/server/pi-device-relay.ts), production only: it routes lead calls
    // to the user's own machine and never opens them; wrangler.jsonc, which this mirrors, lists what
    // it stores.
    PI_DEVICE_RELAY: bindings.durableObject({ worker: 'octy-web', exportName: 'PiDeviceRelay' }),
    // Better Auth's scrypt (src/server/password-hasher.ts), production only: on Workers Free a
    // password hash exceeds the request's 10 ms CPU limit. Stores nothing. Mirrored in wrangler.jsonc.
    PASSWORD_HASHER: bindings.durableObject({ worker: 'octy-web', exportName: 'PasswordHasher' }),
    // Serves requests off the Worker's 10 ms CPU limit (src/server/request-runner.ts), production
    // only. Stores only its daily request count. Mirrored in wrangler.jsonc.
    REQUEST_RUNNER: bindings.durableObject({ worker: 'octy-web', exportName: 'RequestRunner' }),
    // Per-link push nudge relay for external agents (src/server/external-agent-relay.ts),
    // production only. Holds hibernatable desktop WebSockets; stores nothing. Mirrored in wrangler.jsonc.
    EXTERNAL_AGENT_RELAY: bindings.durableObject({
      worker: 'octy-web',
      exportName: 'ExternalAgentRelay',
    }),
    // The deployed version's id, which names its RequestRunner object, so a deploy serves from new
    // code at once. Mirrored in wrangler.jsonc.
    CF_VERSION_METADATA: bindings.versionMetadata(),
    // The per-address budget of the guest link routes (#409, src/server/effect/guest-shares.ts):
    // counts only, keyed by a digest of the address, nothing stored. Mirrored in wrangler.jsonc.
    GUEST_SHARE_LIMITER: bindings.rateLimit(GUEST_SHARE_LIMIT),
    // Guest links of one conversation (#409), on after two internal security reviews. Mirrored in
    // wrangler.jsonc.
    ADEA_GUEST_SHARES: bindings.text('enabled'),
    ADEA_GUEST_ORIGIN: bindings.text('https://guest.octy.ink'),
  }
}

/** Where the production database (Railway, us-east4) runs, as a Workers placement region. */
const PRODUCTION_DATABASE_REGION = 'gcp:us-east4'

/** The Durable Object classes the production Worker defines (`src/start/worker.ts`). */
export const productionExports = {
  PiDeviceRelay: exports.durableObject({ storage: 'sqlite' }),
  PasswordHasher: exports.durableObject({ storage: 'sqlite' }),
  RequestRunner: exports.durableObject({ storage: 'sqlite' }),
  ExternalAgentRelay: exports.durableObject({ storage: 'sqlite' }),
}

export default defineConfig(({ isPreview, mode }) => {
  const preview = isPreview || mode === 'preview'
  return {
    accountId: ACCOUNT_ID,
    worker: {
      name: 'octy-web',
      compatibilityDate: '2026-08-01',
      compatibilityFlags: [
        'nodejs_compat',
        'global_fetch_strictly_public',
        'enable_request_signal',
      ],
      entrypoint: 'dist/server/index.js',
      exports: preview ? undefined : productionExports,
      // Run the API next to the database (adea#292). Every authenticated request makes many
      // sequential Hyperdrive round trips to the Railway PostgreSQL in us-east4, so from the
      // visitor's own data center a single read took 1.3 to 3.6 s. The hint places the Worker in the
      // data center closest to that region; static assets are still served at the edge. Production
      // only: a Preview's isolated database may live elsewhere.
      placement: preview ? undefined : { region: PRODUCTION_DATABASE_REGION },
      workersDev: false,
      // The product and cookieless guest Custom Domains are production-only.
      domains: preview ? undefined : ['octy.ink', 'guest.octy.ink'],
      // The guest link sweep (#409). Production only: a Preview runs no cron.
      triggers: preview
        ? undefined
        : [triggers.scheduled({ schedule: GUEST_SHARE_SWEEP_SCHEDULE })],
      // Keep production's existing Preview URL setting.
      previewUrls: preview ? undefined : true,
      // Console diagnostics only: no per-request invocation log (country, headers, full URL), no
      // traces, query strings redacted, nothing exported. Mirrors wrangler.jsonc; see
      // docs/privacy.md (enforced by `bun run check:privacy`).
      observability: {
        enabled: true,
        headSamplingRate: 1,
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: false },
        traces: { enabled: false },
      },
      assets: {
        notFoundHandling: 'none',
        runWorkerFirst: ['/api/*'],
      },
      env: preview ? previewEnv() : productionEnv(),
    },
  }
})
