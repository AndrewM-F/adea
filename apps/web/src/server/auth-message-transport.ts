import 'server-only'

import type { AuthMessageTransport } from '@adea-ai/auth/server'
import { reportAuthEmailDiagnostic, selectAuthEmailTransport } from './auth-email'
import { workerBindings } from './worker-bindings'
import { runtimeEnvironment } from './effect/runtime-config'

/** Production sends through its Worker binding; unavailable sending fails closed. */
export const authMessageTransport: AuthMessageTransport = {
  async send(kind, message) {
    const transport = selectAuthEmailTransport({
      provider: runtimeEnvironment().AUTH_EMAIL_PROVIDER,
      resendKey: runtimeEnvironment().AUTH_RESEND_API_KEY,
      cloudflare: workerBindings()?.AUTH_EMAIL,
    })
    if (!transport) {
      reportAuthEmailDiagnostic({ kind, category: 'binding_unavailable' })
      throw new Error('Authentication email binding is unavailable')
    }
    await transport.send(kind, message)
  },
}
