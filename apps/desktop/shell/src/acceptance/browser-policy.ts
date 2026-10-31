/** Restrict document resources for the acceptance-only guest canary.
 * This complements the native navigation policy; it is not an OS network sandbox.
 */
export function acceptanceShellPort(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]{0,4}$/.test(value)) throw new Error('acceptance shell port required')
  const port = Number(value)
  if (port > 65535) throw new Error('invalid acceptance shell port')
  return port
}

export function restrictAcceptanceClientResponse(response: Response, port: number): Response {
  acceptanceShellPort(String(port))
  const headers = new Headers(response.headers)
  headers.set(
    'content-security-policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "media-src 'self' blob:",
      `connect-src 'self' ws://127.0.0.1:${port}`,
      "object-src 'none'",
      "frame-src 'none'",
      "worker-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ')
  )
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
