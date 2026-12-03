import type { PasswordHasher } from '@adea-ai/auth/server'

/** The RPC surface of `PasswordHasher` (`src/start/password-hasher-object.ts`). */
type PasswordHasherStub = Readonly<{
  hash(password: string): Promise<string>
  verify(hash: string, password: string): Promise<boolean>
}>

export type PasswordHasherNamespace = Readonly<{
  idFromName(name: string): unknown
  get(id: never): PasswordHasherStub
}>

/**
 * A Durable Object serves one call at a time, so concurrent sign-ins spread over a few named
 * objects instead of queueing on one. They hold no state, so any of them can answer any call.
 */
export const PASSWORD_HASHER_SHARDS = 8

/**
 * Better Auth's password pair backed by the `PASSWORD_HASHER` Durable Object, or undefined where
 * the binding is absent (local dev, tests), which keeps Better Auth's in-process default.
 */
export function durablePasswordHasher(
  namespace: PasswordHasherNamespace | undefined,
  pick: () => number = Math.random
): PasswordHasher | undefined {
  if (!namespace) return undefined
  const stub = () => {
    const shard = Math.min(PASSWORD_HASHER_SHARDS - 1, Math.floor(pick() * PASSWORD_HASHER_SHARDS))
    return namespace.get(namespace.idFromName(`password-hasher-${shard}`) as never)
  }
  return {
    hash: (password) => stub().hash(password),
    verify: ({ hash, password }) => stub().verify(hash, password),
  }
}
