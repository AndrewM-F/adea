import { DurableObject } from 'cloudflare:workers'
import { hashPassword, verifyPassword } from '@adea-ai/auth/server'

/**
 * Runs Better Auth's own scrypt (`salt:key`, N=16384, r=16) for the auth routes. A password hash
 * costs about 65 ms of CPU, and Workers Free allows a Worker 10 ms per request, so sign-in, sign-up
 * and password changes failed with 1102 (adea#292). A Durable Object invocation has its own CPU
 * budget (30 s by default), so the request only waits on this call. It stores nothing: no password,
 * hash or log line outlives the call.
 */
export class PasswordHasher extends DurableObject {
  hash(password: string): Promise<string> {
    return hashPassword(password)
  }

  verify(hash: string, password: string): Promise<boolean> {
    return verifyPassword({ hash, password })
  }
}
