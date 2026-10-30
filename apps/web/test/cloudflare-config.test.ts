import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import config, {
  previewEnv,
  productionEnv,
  simRehearsalAppEnv,
  SIM_REHEARSAL_APP_ORIGIN,
  SIM_REHEARSAL_APP_SELECTION,
  SIM_REHEARSAL_APP_WORKER,
  SIM_REHEARSAL_FRAME_ORIGIN,
} from '../cloudflare.config'

type Resolved = {
  accountId: string
  worker: {
    env: Record<string, { type: string; [key: string]: unknown }>
    compatibilityFlags: string[]
    name: string
    workersDev: boolean
    domains?: string[]
    previewUrls?: boolean
  }
}
const evaluate = (context: { isPreview: boolean; mode: string | undefined }) =>
  (config as unknown as (context: unknown) => Resolved)(context)

const productionEnvironment = productionEnv() as unknown as Resolved['worker']['env']
const productionHyperdriveId = productionEnvironment.HYPERDRIVE!.id as string
const productionAuthHyperdriveId = productionEnvironment.AUTH_HYPERDRIVE!.id as string
const productionStoreId = (productionEnvironment.DATABASE_URL as { storeId: string }).storeId

const selection = {
  ADEA_PREVIEW_HYPERDRIVE_ID: '11111111111111111111111111111111',
  ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: '33333333333333333333333333333333',
  ADEA_PREVIEW_SECRETS_STORE_ID: '22222222222222222222222222222222',
  ADEA_PREVIEW_DATABASE_URL_SECRET: 'ADEA_PREVIEW_DATABASE_URL',
  ADEA_PREVIEW_AUTH_BASE_URL_SECRET: 'ADEA_PREVIEW_AUTH_BASE_URL',
  ADEA_PREVIEW_AUTH_COOKIE_SECRET_NAME: 'ADEA_PREVIEW_AUTH_COOKIE_SECRET',
  ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS_SECRET: 'ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS',
}

// A Preview Worker runs unreviewed pull-request code. These pin that a Preview
// build never emits a production data or credential binding on its own, and
// that the production build is exactly what it was.
describe('cloudflare.config.ts preview isolation', () => {
  test('only the production Worker defines and binds the Pi device relay, in both configs', async () => {
    const production = evaluate({ isPreview: false, mode: undefined }) as unknown as {
      worker: { env: Record<string, unknown>; exports?: Record<string, unknown> }
    }
    expect(production.worker.env.PI_DEVICE_RELAY).toMatchObject({
      worker: 'octy-web',
      exportName: 'PiDeviceRelay',
    })
    expect(Object.keys(production.worker.exports ?? {})).toEqual(['PiDeviceRelay'])
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as {
      durable_objects: { bindings: unknown[] }
      migrations: { tag: string; new_sqlite_classes: string[] }[]
    }
    expect(wrangler.durable_objects.bindings).toEqual([
      { name: 'PI_DEVICE_RELAY', class_name: 'PiDeviceRelay' },
    ])
    expect(wrangler.migrations).toEqual([
      { tag: 'v1-pi-device-relay', new_sqlite_classes: ['PiDeviceRelay'] },
    ])
  })

  test('the release deployment enables incoming request cancellation', () => {
    const production = evaluate({ isPreview: false, mode: undefined })
    expect(production.worker.compatibilityFlags).toContain('enable_request_signal')
  })

  test('a production build keeps the full production binding set', () => {
    const production = evaluate({ isPreview: false, mode: undefined }).worker.env
    expect(Object.keys(production).toSorted()).toEqual([
      'ASSETS',
      'AUTH_BASE_URL',
      'AUTH_DATABASE_URL',
      'AUTH_EMAIL',
      'AUTH_EMAIL_PROVIDER',
      'AUTH_HYPERDRIVE',
      'AUTH_RESEND_API_KEY',
      'AUTH_SECRET',
      'AUTH_TRUSTED_ORIGINS',
      'CONTROL_PLANE_ORIGIN',
      'CONTROL_PLANE_SIGNING_ISSUER',
      'CONTROL_PLANE_SIGNING_KEY',
      'CONTROL_PLANE_SIGNING_KEY_ID',
      'DATABASE_URL',
      'HYPERDRIVE',
      'PI_DEVICE_RELAY',
    ])
    expect(production.AUTH_HYPERDRIVE).toEqual({
      type: 'hyperdrive',
      id: '9a8c286d8b374a8c83cf05534195a53a',
    })
    expect(production.AUTH_EMAIL_PROVIDER).toEqual({ type: 'text', value: 'resend' })
    expect(production.AUTH_RESEND_API_KEY).toMatchObject({
      type: 'secrets-store-secret',
      secretName: 'ADEA_RESEND_AUTH_EMAIL_API_KEY',
    })
    expect(production.HYPERDRIVE).toEqual({ type: 'hyperdrive', id: productionHyperdriveId })
    expect(production.DATABASE_URL).toMatchObject({
      type: 'secrets-store-secret',
      secretName: 'ADEA_RAILWAY_PRODUCTION_DATABASE_URL',
    })
  })

  test('a production build binds the self-hosted auth service under its own names', () => {
    const production = evaluate({ isPreview: false, mode: undefined }).worker.env
    // The auth service reads AUTH_BASE_URL, AUTH_SECRET and AUTH_DATABASE_URL. A Worker that
    // binds anything else cannot construct it, and every account session lookup then fails
    // closed.
    expect(production.AUTH_BASE_URL).toMatchObject({
      type: 'secrets-store-secret',
      secretName: 'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL',
    })
    expect(production.AUTH_SECRET).toMatchObject({
      type: 'secrets-store-secret',
      secretName: 'ADEA_RAILWAY_PRODUCTION_AUTH_SECRET',
    })
    expect(production.AUTH_DATABASE_URL).toMatchObject({
      type: 'secrets-store-secret',
      secretName: 'ADEA_RAILWAY_PRODUCTION_AUTH_DATABASE_URL',
    })
  })

  test('the product Worker binds its own origin records and leaves the old pair to old deployments', () => {
    const { worker } = evaluate({ isPreview: false, mode: undefined })
    expect(worker.name).toBe('octy-web')
    expect(worker.env.AUTH_TRUSTED_ORIGINS).toMatchObject({
      type: 'secrets-store-secret',
      secretName: 'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS',
    })
    // The records `adea-web` was deployed with are not referenced any more, and never edited here.
    const bound = JSON.stringify(worker.env)
    expect(bound).not.toContain('ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL')
    expect(bound).not.toContain('ADEA_RAILWAY_PRODUCTION_AUTH_TRUSTED_ORIGINS')
  })

  test('wrangler.jsonc binds the same records and publishes no workers.dev hostname', async () => {
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as {
      name: string
      workers_dev: boolean
      vars: Record<string, string>
      secrets_store_secrets: { binding: string; secret_name: string }[]
    }
    expect(wrangler.name).toBe('octy-web')
    expect(wrangler.workers_dev).toBe(false)
    const record = (binding: string) =>
      wrangler.secrets_store_secrets.find((entry) => entry.binding === binding)?.secret_name
    expect(record('AUTH_BASE_URL')).toBe('ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL')
    expect(record('AUTH_TRUSTED_ORIGINS')).toBe('ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS')
    expect(wrangler.vars.AUTH_EMAIL_PROVIDER).toBe('resend')
    expect(record('AUTH_RESEND_API_KEY')).toBe('ADEA_RESEND_AUTH_EMAIL_API_KEY')
    expect(evaluate({ isPreview: false, mode: undefined }).worker.workersDev).toBe(false)
  })

  test('the live octy.ink Custom Domain is declared for production only, in both configs', async () => {
    // `cf deploy --prebuilt` is strict: a live route the source does not declare aborts the deploy
    // (production run 40144533223). The domain is declared unchanged, and a Preview never carries it.
    expect(evaluate({ isPreview: false, mode: undefined }).worker.domains).toEqual(['octy.ink'])
    expect(evaluate({ isPreview: false, mode: 'production' }).worker.domains).toEqual(['octy.ink'])
    const keys = Object.keys(selection)
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      Object.assign(process.env, selection)
      for (const context of [
        { isPreview: true, mode: 'preview' },
        { isPreview: false, mode: 'preview' },
      ])
        expect(evaluate(context).worker.domains).toBeUndefined()
    } finally {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { routes: { pattern: string; custom_domain?: boolean }[] }
    expect(wrangler.routes).toEqual([{ pattern: 'octy.ink', custom_domain: true }])
  })

  test('the live Preview URLs setting is declared for production only, in both configs', async () => {
    // With a route declared, Wrangler's implicit `preview_urls` default is false, but the live Worker
    // has it true (production run 40145978457). The live value is declared; nothing is enabled.
    expect(evaluate({ isPreview: false, mode: undefined }).worker.previewUrls).toBe(true)
    expect(evaluate({ isPreview: false, mode: 'production' }).worker.previewUrls).toBe(true)
    const keys = Object.keys(selection)
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      Object.assign(process.env, selection)
      for (const context of [
        { isPreview: true, mode: 'preview' },
        { isPreview: false, mode: 'preview' },
      ])
        expect(evaluate(context).worker.previewUrls).toBeUndefined()
    } finally {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { preview_urls?: boolean }
    expect(wrangler.preview_urls).toBe(true)
  })

  test('the pinned cf normalizes live Custom Domain route metadata before its strict comparison', async () => {
    // The live route is read back as { pattern, zone_name, custom_domain, enabled, previews_enabled },
    // but `domains` can only declare { pattern, custom_domain }. cf 1.0.0-beta.14 and later default
    // the local `enabled`/`previews_enabled` and drop a remote `zone_name` the pattern already implies;
    // beta.12 and beta.13 do neither, so strict mode aborted (production run 40145978457).
    // beta.20 also treats an own key set to `undefined` on the remote side as absent: the live
    // `send_email` binding is read back with `destination_address` and `allowed_destination_addresses`
    // as `undefined`, which beta.14 through beta.19 reported as removed keys (`send_email: [ { } ]`,
    // production run 40149890037). That is the first release with the fix, so the pin floor is beta.20.
    // Resolve through the module graph: the install layout decides whether `cf` sits under
    // apps/web/node_modules or is hoisted, so a fixed path is not safe. The package root is two
    // directories above its resolved entry (dist/index.mjs).
    const root = dirname(dirname(Bun.fileURLToPath(import.meta.resolve('cf'))))
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      version: string
    }
    expect(version).toMatch(/^1\.0\.0-beta\.([2-9]\d)$/u)
    const dist = join(root, 'dist')
    const bundles = await Promise.all(
      (await readdir(dist))
        .filter((name) => /^containers-.*\.mjs$/u.test(name))
        .map((name) => readFile(join(dist, name), 'utf8'))
    )
    const diff = bundles.find((text) => text.includes('`getRemoteConfigDiff`'))
    expect(diff).toBeDefined()
    expect(diff).toContain('`normalizeCustomDomainRoute`')
    expect(diff).toContain('`normalizeRemoteCustomDomainRoute`')
    // The comparator drops undefined properties from both sides before diffing, so an absent key
    // and an undefined key are equal. Removed keys with a value stay destructive: the strict check
    // still aborts on a real difference.
    expect(diff).toContain('`omitUndefinedProperties`')
    expect(diff).toContain('`isNonDestructive`')
  })

  test('the pinned cf runs on the Node range the production deploy selects', async () => {
    // The shared deploy workflow has no Node input; it runs the runner image's own Node. The product
    // caller selects the image through `runner`. cf declares which Node versions it supports, and the
    // image must provide one of them: ubuntu-latest (26.04) ships Node 24.21.0, below ^24.22.0.
    const root = dirname(dirname(Bun.fileURLToPath(import.meta.resolve('cf'))))
    const { engines } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      engines: { node: string }
    }
    expect(engines.node).toContain('^22.23.0')
    const workflow = Bun.YAML.parse(
      await Bun.file(
        new URL('../../../.github/workflows/cloudflare-production.yml', import.meta.url)
      ).text()
    ) as { jobs: { production: { uses: string; with: { runner?: string; mode: string } } } }
    const { uses, with: inputs } = workflow.jobs.production
    expect(uses).toContain('/.github/workflows/cloudflare-deploy.yml@')
    expect(inputs.mode).toBe('production')
    expect(inputs.runner).toBe('ubuntu-24.04')
  })

  test('no production binding names the retired provider', () => {
    const production = JSON.stringify(evaluate({ isPreview: false, mode: undefined }).worker.env)
    expect(production).not.toMatch(/external-provider/i)
  })

  test('a preview build with no isolated resources is blocked, not deployed as assets only', () => {
    for (const context of [
      { isPreview: true, mode: 'preview' },
      { isPreview: true, mode: undefined },
      { isPreview: true, mode: 'production' },
      // A preview mode without the preview flag is still a preview.
      { isPreview: false, mode: 'preview' },
    ]) {
      expect(() => evaluate(context)).toThrow('Preview deployment blocked')
    }
    // The message names what to select and never a production resource.
    let message = ''
    try {
      previewEnv({})
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('ADEA_PREVIEW_HYPERDRIVE_ID')
    expect(message).not.toContain(productionHyperdriveId)
    expect(message).not.toContain(productionStoreId)
    // Blank values are no selection either.
    expect(() => previewEnv({ ADEA_PREVIEW_HYPERDRIVE_ID: '  ' })).toThrow('blocked')
  })

  test('a preview build never emits a production binding, with or without a selection', () => {
    const env = previewEnv(selection) as unknown as Resolved['worker']['env']
    const text = JSON.stringify(env)
    for (const forbidden of [
      productionHyperdriveId,
      productionAuthHyperdriveId,
      productionStoreId,
      'PRODUCTION',
      'railway',
    ]) {
      expect(text).not.toContain(forbidden)
    }
    expect(Object.keys(env)).not.toContain('CONTROL_PLANE_SIGNING_KEY')
    expect(Object.keys(env)).not.toContain('CONTROL_PLANE_ORIGIN')
    expect(Object.keys(env)).not.toContain('AUTH_EMAIL_PROVIDER')
    expect(Object.keys(env)).not.toContain('AUTH_RESEND_API_KEY')
  })

  test('a preview with an explicit preview selection gets exactly those bindings', () => {
    const env = previewEnv(selection) as unknown as Resolved['worker']['env']
    expect(Object.keys(env).toSorted()).toEqual([
      'ADEA_SIM_ORIGIN',
      'ASSETS',
      'AUTH_BASE_URL',
      'AUTH_DATABASE_URL',
      'AUTH_HYPERDRIVE',
      'AUTH_SECRET',
      'AUTH_TRUSTED_ORIGINS',
      'DATABASE_URL',
      'HYPERDRIVE',
    ])
    expect(env.HYPERDRIVE).toEqual({ type: 'hyperdrive', id: selection.ADEA_PREVIEW_HYPERDRIVE_ID })
    expect(env.AUTH_HYPERDRIVE).toEqual({
      type: 'hyperdrive',
      id: selection.ADEA_PREVIEW_AUTH_HYPERDRIVE_ID,
    })
    expect(env.ADEA_SIM_ORIGIN).toEqual({
      type: 'text',
      value: 'https://agent-sim-rehearsal.adea-ai.workers.dev',
    })
    expect(env.DATABASE_URL).toEqual({
      type: 'secrets-store-secret',
      storeId: selection.ADEA_PREVIEW_SECRETS_STORE_ID,
      secretName: 'ADEA_PREVIEW_DATABASE_URL',
    })
    // The auth database is a dedicated preview record in the selected preview store.
    expect(env.AUTH_DATABASE_URL).toEqual({
      type: 'secrets-store-secret',
      storeId: selection.ADEA_PREVIEW_SECRETS_STORE_ID,
      secretName: 'ADEA_PREVIEW_AUTH_DATABASE_URL',
    })
    const text = JSON.stringify(env)
    expect(text).not.toContain(productionHyperdriveId)
    expect(text).not.toContain(productionStoreId)
  })

  test('a partial preview selection fails the build closed', () => {
    for (const omitted of Object.keys(selection)) {
      const partial: Record<string, string | undefined> = { ...selection, [omitted]: undefined }
      expect(() => previewEnv(partial)).toThrow('all or nothing')
      expect(() => previewEnv({ ...partial, [omitted]: '  ' })).toThrow('all or nothing')
    }
  })

  test('a preview selection naming a production resource fails the build closed', () => {
    expect(() =>
      previewEnv({
        ...selection,
        ADEA_PREVIEW_HYPERDRIVE_ID: productionHyperdriveId.toUpperCase(),
      })
    ).toThrow('must be lowercase')
    expect(() =>
      previewEnv({
        ...selection,
        ADEA_PREVIEW_HYPERDRIVE_ID: 'abcdefabcdefabcdefabcdefabcdefab',
        ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: 'ABCDEFABCDEFABCDEFABCDEFABCDEFAB',
      })
    ).toThrow('must be lowercase')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_HYPERDRIVE_ID: productionHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: productionHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: productionAuthHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_HYPERDRIVE_ID: productionAuthHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({
        ...selection,
        ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: selection.ADEA_PREVIEW_HYPERDRIVE_ID,
      })
    ).toThrow('separate Hyperdrive configs')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_SECRETS_STORE_ID: productionStoreId })
    ).toThrow('production Hyperdrive or Secrets Store')
    for (const key of [
      'ADEA_PREVIEW_DATABASE_URL_SECRET',
      'ADEA_PREVIEW_AUTH_BASE_URL_SECRET',
      'ADEA_PREVIEW_AUTH_COOKIE_SECRET_NAME',
      'ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS_SECRET',
    ]) {
      for (const name of [
        'ADEA_RAILWAY_PRODUCTION_DATABASE_URL',
        'ADEA_RAILWAY_PRODUCTION_AUTH_SECRET',
        'ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL',
        'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL',
        'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS',
        'ADEA_CONTROL_PLANE_SIGNING_KEY',
        'SOME_OTHER_SECRET',
      ]) {
        expect(() => previewEnv({ ...selection, [key]: name })).toThrow('dedicated preview secret')
      }
    }
  })

  test('the selection is read from the build environment, not baked in', () => {
    const keys = Object.keys(selection)
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      for (const key of keys) delete process.env[key]
      expect(() => evaluate({ isPreview: true, mode: 'preview' })).toThrow('blocked')
      Object.assign(process.env, selection)
      const env = evaluate({ isPreview: true, mode: 'preview' }).worker.env
      expect(env.HYPERDRIVE).toEqual({
        type: 'hyperdrive',
        id: selection.ADEA_PREVIEW_HYPERDRIVE_ID,
      })
    } finally {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
  })

  test('the preview deploy job passes the selection as build input, not deploy secrets', async () => {
    const workflow = Bun.YAML.parse(
      await Bun.file(
        new URL('../../../.github/workflows/cloudflare-preview.yml', import.meta.url)
      ).text()
    ) as {
      jobs: {
        preview: {
          with: Record<string, string>
          secrets: Record<string, unknown>
        }
      }
    }
    const preview = workflow.jobs.preview
    const buildEnv = preview.with['build-env']
    const buildEnvNames = [...buildEnv.matchAll(/"(ADEA_PREVIEW_[A-Z_]+)":/g)].map(
      ([, name]) => name
    )
    expect(buildEnvNames.toSorted()).toEqual(Object.keys(selection).toSorted())
    expect(JSON.stringify(preview.secrets)).not.toContain('ADEA_PREVIEW_')
  })
})

describe('isolated hosted Sim rehearsal app Worker', () => {
  const simSelection = {
    ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID: '33333333333333333333333333333333',
    ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID: '44444444444444444444444444444444',
  }

  test('uses a dedicated script, two isolated database bindings, and one required script secret', () => {
    expect(Object.values(SIM_REHEARSAL_APP_SELECTION)).toEqual([
      'ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID',
      'ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID',
    ])
    const environment = simRehearsalAppEnv(simSelection)
    expect(Object.keys(environment).toSorted()).toEqual([
      'ADEA_SIM_ORIGIN',
      'ADEA_SIM_REHEARSAL_APP',
      'ASSETS',
      'AUTH_BASE_URL',
      'AUTH_HYPERDRIVE',
      'AUTH_SECRET',
      'AUTH_TRUSTED_ORIGINS',
      'DESKTOP_AUTH_TRUSTED_ORIGINS',
      'HYPERDRIVE',
    ])
    expect(environment.HYPERDRIVE).toEqual({
      type: 'hyperdrive',
      id: simSelection.ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID,
    })
    expect(environment.AUTH_HYPERDRIVE).toEqual({
      type: 'hyperdrive',
      id: simSelection.ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID,
    })
    expect(environment.AUTH_SECRET).toMatchObject({ type: 'secret' })
    expect(environment.AUTH_BASE_URL).toEqual({
      type: 'text',
      value: SIM_REHEARSAL_APP_ORIGIN,
    })
    expect(environment.AUTH_TRUSTED_ORIGINS).toEqual({
      type: 'text',
      value: `${SIM_REHEARSAL_APP_ORIGIN},http://127.0.0.1:4789`,
    })
    expect(environment.ADEA_SIM_ORIGIN).toEqual({
      type: 'text',
      value: SIM_REHEARSAL_FRAME_ORIGIN,
    })
    expect(environment.DESKTOP_AUTH_TRUSTED_ORIGINS).toEqual({
      type: 'text',
      value: 'http://127.0.0.1:4789',
    })
    expect(environment.ADEA_SIM_REHEARSAL_APP).toEqual({
      type: 'text',
      value: 'true',
    })
    const bindings = JSON.stringify(environment)
    expect(bindings).not.toContain('DATABASE_URL')
    expect(bindings).not.toContain('SECRETS_STORE')
    expect(bindings).not.toContain('AUTH_SECRET_VALUE')
  })

  test('rejects partial, malformed, production, or reused rehearsal Hyperdrives', () => {
    expect(() => simRehearsalAppEnv({})).toThrow('needs both')
    expect(() =>
      simRehearsalAppEnv({ ...simSelection, ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID: 'bad' })
    ).toThrow('Hyperdrive ID')
    expect(() =>
      simRehearsalAppEnv({
        ...simSelection,
        ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID: productionHyperdriveId.toUpperCase(),
      })
    ).toThrow('Hyperdrive ID')
    expect(() =>
      simRehearsalAppEnv({
        ...simSelection,
        ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID: productionHyperdriveId,
      })
    ).toThrow('production Hyperdrive')
    expect(() =>
      simRehearsalAppEnv({
        ...simSelection,
        ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID: productionEnvironment.AUTH_HYPERDRIVE!.id as string,
      })
    ).toThrow('production Hyperdrive')
    expect(() =>
      simRehearsalAppEnv({
        ...simSelection,
        ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID: simSelection.ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID,
      })
    ).toThrow('must be distinct')
    expect(() =>
      simRehearsalAppEnv({
        ADEA_SIM_REHEARSAL_APP_HYPERDRIVE_ID: 'abcdefabcdefabcdefabcdefabcdefab',
        ADEA_SIM_REHEARSAL_AUTH_HYPERDRIVE_ID: 'ABCDEFABCDEFABCDEFABCDEFABCDEFAB',
      })
    ).toThrow('Hyperdrive ID')
  })

  test('a rehearsal build never points at the product script or custom domain', () => {
    const original = Object.fromEntries(
      Object.keys(simSelection).map((key) => [key, process.env[key]])
    )
    Object.assign(process.env, simSelection)
    try {
      const rehearsal = evaluate({ isPreview: false, mode: 'sim-rehearsal-app' })
      expect(rehearsal.worker.name).toBe(SIM_REHEARSAL_APP_WORKER)
      expect(rehearsal.worker.workersDev).toBe(true)
      expect(rehearsal.worker.domains).toBeUndefined()
      expect(rehearsal.worker.previewUrls).toBe(false)
      expect(rehearsal.worker.env.ADEA_SIM_ORIGIN).toEqual({
        type: 'text',
        value: SIM_REHEARSAL_FRAME_ORIGIN,
      })
      const production = evaluate({ isPreview: false, mode: undefined })
      expect(production.worker.name).toBe('octy-web')
      expect(production.worker.domains).toEqual(['octy.ink'])
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
