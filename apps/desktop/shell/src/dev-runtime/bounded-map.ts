// Maps the shell keeps for its whole life, bounded where they are written: a record nobody comes
// back for (a plan the person cancelled, a cached read of a closed pull request) is dropped by a
// later write instead of staying in memory until the app quits.

/** Records that carry an expiry. Adding one drops every record already past its own. */
export class ExpiringMap<V extends Readonly<{ expiresAt: number }>> extends Map<string, V> {
  constructor(private readonly now: () => number) {
    super()
  }

  override set(key: string, value: V): this {
    const at = this.now()
    for (const [id, record] of this) if (record.expiresAt <= at) this.delete(id)
    return super.set(key, value)
  }
}

/** At most `max` records. Adding one past that drops the one written longest ago. */
export class CappedMap<V> extends Map<string, V> {
  constructor(private readonly max: number) {
    super()
  }

  override set(key: string, value: V): this {
    this.delete(key)
    super.set(key, value)
    if (this.size > this.max) this.delete(this.keys().next().value!)
    return this
  }
}

/** Provider replies one runtime keeps for reuse and as the stale answer when the provider is down. */
export const PROVIDER_CACHE_MAX = 256
