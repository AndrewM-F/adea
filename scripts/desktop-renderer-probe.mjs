import { writeFileSync, readdirSync } from 'node:fs'
export function validateRendererEvidence(value, origin) {
  if (
    !value ||
    value.method !== 'native-dom-raf-v1' ||
    value.origin !== origin ||
    value.samples !== 2 ||
    value.guardInstalled !== true ||
    value.bootstrapDenied !== true ||
    value.offlineObserved !== true ||
    value.unexpectedActivity !== false ||
    !Number.isFinite(value.elapsedMs) ||
    value.elapsedMs < 3000 ||
    value.visible !== true ||
    !['interactive', 'complete'].includes(value.readyState) ||
    !Number.isFinite(value.width) ||
    value.width < 100 ||
    !Number.isFinite(value.height) ||
    value.height < 100 ||
    !Number.isSafeInteger(value.interactiveElements) ||
    value.interactiveElements < 1 ||
    !Number.isSafeInteger(value.textLength) ||
    value.textLength < 1
  )
    throw new Error('Native renderer evidence is incomplete')
  return true
}

// The desktop shell's trusted loopback gate requires the exact bound Host and
// accepts a missing Origin only for a browser-marked same-origin request. The
// CI renderer probe uses the same rule, with an exact root Referer as an extra
// constraint because it only accepts evidence from the injected page at '/'.
export function hasTrustedRendererOrigin(request, origin) {
  const expectedHost = new URL(origin).host
  if (request.headers.get('host') !== expectedHost) return false
  const requestOrigin = request.headers.get('origin')
  if (requestOrigin === origin) return true
  if (requestOrigin !== null) return false
  return (
    request.headers.get('sec-fetch-site') === 'same-origin' &&
    request.headers.get('referer') === `${origin}/`
  )
}
// Only generated, relative module-preload paths are eligible for diagnostic output.
const packagedAssetPath = /^\/start-assets\/[A-Za-z0-9_-]{1,80}-[A-Za-z0-9_-]{8}\.js$/
export async function packagedPreloads(html) {
  const assets = []
  const rewriter = new HTMLRewriter().on('link[rel="modulepreload"]', {
    element(element) {
      const path = element.getAttribute('href')
      if (path && packagedAssetPath.test(path) && !assets.includes(path) && assets.length < 64)
        assets.push(path)
    },
  })
  await rewriter.transform(new Response(html)).text()
  return assets
}
export function earlyModuleProbe(nonce, assets) {
  if (
    !/^[a-f0-9]{48}$/.test(nonce) ||
    !Array.isArray(assets) ||
    assets.length > 1024 ||
    assets.some((path) => typeof path !== 'string' || !packagedAssetPath.test(path))
  )
    throw new Error('Invalid packaged preload context')
  const paths = JSON.stringify(assets)
  return `<script>(()=>{const paths=${paths};const stage=(event)=>{try{fetch('/__adea_release_stage/${nonce}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({event})}).catch(()=>{})}catch{}};const index=(raw)=>{try{const u=new URL(raw,location.href);if(u.origin!==location.origin||u.search||u.hash)return -1;return paths.indexOf(u.pathname)}catch{return -1}};for(const type of ['load','error'])window.addEventListener(type,e=>{const t=e.target;if(t?.tagName==='LINK'&&t.rel==='modulepreload'&&type==='error'){const i=index(t.getAttribute('href'));stage(i>=0?'preload-failed-'+i:'preload-unlisted')}if(t?.tagName==='SCRIPT'&&t.type==='module'){const i=index(t.getAttribute('src'));stage(i>=0?(type==='load'?'module-script-loaded':'module-script-failed'):'module-script-unlisted')}},true);stage('early-observer-installed')})()</script>`
}
export function rendererProbeScript(nonce) {
  return `<script>(()=>{const sent=new Set();const stage=(event)=>{if(sent.has(event))return;sent.add(event);try{fetch('/__adea_release_stage/${nonce}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({event})}).catch(()=>{})}catch{}};const visibility=()=>{if(document.visibilityState==='visible')stage('renderer-script-visible');else if(document.visibilityState==='hidden')stage('renderer-script-hidden')};visibility();document.addEventListener('visibilitychange',visibility);document.addEventListener('DOMContentLoaded',()=>stage('dom-content-loaded'),{once:true});document.addEventListener('securitypolicyviolation',()=>stage('security-policy-violation'));window.addEventListener('error',e=>{stage('script-error');if(e instanceof ErrorEvent){const n=e.error?.name;stage(['TypeError','ReferenceError','SyntaxError','RangeError'].includes(n)?'runtime-'+n:'runtime-other')}else{const t=e.target?.tagName;stage(t==='SCRIPT'?'resource-script':t==='LINK'?'resource-link':'resource-other');if(t==='LINK'){const r=e.target.rel;stage(r==='modulepreload'?'link-modulepreload':r==='stylesheet'?'link-stylesheet':r==='icon'?'link-icon':'link-other')}}},true);window.addEventListener('unhandledrejection',()=>stage('unhandled-rejection'));const start=performance.now();const raf=()=>new Promise(r=>requestAnimationFrame(r));const snapshot=()=>({method:'native-dom-raf-v1',origin:location.origin,readyState:document.readyState,visible:document.visibilityState==='visible',width:innerWidth,height:innerHeight,interactiveElements:document.querySelectorAll('button,a[href],input').length,textLength:(document.body?.innerText||'').trim().length,offlineObserved:(document.body?.innerText||'').includes('Adea could not reach the workspace service.')});const ready=s=>s.visible&&s.width>=100&&s.height>=100&&s.interactiveElements>0&&s.textLength>0&&s.offlineObserved&&['interactive','complete'].includes(s.readyState);(async()=>{while(performance.now()-start<120000){await raf();await raf();if(!ready(snapshot()))continue;const first=performance.now();await new Promise(r=>setTimeout(r,3100));await raf();await raf();const s=snapshot();if(!ready(s))continue;await fetch('/__adea_release_probe/${nonce}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...s,samples:2,elapsedMs:performance.now()-first})});return}})().catch(()=>{})})()</script>`
}
export async function readStageBody(request) {
  const limit = 256
  const length = request.headers.get('content-length')
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
    throw new Error('Stage too large')
  if (!request.body) return ''
  const reader = request.body.getReader()
  const buffer = new Uint8Array(limit)
  let used = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (used + value.byteLength > limit) {
        void reader.cancel().catch(() => {})
        throw new Error('Stage too large')
      }
      buffer.set(value, used)
      used += value.byteLength
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used))
  } finally {
    reader.releaseLock()
  }
}
export function installRendererProbe(
  runtime,
  { nonce, port, output, assetRoot },
  write = (value) => writeFileSync(output, JSON.stringify(value) + '\n'),
  globals = globalThis,
  trace = () => {}
) {
  if (!/^[a-f0-9]{48}$/.test(nonce) || !Number.isInteger(port) || port < 1024 || !output)
    throw new Error('Invalid renderer probe context')
  const origin = `http://127.0.0.1:${port}`
  const state = { bootstrapDenied: false, unexpectedActivity: false, evidence: null }
  function denyUnexpected() {
    state.unexpectedActivity = true
    if (state.evidence) write({ ...state.evidence, unexpectedActivity: true })
    return new Response(null, { status: 403 })
  }
  const originalFetch = globals.fetch
  if (typeof originalFetch !== 'function') throw new Error('Cannot guard shell fetch')
  const guardedFetch = function (input, init = {}) {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !['http:', 'https:'].includes(url.protocol)
    ) {
      const requestMethod = input instanceof Request ? input.method.toUpperCase() : 'GET'
      const initMethod = String(init.method ?? 'GET').toUpperCase()
      const requestHeaders = new Headers(input instanceof Request ? input.headers : undefined)
      const initHeaders = new Headers(init.headers)
      const expectedReads = new Set([
        'https://github.com/adea-ai/adea/releases/latest/download/latest.json',
        'https://api.github.com/repos/adea-ai/adea/releases/latest',
        'https://releases.adea.ai/managed-pi/0.1.42/managed-pi-0.1.42.archive',
      ])
      if (
        requestMethod !== 'GET' ||
        initMethod !== 'GET' ||
        requestHeaders.has('authorization') ||
        requestHeaders.has('cookie') ||
        initHeaders.has('authorization') ||
        initHeaders.has('cookie') ||
        !expectedReads.has(url.href)
      )
        denyUnexpected()
      return Promise.reject(new Error('CI startup blocks non-loopback fetch'))
    }
    return originalFetch.call(this, input, { ...init, redirect: 'error' })
  }
  if (!Reflect.set(globals, 'fetch', guardedFetch)) throw new Error('Cannot guard shell fetch')
  const original = runtime.serve
  const replacement = function (options) {
    if (options.hostname !== '127.0.0.1' || Number(options.port) !== port) {
      trace('serve-other')
      return original.call(this, options)
    }
    trace('serve-enter')
    let received = false
    const stages = new Set()
    let preloads = []
    let assets = []
    const assetResponses = new Map()
    let preloadsReady = false
    const observe = (stage) => {
      if (!stages.has(stage)) {
        stages.add(stage)
        trace(stage)
      }
    }
    const fetch = options.fetch
    const listeningServer = original.call(this, {
      ...options,
      async fetch(request, server) {
        if (!received) {
          received = true
          trace('first-request')
        }
        const url = new URL(request.url)
        if (url.pathname === '/adea-desktop-target.json') observe('target-request')
        if (url.pathname === '/') observe('document-request')
        if (url.pathname.endsWith('.js')) observe('script-request')
        if (url.pathname === '/__adea/bridge.js') observe('bridge-request')
        if (url.pathname === '/__adea/handshake') observe('handshake-request')
        if (url.pathname === '/api/workspaces/bootstrap') observe('bootstrap-request')
        if (url.pathname.startsWith('/__adea_release_probe/')) observe('probe-request')
        // The shell routes validated /start-assets files only to its static client.
        // A module name such as theme-provider must not be mistaken for provider execution.
        const installedScript =
          request.method === 'GET' && !url.search && !url.hash && assets.includes(url.pathname)
        if (
          (/terminal[./]create|provider/i.test(url.pathname) && !installedScript) ||
          url.pathname === '/__adea/channel'
        )
          return denyUnexpected()
        if (url.pathname === '/__adea/invoke' && request.method === 'POST') {
          let payload
          try {
            payload = await request.clone().json()
          } catch {
            return denyUnexpected()
          }
          if (payload?.cmd === 'dev.runtime.execute.v1' || payload?.cmd === 'desktop_auth_start')
            return denyUnexpected()
        }
        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
          if (url.pathname === '/api/workspaces/bootstrap' && request.method === 'POST')
            state.bootstrapDenied = true
          else return denyUnexpected()
          return Response.json(
            { code: 'cloud_unreachable', message: 'CI offline startup' },
            { status: 502 }
          )
        }
        if (url.pathname.startsWith('/__adea_release_stage/')) {
          if (
            url.pathname !== `/__adea_release_stage/${nonce}` ||
            request.method !== 'POST' ||
            !hasTrustedRendererOrigin(request, origin)
          )
            return new Response(null, { status: 403 })
          try {
            const event = JSON.parse(await readStageBody(request))?.event
            const match = /^preload-failed-(0|[1-9][0-9]{0,3})$/.exec(event)
            if (match && Number(match[1]) < assets.length) {
              const path = assets[Number(match[1])]
              observe('preload-failed ' + path)
              observe(
                'preload-failure-response ' +
                  path +
                  ' ' +
                  (assetResponses.get(path) ?? 'unobserved')
              )
              return new Response(null, { status: 204 })
            }
            if (
              ![
                'renderer-script-visible',
                'renderer-script-hidden',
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
                'module-script-loaded',
                'module-script-failed',
                'module-script-unlisted',
                'preload-unlisted',
                'early-observer-installed',
              ].includes(event)
            )
              throw new Error('Invalid stage')
            observe(event)
            return new Response(null, { status: 204 })
          } catch {
            return new Response(null, { status: 400 })
          }
        }
        if (url.pathname.startsWith('/__adea_release_probe/')) {
          const trustedOrigin = hasTrustedRendererOrigin(request, origin)
          if (trustedOrigin && request.headers.get('origin') === null) {
            observe('probe-origin-absent-same-origin')
            observe('probe-referrer-root')
            observe('probe-fetch-site-same-origin')
          }
          if (
            url.pathname !== `/__adea_release_probe/${nonce}` ||
            request.method !== 'POST' ||
            !trustedOrigin
          ) {
            observe('probe-request-rejected')
            if (url.pathname !== `/__adea_release_probe/${nonce}`) observe('probe-path-mismatch')
            if (request.method !== 'POST') observe('probe-method-mismatch')
            const requestOrigin = request.headers.get('origin')
            if (requestOrigin !== origin) {
              observe('probe-origin-mismatch')
              observe(
                requestOrigin === null
                  ? 'probe-origin-absent'
                  : requestOrigin === 'null'
                    ? 'probe-origin-null'
                    : 'probe-origin-other'
              )
              if (requestOrigin === null) {
                const referrer = request.headers.get('referer')
                const site = request.headers.get('sec-fetch-site')
                observe(
                  referrer === null
                    ? 'probe-referrer-absent'
                    : referrer === `${origin}/`
                      ? 'probe-referrer-root'
                      : 'probe-referrer-other'
                )
                observe(
                  site === null
                    ? 'probe-fetch-site-absent'
                    : site === 'same-origin'
                      ? 'probe-fetch-site-same-origin'
                      : 'probe-fetch-site-other'
                )
              }
            }
            if (request.headers.get('host') !== new URL(origin).host) observe('probe-host-mismatch')
            return new Response(null, { status: 403 })
          }
          try {
            const text = await request.text()
            if (text.length > 4096) throw new Error('Probe too large')
            const value = JSON.parse(text)
            const evidence = {
              ...value,
              guardInstalled: globals.fetch === guardedFetch,
              bootstrapDenied: state.bootstrapDenied,
              unexpectedActivity: state.unexpectedActivity,
            }
            if (!evidence.guardInstalled) observe('probe-guard-missing')
            if (!evidence.bootstrapDenied) observe('probe-bootstrap-missing')
            if (evidence.unexpectedActivity) observe('probe-unexpected-activity')
            try {
              validateRendererEvidence(evidence, origin)
            } catch {
              observe('probe-evidence-invalid')
              return new Response(null, { status: 400 })
            }
            state.evidence = evidence
            try {
              write(evidence)
            } catch {
              observe('probe-write-failed')
              return new Response(null, { status: 400 })
            }
            observe('probe-accepted')
            return new Response(null, { status: 204 })
          } catch {
            observe('probe-body-invalid')
            return new Response(null, { status: 400 })
          }
        }
        const response = await fetch.call(this, request, server)
        if (!url.search && !url.hash && assets.includes(url.pathname)) {
          const status = response?.status ?? 0
          const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0
          const contentType = response?.headers.get('content-type')?.toLowerCase() ?? ''
          const mime = contentType.includes('javascript')
            ? 'javascript'
            : contentType.includes('text/html')
              ? 'html'
              : contentType
                ? 'other'
                : 'missing'
          assetResponses.set(url.pathname, safeStatus + ' ' + mime)
          if (preloads.includes(url.pathname))
            observe('preload-response ' + url.pathname + ' ' + safeStatus + ' ' + mime)
        }
        if (url.pathname === '/__adea/bridge.js') {
          if (!response?.ok) observe('bridge-response-failed')
          else if (!response.headers.get('content-type')?.includes('javascript'))
            observe('bridge-response-wrong-type')
          else observe('bridge-response-ok')
        }
        if (url.pathname.endsWith('.js') && !response?.ok) observe('javascript-response-failed')
        else if (
          url.pathname.endsWith('.js') &&
          !response.headers.get('content-type')?.includes('javascript')
        )
          observe('javascript-response-wrong-type')
        if (url.pathname.endsWith('.css') && !response?.ok) observe('stylesheet-response-failed')
        else if (
          url.pathname.endsWith('.css') &&
          !response.headers.get('content-type')?.includes('text/css')
        )
          observe('stylesheet-response-wrong-type')
        if (
          url.pathname.endsWith('.js') &&
          response?.ok &&
          response.headers.get('content-type')?.includes('javascript')
        )
          observe('script-response')
        if (!response?.ok || !response.headers.get('content-type')?.includes('text/html'))
          return response
        if (url.pathname === '/') observe('document-html')
        const headers = new Headers(response.headers)
        headers.delete('content-length')
        headers.set(
          'content-security-policy',
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; form-action 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'"
        )
        let html = await response.text()
        if (url.pathname === '/' && !preloadsReady) {
          preloads = await packagedPreloads(html)
          try {
            const names = readdirSync(assetRoot, { withFileTypes: true })
              .filter(
                (entry) => entry.isFile() && packagedAssetPath.test('/start-assets/' + entry.name)
              )
              .map((entry) => entry.name)
              .toSorted()
            if (names.length > 1024) throw new Error('Asset inventory too large')
            assets = names.map((name) => '/start-assets/' + name)
          } catch {
            assets = preloads
            observe('asset-inventory-unavailable')
          }
          preloadsReady = true
        }
        if (url.pathname === '/')
          html = html.replace('<head>', '<head>' + earlyModuleProbe(nonce, assets))
        return new Response(html.replace('</body>', rendererProbeScript(nonce) + '</body>'), {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      },
    })
    trace('serve-return')
    return listeningServer
  }
  if (!Reflect.set(runtime, 'serve', replacement))
    throw new Error('Cannot attach native renderer probe')
}
