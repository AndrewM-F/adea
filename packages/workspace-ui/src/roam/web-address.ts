/** Only web addresses open, whatever a carrier says. */
export function webAddress(value: string | null | undefined): string | undefined {
  try {
    const url = new URL(value ?? '')
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}
