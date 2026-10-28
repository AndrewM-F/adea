export const DIAGNOSTIC_ENTRY_LIMIT = 30

export function scrubDiagnostic(message: string) {
  return message
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]')
    .slice(0, 300)
}

export function diagnosticEntries<T>(entries: T[]): T[] {
  return entries.slice(0, DIAGNOSTIC_ENTRY_LIMIT)
}
