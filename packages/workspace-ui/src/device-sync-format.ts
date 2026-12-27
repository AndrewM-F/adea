/** "2.4 GB": decimal units, as Finder counts them, with one decimal below ten. */
export function formatSyncBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let value = Math.max(0, bytes)
  let unit = 0
  // 999.6 KB would round to "1000 KB": from there it reads as the next unit.
  while (value >= (unit === 0 ? 1000 : 999.5) && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)} ${value === 1 ? 'byte' : 'bytes'}`
  const shown = value < 10 ? Math.round(value * 10) / 10 : Math.round(value)
  return `${shown} ${units[unit]}`
}

let relativeTime: Intl.RelativeTimeFormat | undefined

/** "Last synced 2 minutes ago." or nothing when this device has not finished a round yet. */
export function lastSyncedPhrase(iso: string | undefined, now = Date.now()): string {
  if (!iso) return ''
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'Last synced just now.'
  const format = (relativeTime ??= new Intl.RelativeTimeFormat('en', { numeric: 'auto' }))
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `Last synced ${format.format(-minutes, 'minute')}.`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `Last synced ${format.format(-hours, 'hour')}.`
  return `Last synced ${format.format(-Math.round(hours / 24), 'day')}.`
}
