import { expect, test } from 'bun:test'
import { serveDesktopClient } from '../apps/desktop/shell/src/client-assets'
import {
  installRendererProbe,
  packagedPreloads,
  earlyModuleProbe,
  hasTrustedRendererOrigin,
  readStageBody,
  rendererProbeScript,
  validateRendererEvidence,
} from './desktop-renderer-probe.mjs'
const nonce = 'a'.repeat(48)
const origin = 'http://127.0.0.1:33333'
test('installed provider-named JavaScript is served without admitting provider execution', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const root = mkdtempSync(join(require('node:os').tmpdir(), 'adea-provider-asset-'))
  const assetRoot = join(root, 'start-assets')
  mkdirSync(assetRoot)
  const name = 'theme-provider-D3ktLVad.js'
  writeFileSync(join(root, 'index.html'), '<html><head></head><body></body></html>')
  writeFileSync(join(assetRoot, name), 'export const fixture = true')
  try {
    let wrapped: any
    const stages: string[] = []
    const written: any[] = []
    const runtime = {
      serve(options: any) {
        wrapped = options.fetch
        return {}
      },
    }
    installRendererProbe(
      runtime,
      { nonce, port: 33333, output: '/tmp/fixture', assetRoot },
      (value) => written.push(value),
      { fetch: async () => new Response() },
      (stage) => stages.push(stage)
    )
    runtime.serve({
      hostname: '127.0.0.1',
      port: 33333,
      fetch: (request: Request) => serveDesktopClient(request, root),
    })
    await wrapped(new Request(origin), {})
    const response = await wrapped(new Request(origin + '/start-assets/' + name), {})
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/javascript')
    expect(await response.text()).toBe('export const fixture = true')
    expect(
      (await wrapped(new Request(origin + '/api/workspaces/bootstrap', { method: 'POST' }), {}))
        .status
    ).toBe(502)
    const acknowledgement = () =>
      new Request(origin + '/__adea_release_probe/' + nonce, {
        method: 'POST',
        headers: { host: new URL(origin).host, origin, 'content-type': 'application/json' },
        body: JSON.stringify(proof),
      })
    expect((await wrapped(acknowledgement(), {})).status).toBe(204)
    expect(
      (await wrapped(new Request(origin + '/start-assets/' + name + '?secret=1'), {})).status
    ).toBe(403)
    expect(
      (await wrapped(new Request(origin + '/start-assets/' + name, { method: 'POST' }), {})).status
    ).toBe(403)
    expect(
      (await wrapped(new Request(origin + '/start-assets/other-provider-Ab12_cd3.js'), {})).status
    ).toBe(403)
    expect((await wrapped(new Request(origin + '/api/provider/sentinel'), {})).status).toBe(403)
    expect((await wrapped(new Request(origin + '/__adea/channel'), {})).status).toBe(403)
    expect(written.at(-1).unexpectedActivity).toBe(true)
    expect((await wrapped(acknowledgement(), {})).status).toBe(400)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('dynamic packaged modules are identified even when absent from the initial preload tags', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const root = mkdtempSync(join(require('node:os').tmpdir(), 'adea-preload-test-'))
  const dynamic = '/start-assets/dynamic-Ab12_cd3.js'
  writeFileSync(join(root, 'dynamic-Ab12_cd3.js'), 'export {}')
  try {
    let wrapped: any
    const stages: string[] = []
    const runtime = {
      serve(options: any) {
        wrapped = options.fetch
        return {}
      },
    }
    installRendererProbe(
      runtime,
      { nonce, port: 33333, output: '/tmp/fixture', assetRoot: root },
      () => {},
      { fetch: async () => new Response() },
      (stage) => stages.push(stage)
    )
    runtime.serve({
      hostname: '127.0.0.1',
      port: 33333,
      fetch: (request: Request) =>
        new URL(request.url).pathname === '/'
          ? new Response('<html><head></head><body></body></html>', {
              headers: { 'content-type': 'text/html' },
            })
          : new Response('module', { headers: { 'content-type': 'text/javascript' } }),
    })
    const doc = await wrapped(new Request(origin), {})
    expect(await doc.text()).toContain(earlyModuleProbe(nonce, [dynamic]))
    await wrapped(new Request(origin + dynamic), {})
    const post = (event: string) =>
      wrapped(
        new Request(origin + '/__adea_release_stage/' + nonce, {
          method: 'POST',
          headers: { host: new URL(origin).host, origin },
          body: JSON.stringify({ event }),
        }),
        {}
      )
    expect((await post('preload-failed-0')).status).toBe(204)
    expect((await post('preload-failed-1')).status).toBe(400)
    expect((await post('early-observer-installed')).status).toBe(204)
    expect((await post('module-script-unlisted')).status).toBe(204)
    expect(stages).toContain('preload-failed ' + dynamic)
    expect(stages).toContain('preload-failure-response ' + dynamic + ' 200 javascript')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
const element = (tagName: string, rel: string, path: string, type = '') => ({
  tagName,
  rel,
  type,
  getAttribute: () => path,
})
test('asset diagnostics only disclose paths from the packaged relative preload allowlist', async () => {
  const asset = '/start-assets/index-Ab12_cd3.js'
  const html = `<html><head><link rel="modulepreload" href="${asset}" nonce="undefined"/><link rel="modulepreload" href="https://evil.test/start-assets/x-Ab12_cd3.js"/><link rel="modulepreload" href="/start-assets/x-Ab12_cd3.js?token=secret"/><link rel="modulepreload" data-href="/start-assets/injected-Ab12_cd3.js"/></head><body></body></html>`
  expect(await packagedPreloads(html)).toEqual([asset])
  expect(
    await packagedPreloads('<link rel="modulepreload" href="/start-assets/x-Ab12_cd3.js#secret"/>')
  ).toEqual([])
  expect(
    await packagedPreloads(
      '<script>"<link rel="modulepreload" href="/start-assets/injected-Ab12_cd3.js">"</script><!-- <link rel="modulepreload" href="/start-assets/hidden-Ab12_cd3.js"> -->'
    )
  ).toEqual([])
  let wrapped: any
  const stages: string[] = []
  const runtime = {
    serve(options: any) {
      wrapped = options.fetch
      return {}
    },
  }
  installRendererProbe(
    runtime,
    { nonce, port: 33333, output: '/tmp/fixture' },
    () => {},
    { fetch: async () => new Response() },
    (stage) => stages.push(stage)
  )
  runtime.serve({
    hostname: '127.0.0.1',
    port: 33333,
    fetch: (request: Request) =>
      new URL(request.url).pathname === '/'
        ? new Response(html, { headers: { 'content-type': 'text/html' } })
        : new Response('module', { headers: { 'content-type': 'text/javascript' } }),
  })
  const doc = await wrapped(new Request(origin), {})
  expect(doc.headers.get('content-security-policy')).toContain("script-src 'self' 'unsafe-inline'")
  expect(await doc.text()).toContain(earlyModuleProbe(nonce, [asset]))
  await wrapped(new Request(origin + asset), {})
  await wrapped(new Request(origin + asset + '?token=secret'), {})
  await wrapped(new Request(origin + '/start-assets/unknown-Ab12_cd3.js'), {})
  const stage = (event: unknown) =>
    wrapped(
      new Request(origin + '/__adea_release_stage/' + nonce, {
        method: 'POST',
        headers: { host: new URL(origin).host, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ event }),
      }),
      {}
    )
  expect((await stage('preload-failed-0')).status).toBe(204)
  for (const bad of [
    'preload-failed-1',
    'preload-failed-00',
    'preload-failed-0\nsecret',
    'preload-failed-https://evil.test',
  ])
    expect((await stage(bad)).status).toBe(400)
  expect(stages).toContain('preload-failed ' + asset)
  expect(stages).toContain('preload-response ' + asset + ' 200 javascript')
  expect(stages.join(' ')).not.toContain('secret')
  expect(stages.join(' ')).not.toContain('unknown')
  expect(stages.join(' ')).not.toContain('evil.test')
})

test('early probe maps only exact asset attributes and fixed module outcomes', () => {
  const { runInNewContext } = require('node:vm')
  const asset = '/start-assets/index-Ab12_cd3.js'
  const listeners: Record<string, (event: any) => void> = {}
  const events: string[] = []
  const wrapper = earlyModuleProbe(nonce, [asset])
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag - writes a static fixture page for a local packaging check
  expect(() => earlyModuleProbe(nonce, ['</script><script>secret'])).toThrow()
  expect(() => earlyModuleProbe('injected', [asset])).toThrow()
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag - writes a static fixture page for a local packaging check
  expect(wrapper.startsWith('<script>')).toBe(true)
  expect(wrapper.endsWith('</script>')).toBe(true)
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag - writes a static fixture page for a local packaging check
  runInNewContext(wrapper.slice('<script>'.length, -'</script>'.length), {
    window: {
      addEventListener: (name: string, callback: any) => {
        listeners[name] = callback
      },
    },
    URL,
    location: { href: origin + '/', origin },
    fetch: (_url: string, init: any) => {
      events.push(JSON.parse(init.body).event)
      return Promise.resolve()
    },
  })
  listeners.error({ target: element('LINK', 'modulepreload', asset) })
  listeners.error({ target: element('LINK', 'modulepreload', origin + asset) })
  listeners.error({ target: element('LINK', 'modulepreload', asset + '?secret') })
  listeners.error({ target: element('LINK', 'modulepreload', 'https://evil.test' + asset) })
  listeners.load({ target: element('SCRIPT', '', asset, 'module') })
  listeners.error({ target: element('SCRIPT', '', asset, 'module') })
  expect(events).toEqual([
    'early-observer-installed',
    'preload-failed-0',
    'preload-failed-0',
    'preload-unlisted',
    'preload-unlisted',
    'module-script-loaded',
    'module-script-failed',
  ])
})
const proof = {
  method: 'native-dom-raf-v1',
  guardInstalled: true,
  bootstrapDenied: true,
  offlineObserved: true,
  unexpectedActivity: false,
  origin,
  samples: 2,
  elapsedMs: 3100,
  visible: true,
  readyState: 'complete',
  width: 1280,
  height: 840,
  interactiveElements: 1,
  textLength: 20,
}

test('renderer origin proof accepts a missing Origin only with the exact browser loopback context', () => {
  const trusted = (headers: Record<string, string>) =>
    hasTrustedRendererOrigin({ headers: new Headers(headers) }, origin)
  const host = new URL(origin).host
  expect(
    trusted({
      host,
      referer: `${origin}/`,
      'sec-fetch-site': 'same-origin',
    })
  ).toBe(true)
  expect(trusted({ host, origin })).toBe(true)
  expect(
    trusted({
      host,
      referer: `${origin}/`,
      'sec-fetch-site': 'cross-site',
    })
  ).toBe(false)
  expect(
    trusted({
      host,
      referer: `${origin}/elsewhere`,
      'sec-fetch-site': 'same-origin',
    })
  ).toBe(false)
  expect(
    trusted({
      host: 'evil.example:33333',
      origin,
      referer: `${origin}/`,
      'sec-fetch-site': 'same-origin',
    })
  ).toBe(false)
  expect(
    trusted({
      host,
      origin: 'http://evil.example',
      referer: `${origin}/`,
      'sec-fetch-site': 'same-origin',
    })
  ).toBe(false)
})
test('server-only, hidden, empty, single-frame or hung renderer evidence cannot qualify', () => {
  for (const bad of [
    {},
    { ...proof, samples: 1 },
    { ...proof, elapsedMs: 0 },
    { ...proof, visible: false },
    { ...proof, interactiveElements: 0 },
    { ...proof, textLength: 0 },
    { ...proof, origin: 'http://other' },
    { ...proof, guardInstalled: false },
    { ...proof, bootstrapDenied: false },
    { ...proof, offlineObserved: false },
    { ...proof, unexpectedActivity: true },
  ])
    expect(() => validateRendererEvidence(bad, origin)).toThrow()
  expect(validateRendererEvidence(proof, origin)).toBe(true)
})
test('preload observes native-renderer acknowledgement without changing protected application routes', async () => {
  let wrapped: any
  const written: any[] = []
  const calls: string[] = []
  const stages: string[] = []
  const globals = {
    fetch: async (url: string) => {
      calls.push(url)
      return new Response('local')
    },
  }
  const runtime = {
    serve(options: any) {
      wrapped = options.fetch
      return {}
    },
  }
  installRendererProbe(
    runtime,
    { nonce, port: 33333, output: '/tmp/fixture' },
    (value) => written.push(value),
    globals,
    (stage) => stages.push(stage)
  )
  await expect(
    globals.fetch('https://releases.adea.ai/managed-pi/0.1.42/managed-pi-0.1.42.archive')
  ).rejects.toThrow('non-loopback')
  await expect(
    globals.fetch('https://api.github.com/repos/adea-ai/adea/releases/latest')
  ).rejects.toThrow('non-loopback')
  expect(calls).toEqual([])
  expect((await globals.fetch(origin)).status).toBe(200)
  runtime.serve({ hostname: 'other', port: 1, fetch: () => new Response('other') })
  expect(stages).toEqual(['serve-other'])
  stages.length = 0
  runtime.serve({
    hostname: '127.0.0.1',
    port: 33333,
    fetch: () =>
      new Response('<html><body><button>Fixture</button></body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  })
  const response = await wrapped(new Request(origin), {})
  expect(stages).toEqual([
    'serve-enter',
    'serve-return',
    'first-request',
    'document-request',
    'document-html',
    'asset-inventory-unavailable',
  ])
  expect(response.headers.get('content-security-policy')).toContain("connect-src 'self'")
  const html = await response.text()
  expect(html).toContain('requestAnimationFrame')
  expect(
    (await wrapped(new Request(origin + '/api/workspaces/bootstrap', { method: 'POST' }), {}))
      .status
  ).toBe(502)
  expect(written).toHaveLength(0)
  const request = (path: string, value: any) =>
    new Request(origin + path, {
      method: 'POST',
      headers: { host: new URL(origin).host, origin, 'content-type': 'application/json' },
      body: JSON.stringify(value),
    })
  expect(
    (
      await wrapped(
        request('/__adea_release_stage/wrong', { event: 'renderer-script-visible' }),
        {}
      )
    ).status
  ).toBe(403)
  expect((await wrapped(new Request(origin + '/__adea_release_stage/' + nonce), {})).status).toBe(
    403
  )
  expect(
    (
      await wrapped(
        new Request(origin + '/__adea_release_stage/' + nonce, {
          method: 'POST',
          headers: { host: new URL(origin).host, origin: 'http://other' },
          body: '{}',
        }),
        {}
      )
    ).status
  ).toBe(403)
  expect(
    (await wrapped(request('/__adea_release_stage/' + nonce, { visibility: 'x'.repeat(300) }), {}))
      .status
  ).toBe(400)
  expect(
    (await wrapped(request('/__adea_release_stage/' + nonce, { visibility: 'invalid' }), {})).status
  ).toBe(400)
  expect(
    (
      await wrapped(
        request('/__adea_release_stage/' + nonce, { event: 'renderer-script-hidden' }),
        {}
      )
    ).status
  ).toBe(204)
  expect(
    (
      await wrapped(
        request('/__adea_release_stage/' + nonce, { event: 'renderer-script-visible' }),
        {}
      )
    ).status
  ).toBe(204)
  const browserStage = new Request(origin + '/__adea_release_stage/' + nonce, {
    method: 'POST',
    headers: {
      host: new URL(origin).host,
      referer: `${origin}/`,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ event: 'module-script-loaded' }),
  })
  expect((await wrapped(browserStage, {})).status).toBe(204)
  expect(stages).toContain('renderer-script-hidden')
  expect(stages).toContain('renderer-script-visible')
  expect(stages).toContain('module-script-loaded')
  for (const event of [
    'dom-content-loaded',
    'security-policy-violation',
    'script-error',
    'runtime-TypeError',
    'runtime-ReferenceError',
    'runtime-SyntaxError',
    'runtime-RangeError',
    'runtime-other',
    'resource-script',
    'resource-link',
    'resource-other',
    'link-modulepreload',
    'link-stylesheet',
    'link-icon',
    'link-other',
    'unhandled-rejection',
  ]) {
    expect((await wrapped(request('/__adea_release_stage/' + nonce, { event }), {})).status).toBe(
      204
    )
    expect(stages).toContain(event)
  }
  expect(written).toHaveLength(0)
  expect((await wrapped(request('/__adea_release_probe/wrong', proof), {})).status).toBe(403)
  expect(stages).toContain('probe-path-mismatch')
  for (const originValue of [null, 'null', 'http://other']) {
    const headers: Record<string, string> = {
      host: new URL(origin).host,
      'content-type': 'application/json',
    }
    if (originValue !== null) headers.origin = originValue
    expect(
      (
        await wrapped(
          new Request(origin + '/__adea_release_probe/' + nonce, {
            method: 'POST',
            headers,
            body: JSON.stringify(proof),
          }),
          {}
        )
      ).status
    ).toBe(403)
  }
  expect(stages).toContain('probe-origin-absent')
  expect(stages).toContain('probe-origin-null')
  expect(stages).toContain('probe-origin-other')
  const spoofed = new Request(origin + '/__adea_release_probe/' + nonce, {
    method: 'POST',
    headers: {
      host: 'evil.example:33333',
      referer: `${origin}/`,
      'sec-fetch-site': 'same-origin',
      'x-secret': 'sentinel-private-header',
    },
    body: JSON.stringify(proof),
  })
  expect((await wrapped(spoofed, {})).status).toBe(403)
  const sameOriginProbe = new Request(origin + '/__adea_release_probe/' + nonce, {
    method: 'POST',
    headers: {
      host: new URL(origin).host,
      'content-type': 'application/json',
      referer: `${origin}/`,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(proof),
  })
  expect((await wrapped(sameOriginProbe, {})).status).toBe(204)
  expect(stages).toContain('probe-referrer-root')
  expect(stages).toContain('probe-fetch-site-same-origin')
  expect(stages).toContain('probe-origin-absent-same-origin')
  expect(stages).toContain('probe-host-mismatch')
  expect(stages).toContain('probe-referrer-absent')
  expect(stages).toContain('probe-fetch-site-absent')
  expect(stages.join('\n')).not.toContain('sentinel-private-header')
  expect(written).toEqual([proof])
  expect(
    (await wrapped(request('/__adea_release_probe/' + nonce, { ...proof, visible: false }), {}))
      .status
  ).toBe(400)
  expect(stages).toContain('probe-evidence-invalid')
  expect((await wrapped(request('/__adea_release_probe/' + nonce, proof), {})).status).toBe(204)
  expect(stages).toContain('probe-accepted')
  expect(stages).toContain('bootstrap-request')
  expect(stages.filter((stage) => stage === 'probe-request')).toHaveLength(1)
  await wrapped(new Request(origin + '/adea-desktop-target.json'), {})
  expect(stages).toContain('target-request')
  expect(written).toEqual([proof, proof])
  await expect(globals.fetch('https://octy.ink/api/sentinel')).rejects.toThrow('non-loopback')
  expect(written.at(-1).unexpectedActivity).toBe(true)
  expect((await wrapped(request('/__adea_release_probe/' + nonce, proof), {})).status).toBe(400)
  expect(stages).toContain('probe-unexpected-activity')
})

test('bootstrap omission, terminal execution and provider activity fail closed', async () => {
  for (const activity of [
    {
      path: '/__adea/invoke',
      body: { cmd: 'dev.runtime.execute.v1', args: { command: { type: 'dev.terminal.create' } } },
    },
    { path: '/__adea/invoke', body: { cmd: 'desktop_auth_start' } },
    { path: '/__adea/channel', body: null },
    { path: '/api/provider/sentinel', body: null },
  ]) {
    let handler: any
    const saved: any[] = []
    let forwarded = 0
    const globals = { fetch: async () => new Response('unused') }
    const runtime = {
      serve(options: any) {
        handler = options.fetch
        return {}
      },
    }
    installRendererProbe(
      runtime,
      { nonce, port: 33333, output: '/tmp/fixture' },
      (value: any) => saved.push(value),
      globals
    )
    runtime.serve({
      hostname: '127.0.0.1',
      port: 33333,
      fetch: () => {
        forwarded++
        return new Response('forwarded')
      },
    })
    const ack = () =>
      new Request(origin + '/__adea_release_probe/' + nonce, {
        method: 'POST',
        headers: { host: new URL(origin).host, origin, 'content-type': 'application/json' },
        body: JSON.stringify(proof),
      })
    expect((await handler(ack(), {})).status).toBe(400)
    expect(
      (await handler(new Request(origin + '/api/workspaces/bootstrap', { method: 'POST' }), {}))
        .status
    ).toBe(502)
    const request = new Request(
      origin + activity.path,
      activity.body ? { method: 'POST', body: JSON.stringify(activity.body) } : {}
    )
    expect((await handler(request, {})).status).toBe(403)
    expect((await handler(ack(), {})).status).toBe(400)
    expect(forwarded).toBe(0)
    expect(saved).toHaveLength(0)
  }
})

test('only credential-free GETs to exact expected update and managed archive URLs are classified as denied startup reads', async () => {
  const urls = [
    'https://api.github.com/repos/adea-ai/adea/releases/latest',
    'https://releases.adea.ai/managed-pi/0.1.42/managed-pi-0.1.42.archive',
  ]
  const invalid = [
    (fetcher: any) => fetcher(urls[0], { method: 'POST' }),
    (fetcher: any) => fetcher(new Request(urls[1], { method: 'POST' })),
    (fetcher: any) => fetcher(new Request(urls[1], { method: 'POST' }), { method: 'GET' }),
    (fetcher: any) => fetcher(urls[0], { headers: { authorization: 'sentinel' } }),
    (fetcher: any) => fetcher(urls[1] + '?unexpected=1'),
    (fetcher: any) => fetcher('https://releases.adea.ai/managed-pi/sentinel'),
  ]
  for (const attempt of invalid) {
    let handler: any
    const globals: any = {
      fetch: async () => {
        throw new Error('unexpected outbound')
      },
    }
    const runtime = {
      serve(options: any) {
        handler = options.fetch
        return {}
      },
    }
    installRendererProbe(runtime, { nonce, port: 33333, output: '/tmp/fixture' }, () => {}, globals)
    runtime.serve({ hostname: '127.0.0.1', port: 33333, fetch: () => new Response('forwarded') })
    await expect(attempt(globals.fetch)).rejects.toThrow('non-loopback')
    expect(
      (await handler(new Request(origin + '/api/workspaces/bootstrap', { method: 'POST' }), {}))
        .status
    ).toBe(502)
    const ack = new Request(origin + '/__adea_release_probe/' + nonce, {
      method: 'POST',
      headers: { host: new URL(origin).host, origin, 'content-type': 'application/json' },
      body: JSON.stringify(proof),
    })
    expect((await handler(ack, {})).status).toBe(400)
  }
  let handler: any
  const globals: any = { fetch: async () => new Response('unexpected') }
  const runtime = {
    serve(options: any) {
      handler = options.fetch
      return {}
    },
  }
  installRendererProbe(runtime, { nonce, port: 33333, output: '/tmp/fixture' }, () => {}, globals)
  runtime.serve({ hostname: '127.0.0.1', port: 33333, fetch: () => new Response('forwarded') })
  expect((await handler(new Request(origin + '/api/workspaces/bootstrap'), {})).status).toBe(403)
  const ack = new Request(origin + '/__adea_release_probe/' + nonce, {
    method: 'POST',
    headers: { host: new URL(origin).host, origin, 'content-type': 'application/json' },
    body: JSON.stringify(proof),
  })
  expect((await handler(ack, {})).status).toBe(400)
})

test('offline managed archive sentinel follows the pinned source version', () => {
  const { readFileSync } = require('node:fs')
  const { resolve } = require('node:path')
  const source = readFileSync(
    resolve(import.meta.dir, '../apps/desktop/shell/src/dev-runtime/harness/managed-pi-driver.ts'),
    'utf8'
  )
  expect(source).toContain("MANAGED_PI_PINNED_VERSION = '0.1.42'")
})

test('script and bridge stages contain only fixed labels', async () => {
  let handler: any
  const stages: string[] = []
  const runtime = {
    serve(options: any) {
      handler = options.fetch
      return {}
    },
  }
  installRendererProbe(
    runtime,
    { nonce, port: 33333, output: '/tmp/fixture' },
    () => {},
    { fetch: async () => new Response('unused') },
    (stage) => stages.push(stage)
  )
  runtime.serve({
    hostname: '127.0.0.1',
    port: 33333,
    fetch: () => new Response('script', { headers: { 'content-type': 'application/javascript' } }),
  })
  await handler(new Request(origin + '/assets/private-name.js'), {})
  await handler(new Request(origin + '/__adea/bridge.js'), {})
  await handler(new Request(origin + '/__adea/handshake'), {})
  expect(stages).toContain('script-request')
  expect(stages).toContain('script-response')
  expect(stages).toContain('bridge-request')
  expect(stages).toContain('bridge-response-ok')
  expect(stages).toContain('handshake-request')
  expect(stages.join(' ')).not.toContain('private-name')
})

test('diagnostics classify failed and wrong-type script responses without exposing paths', async () => {
  for (const [response, expected] of [
    [new Response(null, { status: 404 }), 'bridge-response-failed'],
    [
      new Response('no', { headers: { 'content-type': 'text/plain' } }),
      'bridge-response-wrong-type',
    ],
  ] as const) {
    let handler: any
    const stages: string[] = []
    const runtime = {
      serve(options: any) {
        handler = options.fetch
        return {}
      },
    }
    installRendererProbe(
      runtime,
      { nonce, port: 33333, output: '/tmp/fixture' },
      () => {},
      { fetch: async () => new Response() },
      (stage) => stages.push(stage)
    )
    runtime.serve({ hostname: '127.0.0.1', port: 33333, fetch: () => response.clone() })
    await handler(new Request(origin + '/__adea/bridge.js'), {})
    await handler(new Request(origin + '/private.css'), {})
    expect(stages).toContain(expected)
    if (response.status === 404) {
      expect(stages).toContain('javascript-response-failed')
      expect(stages).toContain('stylesheet-response-failed')
    } else {
      expect(stages).toContain('javascript-response-wrong-type')
      expect(stages).toContain('stylesheet-response-wrong-type')
    }
  }
})

const stageChunks = (parts: number[]) =>
  new ReadableStream({
    start(controller) {
      for (const size of parts) controller.enqueue(new Uint8Array(size).fill(120))
      controller.close()
    },
  })
test('diagnostic body is capped while reading chunked bytes', async () => {
  const request = (parts: number[]) =>
    new Request(origin, { method: 'POST', body: stageChunks(parts), duplex: 'half' } as any)
  expect(await readStageBody(request([100, 156]))).toHaveLength(256)
  await expect(readStageBody(request([100, 157]))).rejects.toThrow('Stage too large')
  await expect(
    readStageBody(
      new Request(origin, { method: 'POST', headers: { 'content-length': '257' }, body: 'x' })
    )
  ).rejects.toThrow('Stage too large')
  expect(await readStageBody(new Request(origin))).toBe('')
})

test('injected renderer diagnostics report fixed events without error details', () => {
  const { runInNewContext } = require('node:vm')
  const listeners: Record<string, (event?: any) => void> = {}
  const events: string[] = []
  const document = {
    visibilityState: 'visible',
    addEventListener(name: string, fn: () => void) {
      listeners[name] = fn
    },
  }
  const window = {
    addEventListener(name: string, fn: () => void) {
      listeners[name] = fn
    },
  }
  class FixtureErrorEvent {
    constructor(public error: { name: string }) {}
  }
  const wrapper = rendererProbeScript(nonce)
  const prefix = '<script>'
  const suffix = '</script>'
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag - writes a static fixture page for a local packaging check
  expect(wrapper.startsWith(prefix)).toBe(true)
  expect(wrapper.endsWith(suffix)).toBe(true)
  const script = wrapper.slice(prefix.length, -suffix.length)
  runInNewContext(script, {
    document,
    window,
    performance: { now: () => 0 },
    requestAnimationFrame() {},
    ErrorEvent: FixtureErrorEvent,
    fetch(_url: string, init: any) {
      events.push(JSON.parse(init.body).event)
      return Promise.resolve()
    },
  })
  listeners.DOMContentLoaded()
  listeners.securitypolicyviolation()
  listeners.error({ target: { tagName: 'SCRIPT' } })
  for (const rel of ['modulepreload', 'stylesheet', 'icon', 'secret'])
    listeners.error({ target: { tagName: 'LINK', rel } })
  listeners.error({ target: { tagName: 'IMG' } })
  for (const name of ['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'secret'])
    listeners.error(new FixtureErrorEvent({ name }))
  listeners.unhandledrejection()
  document.visibilityState = 'hidden'
  listeners.visibilitychange()
  expect(events).toEqual([
    'renderer-script-visible',
    'dom-content-loaded',
    'security-policy-violation',
    'script-error',
    'resource-script',
    'resource-link',
    'link-modulepreload',
    'link-stylesheet',
    'link-icon',
    'link-other',
    'resource-other',
    'runtime-TypeError',
    'runtime-ReferenceError',
    'runtime-SyntaxError',
    'runtime-RangeError',
    'runtime-other',
    'unhandled-rejection',
    'renderer-script-hidden',
  ])
})
