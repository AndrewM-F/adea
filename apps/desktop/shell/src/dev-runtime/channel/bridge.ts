// The browser half of the channel, injected into the app's own window only.
//
// The observable bridge contract is `window.__adeaDesktop.invoke` /
// `.listen` / `.devExecute` / `.streamAttachProof` (see
// apps/web/src/lib/desktop-bridge.ts); underneath, the script performs
// `dev.runtime.handshake.v1` with the single-use launch bootstrap, keeps the
// channel secret in a closure that never touches `window`, and signs every
// request with an HMAC over the exact bytes the shell's authority verifies.
// The secret is never persisted, logged, or returned to React state.
import { LEGACY_INVOKE_PROOF_CONTEXT } from './authority'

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
  var PROOF_SEPARATOR = ${separator}
  var SHELL_ORIGIN = ${JSON.stringify(options.shellOrigin)}
  var BOOTSTRAP = window.__ADEA_LAUNCH_BOOTSTRAP__
  var channel = null
  var scopeTransition = null

  function toBase64Url(bytes) {
    var binary = ''
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
    return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
  }

  function fromBase64Url(text) {
    var padded = text.replace(/-/g, '+').replace(/_/g, '/')
    while (padded.length % 4 !== 0) padded += '='
    var binary = atob(padded)
    var bytes = new Uint8Array(binary.length)
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  }

  function randomNonce() {
    var bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    return toBase64Url(bytes)
  }

  function canonical(value) {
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
    return open.key
      .then(function (key) {
        return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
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

  function ensureChannel() {
    if (!channel) {
      channel = fetch(SHELL_ORIGIN + '/__adea/handshake', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SHELL_ORIGIN },
        body: JSON.stringify({
          schemaVersion: 1,
          method: 'dev.runtime.handshake.v1',
          requestId: crypto.randomUUID(),
          bootstrap: BOOTSTRAP,
          supportedProtocolVersions: ['1'],
          nonce: randomNonce(),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30000).toISOString(),
        }),
      })
        .then(function (response) {
          return response.json()
        })
        .then(function (reply) {
          if (!reply.ok) {
            channel = null
            throw new Error(
              'channel handshake refused: ' + ((reply.error && reply.error.code) || 'unknown')
            )
          }
          // The secret lives only in this closure, as a non-extractable key.
          var key = crypto.subtle.importKey(
            'raw',
            fromBase64Url(reply.clientSecret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign']
          )
          return key.then(function () {
            return {
              channelId: reply.channelId,
              clientCredentialId: reply.clientCredentialId,
              key: key,
            }
          })
        })
    }
    return channel
  }

  function signedRequest(path, bodyObject) {
    return ensureChannel().then(function (open) {
      var body = JSON.stringify(bodyObject)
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
        return signedRequest('/__adea/invoke', {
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

  // Every listener shares ONE event stream. A browser allows about six connections to an origin and
  // each EventSource holds one for good, so a stream per listener (menu, sign-in, git status, plus
  // one for every terminal) used them all with two terminals open, and every later invoke waited for
  // a free connection for good. The stream names the event on each frame; listeners after the first
  // are added to it with a signed request.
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

  function openMux(event) {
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
          var source = new EventSource(SHELL_ORIGIN + '/__adea/events?' + query)
          var state = { source: source, events: {} }
          state.events[event] = true
          var settled = false
          var timer = null
          function adopt() {
            settled = true
            if (timer !== null) clearTimeout(timer)
            mux = state
            resolve()
          }
          source.onmessage = function (message) {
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
          source.onopen = function () {
            if (!settled) adopt()
          }
          source.onerror = function () {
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
            reject(new Error('event channel refused'))
          }
          // A slow connection must not stall the caller for good; it proceeds as before.
          timer = setTimeout(function () {
            if (!settled) adopt()
          }, 5000)
        })
      })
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
