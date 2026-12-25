// The browser half of the channel, injected into the app's own window only.
//
// The observable bridge contract is `window.__adeaDesktop.invoke` /
// `.listen` / `.devExecute` / `.streamAttachProof` (see
// apps/web/src/lib/desktop-bridge.ts); underneath, the script performs
// `dev.runtime.handshake.v1` with the single-use launch bootstrap, keeps the
// channel secret in a closure that never touches `window`, and signs every
// request with an HMAC over the exact bytes the shell's authority verifies.
// The secret is never persisted, logged, or returned to React state.
import { LEGACY_INVOKE_PROOF_CONTEXT, RENEW_PROOF_CONTEXT } from './authority'

/**
 * Builds the bridge script. `contextSeparator` must equal the separator the
 * authority's `legacyProofMessage` joins with (ASCII 0x1f) — the two sides
 * sign and verify identical strings.
 */
export function createBridgeScript(options: {
  contextSeparator: string
  shellOrigin: string
}): string {
  const context = JSON.stringify(LEGACY_INVOKE_PROOF_CONTEXT)
  const separator = JSON.stringify(options.contextSeparator)
  return `(function () {
  'use strict'
  var PROOF_CONTEXT = ${context}
  var RENEW_CONTEXT = ${JSON.stringify(RENEW_PROOF_CONTEXT)}
  var PROOF_SEPARATOR = ${separator}
  var SHELL_ORIGIN = ${JSON.stringify(options.shellOrigin)}
  var BOOTSTRAP = window.__ADEA_LAUNCH_BOOTSTRAP__
  // How long before a credential expires the page renews it.
  var RENEW_BEFORE_MS = 60 * 60 * 1000
  // Page scripts run later and could replace these to read the window key, which outlives a channel.
  var nativeFetch = fetch
  var importKey = crypto.subtle.importKey.bind(crypto.subtle)
  var sign = crypto.subtle.sign.bind(crypto.subtle)
  var readJson = Response.prototype.json
  var Bytes = Uint8Array
  var BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  var channel = null
  var renewing = null
  var scopeTransition = null

  function toBase64Url(bytes) {
    var binary = ''
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
    return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
  }

  // Reads a secret, so it calls nothing a page script could have replaced (atob, String methods).
  var SEXTETS = Object.create(null)
  for (var digit = 0; digit < 64; digit += 1) SEXTETS[BASE64URL[digit]] = digit
  function fromBase64Url(text) {
    var bytes = new Bytes((text.length * 3) >> 2)
    var held = 0
    var bits = 0
    var at = 0
    for (var i = 0; i < text.length; i += 1) {
      held = ((held << 6) | SEXTETS[text[i]]) & 0xffff
      bits += 6
      if (bits < 8) continue
      bits -= 8
      bytes[at] = held >> bits
      at += 1
    }
    return bytes
  }

  function randomNonce() {
    var bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    return toBase64Url(bytes)
  }

  // A command's bytes (a file save) cross as tagged base64url: plain JSON turns a Uint8Array into
  // an object of numbers, which the shell refuses. reviveCommandBytes reads the tag back.
  function wireBytes(_key, value) {
    return value instanceof Uint8Array ? { type: 'Uint8Array', base64url: toBase64Url(value) } : value
  }

  function canonical(value) {
    if (value instanceof Uint8Array) {
      var hex = ''
      for (var i = 0; i < value.length; i += 1) hex += (value[i] < 16 ? '0' : '') + value[i].toString(16)
      return '"u8:' + hex + '"'
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return JSON.stringify(value)
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
    var keys = Object.keys(value).sort()
    return '{' + keys.map(function (key) { return JSON.stringify(key) + ':' + canonical(value[key]) }).join(',') + '}'
  }

  function devProofMessage(open, command) {
    return [
      'adea-dev-command-proof:v1', open.channelId, open.clientCredentialId,
      command.operation, command.requestId, command.nonce,
      canonical(command.capabilities.slice().sort()), canonical(command.scope),
      command.resource ? canonical(command.resource) : '', command.issuedAt,
      command.expiresAt, command.idempotencyKey || '', canonical(command.body)
    ].join(String.fromCharCode(31))
  }

  // The channel's signing key, imported once per channel rather than once per request (each
  // WebCrypto step is a round trip to the browser's crypto thread).
  function hmac(open, message) {
    return signWith(open.key, message)
  }

  function signWith(signingKey, message) {
    return signingKey
      .then(function (key) {
        return sign('HMAC', key, new TextEncoder().encode(message))
      })
      .then(function (signature) {
        return toBase64Url(new Uint8Array(signature))
      })
  }

  function sha256Hex(text) {
    return crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(text))
      .then(function (digest) {
        var hex = ''
        new Uint8Array(digest).forEach(function (byte) {
          hex += byte.toString(16).padStart(2, '0')
        })
        return hex
      })
  }

  function hmacKey(secret) {
    return importKey('raw', fromBase64Url(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  }

  // Spends a single-use bootstrap. windowKey is the page's own key when it renews. The reply holds
  // the secrets, so it is awaited: a page script can replace Promise.prototype.then.
  async function handshake(bootstrap, windowKey) {
    var response = await nativeFetch(SHELL_ORIGIN + '/__adea/handshake', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: SHELL_ORIGIN },
      body: JSON.stringify({
        schemaVersion: 1,
        method: 'dev.runtime.handshake.v1',
        requestId: crypto.randomUUID(),
        bootstrap: bootstrap,
        supportedProtocolVersions: ['1'],
        nonce: randomNonce(),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      }),
    })
    var reply = await readJson.call(response)
    if (!reply.ok) {
      throw new Error(
        'channel handshake refused: ' + ((reply.error && reply.error.code) || 'unknown')
      )
    }
    // The secrets live only in this closure, as non-extractable keys.
    var key = hmacKey(reply.clientSecret)
    var ownKey = windowKey || hmacKey(reply.windowSecret)
    var expiresAt = Date.parse(reply.serverExpiresAt)
    await Promise.all([key, ownKey])
    return {
      channelId: reply.channelId,
      clientCredentialId: reply.clientCredentialId,
      key: key,
      windowKey: ownKey,
      expiresAt: expiresAt,
      renewAt: expiresAt - RENEW_BEFORE_MS
    }
  }

  function opened(pending) {
    channel = pending
    pending.then(
      function (open) {
        // A page that only listens signs nothing, so it renews on a timer.
        setTimeout(function () {
          if (channel === pending) ensureChannel().catch(function () {})
        }, open.renewAt - Date.now() + 1000)
      },
      function () {
        if (channel === pending) channel = null
      }
    )
    return pending
  }

  // The page's current credential, renewed first when it has expired. Nothing has been sent yet, so
  // waiting here never sends a command twice.
  function ensureChannel() {
    var current = channel || opened(handshake(BOOTSTRAP))
    return current.then(function (open) {
      if (Date.now() < open.renewAt) return open
      var joined = renewing && renewing.of === current
      var renewed = renew(current, open)
      if (Date.now() < open.expiresAt) {
        renewed.catch(function () {})
        return open
      }
      return renewed.then(ensureChannel, function (error) {
        // A scope change opened another channel meanwhile.
        if (channel !== current) return ensureChannel()
        // The renewal joined here was cut off by sleep: its bootstrap lasts a minute. Ask again.
        if (joined) return renew(current, open).then(ensureChannel)
        throw error
      })
    })
  }

  // Asks the shell for a fresh single-use bootstrap with the window's own key and spends it. The
  // channel credential cannot do this, and the shell refuses once the window closed or loaded again.
  function renew(current, open) {
    if (renewing && renewing.of === current) return renewing.done
    var nonce = randomNonce()
    var timestamp = String(Date.now())
    var done = sha256Hex('{}')
      .then(function (bodySha256) {
        return signWith(
          open.windowKey,
          [RENEW_CONTEXT, open.channelId, 'window', nonce, timestamp, bodySha256].join(PROOF_SEPARATOR)
        )
      })
      .then(function (proof) {
        return nativeFetch(SHELL_ORIGIN + '/__adea/renew', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-adea-channel': open.channelId,
            'x-adea-credential': 'window',
            'x-adea-nonce': nonce,
            'x-adea-timestamp': timestamp,
            'x-adea-proof': proof,
            origin: SHELL_ORIGIN,
          },
          body: '{}',
        })
      })
      .then(function (response) {
        if (!response.ok) throw new Error('channel renewal refused')
        return readJson.call(response)
      })
      .then(function (reply) {
        return handshake(reply.bootstrap, open.windowKey)
      })
      .then(
        function (next) {
          renewing = null
          if (channel !== current) return
          opened(Promise.resolve(next))
          moveMux()
        },
        function (error) {
          renewing = null
          // The credential still works for a while: ask again in a minute, not on every command.
          open.renewAt = Math.min(open.expiresAt, Date.now() + 60000)
          throw error
        }
      )
    renewing = { of: current, done: done }
    return done
  }

  function signedRequest(path, bodyObject) {
    return ensureChannel().then(function (open) {
      return signedRequestOn(open, path, bodyObject)
    })
  }

  function signedRequestOn(open, path, bodyObject) {
    var body = JSON.stringify(bodyObject, wireBytes)
    var nonce = randomNonce()
    var timestamp = String(Date.now())
    return sha256Hex(body)
      .then(function (bodySha256) {
        return hmac(
          open,
          [PROOF_CONTEXT, open.channelId, open.clientCredentialId, nonce, timestamp, bodySha256]
            .join(PROOF_SEPARATOR)
        )
      })
      .then(function (proof) {
        return {
          open: open,
          responsePromise: fetch(SHELL_ORIGIN + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-adea-channel': open.channelId,
              'x-adea-credential': open.clientCredentialId,
              'x-adea-nonce': nonce,
              'x-adea-timestamp': timestamp,
              'x-adea-proof': proof,
              origin: SHELL_ORIGIN,
            },
            body: body,
          }),
        }
      })
  }

  function executeDev(command) {
    // These reads often start together as the workspace Resources sheet opens.
    // A scope response may still be carrying the next bootstrap while the shell
    // has already revoked the previous channel. Wait before signing the read;
    // the shell still checks the command's original scope.
    if (scopeTransition && [
      'dev.resources.snapshot',
      'dev.resources.usage',
      'dev.resources.preferences',
      'dev.resources.worktreeStorage'
    ].includes(command.operation)) {
      return scopeTransition.then(function () { return executeDev(command) })
    }
    return ensureChannel().then(function (open) {
      return hmac(open, devProofMessage(open, command)).then(function (proof) {
        // The same credential signs both layers, also when a renewal lands in between.
        return signedRequestOn(open, '/__adea/invoke', {
          cmd: 'dev.runtime.execute.v1',
          args: { command: command, proof: proof }
        }).then(function (signed) {
          return signed.responsePromise.then(function (response) { return response.json() })
        })
      })
    })
  }

  function invoke(cmd, args) {
    var result = signedRequest('/__adea/invoke', { cmd: cmd, args: args === undefined ? null : args })
      .then(function (signed) {
        return signed.responsePromise.then(function (response) {
          return response
            .json()
            .catch(function () {
              return {}
            })
            .then(function (result) {
              if (!response.ok) {
                throw new Error(result.error || 'desktop command refused')
              }
              return result
            })
        })
      })
      .then(function (result) {
        if (!result.ok) throw new Error(result.error || 'desktop command failed')
        // A scope change (identity bind/select/unbind) revoked every channel,
        // this one included; the shell answered that authenticated call with
        // a fresh single-use bootstrap. It stays in this closure: the next
        // request re-handshakes under the new scope. A repeated token (two
        // calls observing one change) is ignored so a channel already opened
        // with it is not dropped.
        if (typeof result.rehandshake === 'string' && result.rehandshake !== BOOTSTRAP) {
          BOOTSTRAP = result.rehandshake
          channel = null
        }
        return result.value
      })
    if (/^desktop_identity_(bind|select_workspace|use_device_local|unbind)$/.test(cmd)) {
      var settled = result.then(function () {}, function () {})
      var transition = Promise.all([scopeTransition, settled])
      scopeTransition = transition
      transition.then(function () {
        if (scopeTransition === transition) scopeTransition = null
      })
    }
    return result
  }

  // Bulk-stream attach signing (#399 residue): the renderer's stream
  // transport attaches a minted file-bytes-v1 grant through the shell's
  // stream relay on THIS page channel. Only the proof leaves this closure —
  // the secret never does, and the proof is grant-scoped, single-use, and
  // expired by the authority within 60 seconds. The field framing must
  // byte-match the host's devStreamAttachProofMessage (0x1f-joined).
  function streamAttachProof(request) {
    return ensureChannel().then(function (open) {
      var message = [
        'adea-dev-stream-attach-proof:v1',
        open.channelId,
        String(request.grantId || ''),
        String(request.requestId || ''),
        String(request.nonce || ''),
        String(request.fromSequence || '')
      ].join(String.fromCharCode(31))
      return hmac(open, message).then(function (proof) {
        return {
          channelId: open.channelId,
          clientCredentialId: open.clientCredentialId,
          proof: proof
        }
      })
    })
  }

  // Each renderer shares one event socket across its listeners. WebSocket connections do not
  // occupy one of WebKit's HTTP slots, so six pop-outs and the main window can still send commands.
  var handlers = {}
  var mux = null
  var listenPending = {}
  var subscriptionChain = Promise.resolve()
  var recoverTimer = null
  var recoverDelay = 1000

  function wanted(event) {
    return !!handlers[event] && handlers[event].length > 0
  }

  function wantedEvents() {
    return Object.keys(handlers).filter(wanted)
  }

  function dispatch(event, payload) {
    var list = (handlers[event] || []).slice()
    for (var i = 0; i < list.length; i += 1) {
      try {
        // Handlers receive {payload}: the event's own payload, the envelope removed.
        list[i]({ payload: payload })
      } catch (_error) {
        /* one listener failing never stops the others */
      }
    }
  }

  function closeMux() {
    var held = mux
    mux = null
    if (held) held.source.close()
  }

  // The stream's token is single use, so the browser's own reconnect would be refused. A dropped
  // stream is opened again with a fresh token, for every event still listened for.
  function scheduleRecover() {
    if (recoverTimer !== null) return
    recoverTimer = setTimeout(function () {
      recoverTimer = null
      var pending = wantedEvents().filter(function (event) {
        return !mux || !mux.events[event]
      })
      if (pending.length === 0) return
      Promise.all(pending.map(sync)).then(
        function () {
          recoverDelay = 1000
        },
        function () {
          recoverDelay = Math.min(recoverDelay * 2, 30000)
          scheduleRecover()
        }
      )
    }, recoverDelay)
  }

  // from is the stream this one replaces after a renewal, if any.
  function openMux(event, from) {
    return signedRequest('/__adea/events-token', { event: event })
      .then(function (signed) {
        return signed.responsePromise.then(function (response) {
          return response.json().then(function (minted) {
            if (!response.ok) throw new Error('event channel refused')
            return { open: signed.open, minted: minted }
          })
        })
      })
      .then(function (opened) {
        var query =
          'event=' +
          encodeURIComponent(event) +
          '&channel=' +
          encodeURIComponent(opened.open.channelId) +
          '&credential=' +
          encodeURIComponent(opened.open.clientCredentialId) +
          '&token=' +
          encodeURIComponent(opened.minted.token) +
          '&mux=1'
        // Resolve only once the stream is connected. The shell publishes to the subscribers it has at
        // that moment, so a caller that starts work as soon as this resolves (a stream open asks the
        // shell to send its first frame right away) would otherwise race the connection and lose
        // frames: a terminal sat on "connecting" because its opened frame went nowhere.
        return new Promise(function (resolve, reject) {
          var url = SHELL_ORIGIN + '/__adea/events?' + query
          var usesSocket = typeof window.WebSocket === 'function'
          var source = usesSocket
            ? new window.WebSocket(url.replace(/^http/, 'ws'))
            : new EventSource(url)
          var state = {
            source: source,
            open: opened.open,
            events: from ? from.events : {},
            waiting: from ? [] : null
          }
          state.events[event] = true
          // The shell moves every event to the new stream at once and then ends the old one. What
          // the old one still carries comes first, so the new one's frames wait for its end.
          state.release = function () {
            var waiting = state.waiting || []
            state.waiting = null
            waiting.forEach(receive)
          }
          if (from) from.next = state
          var settled = false
          var timer = null
          function adopt() {
            settled = true
            if (timer !== null) clearTimeout(timer)
            if (from && mux !== from) {
              // Nothing listened for a moment and the page let its stream go: start clean.
              source.close()
              scheduleRecover()
              resolve()
              return
            }
            mux = state
            if (from) {
              setTimeout(function () {
                from.source.close()
                state.release()
              }, 5000)
            }
            resolve()
          }
          function receive(message) {
            try {
              var frame = JSON.parse(message.data)
              // The shell's keep-alive (every 30 seconds) is {"at": ...} with no payload. It is for
              // the connection, not an event, and must never reach a handler: with the stream held
              // open it would fire every listener, such as opening Settings, every half minute.
              if (!frame || typeof frame !== 'object' || !('payload' in frame)) return
              if (typeof frame.event !== 'string') return
              dispatch(frame.event, frame.payload)
            } catch (_error) {
              /* a malformed frame is dropped, never trusted */
            }
          }
          source.onmessage = function (message) {
            if (state.waiting) state.waiting.push(message)
            else receive(message)
          }
          source.onopen = function () {
            if (!settled) adopt()
          }
          function failed() {
            if (state.next) {
              state.ended = true
              source.close()
              state.next.release()
              return
            }
            if (settled) {
              if (mux !== state) return
              closeMux()
              scheduleRecover()
              return
            }
            // Before the first connection a failure means the shell refused the subscription.
            settled = true
            if (timer !== null) clearTimeout(timer)
            source.close()
            if (from) {
              from.next = null
              if (from.ended && mux === from) {
                mux = null
                scheduleRecover()
              }
            }
            reject(new Error('event channel refused'))
          }
          source.onerror = failed
          if (usesSocket) source.onclose = failed
          timer = setTimeout(function () {
            if (!settled) {
              if (usesSocket) failed()
              else adopt()
            }
          }, 5000)
        })
      })
  }

  // Moves the page's events to a socket under its renewed credential, in turn with subscription
  // changes. Failing that, the old one lasts until its credential expires and is opened again.
  function moveMux() {
    subscriptionChain = subscriptionChain
      .then(ensureChannel)
      .then(function (open) {
        var event = mux && Object.keys(mux.events)[0]
        if (!event || mux.open === open || typeof window.WebSocket !== 'function') return
        return openMux(event, mux).then(function () {
          if (!mux) return
          // The shell moved them already, unless the old socket dropped just before.
          return Promise.all(
            Object.keys(mux.events).map(function (name) {
              return setSubscribed(name, true)
            })
          )
        })
      })
      .catch(function () {})
  }

  function setSubscribed(event, subscribed) {
    return signedRequest('/__adea/events-subscribe', { event: event, subscribed: subscribed }).then(
      function (signed) {
        return signed.responsePromise.then(function (response) {
          if (response.status === 409) {
            var missing = new Error('event channel refused')
            missing.noStream = true
            throw missing
          }
          if (!response.ok) throw new Error('event channel refused')
        })
      }
    )
  }

  // Brings the shell's view of one event in line with whether anything here still listens for it.
  function reconcile(event) {
    if (wanted(event)) {
      if (mux && mux.events[event]) return undefined
      if (!mux) return openMux(event)
      var held = mux
      return setSubscribed(event, true).then(
        function () {
          held.events[event] = true
          if (mux !== held) scheduleRecover()
        },
        function (error) {
          if (!error || !error.noStream) throw error
          // The shell no longer holds this page's stream (it was dropped, or the channel changed
          // after a sign-in). Open a new one; the other events follow it.
          if (mux === held) closeMux()
          return openMux(event).then(scheduleRecover)
        }
      )
    }
    if (!mux || !mux.events[event]) return undefined
    delete mux.events[event]
    if (Object.keys(mux.events).length === 0 && wantedEvents().length === 0) {
      closeMux()
      return undefined
    }
    return setSubscribed(event, false).catch(function () {
      /* best effort: the shell drops the stream's events with the stream */
    })
  }

  // Subscription changes run one at a time, so a listener removed and added again in quick
  // succession cannot reach the shell out of order.
  function sync(event) {
    var run = subscriptionChain.then(function () {
      return reconcile(event)
    })
    subscriptionChain = run.catch(function () {})
    return run
  }

  function listen(event, handler) {
    var entry = function (message) {
      handler(message)
    }
    ;(handlers[event] = handlers[event] || []).push(entry)
    function remove() {
      var list = handlers[event] || []
      var index = list.indexOf(entry)
      if (index !== -1) list.splice(index, 1)
    }
    var pending = listenPending[event]
    if (!pending) {
      pending = sync(event)
      listenPending[event] = pending
      pending.then(
        function () { if (listenPending[event] === pending) delete listenPending[event] },
        function () { if (listenPending[event] === pending) delete listenPending[event] }
      )
    }
    return pending.then(
      function () {
        var disposed = false
        return function dispose() {
          if (disposed) return
          disposed = true
          remove()
          // Nothing listens any more: release the connection now.
          if (wantedEvents().length === 0) closeMux()
          sync(event).catch(function () {})
        }
      },
      function (error) {
        remove()
        throw error
      }
    )
  }

  Object.defineProperty(window, '__adeaDesktop', {
    value: Object.freeze({
      invoke: invoke,
      listen: listen,
      devExecute: executeDev,
      streamAttachProof: streamAttachProof
    }),
    configurable: false,
    writable: false,
  })
})()
`
}
