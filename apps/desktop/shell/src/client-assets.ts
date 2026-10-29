import { serveClient } from '@adea-ai/app-framework/client-assets'

/**
 * The private Agent Sim pack is never part of the public client, but a stale
 * pack may linger in a developer's client tree. The shared server refuses these
 * paths, in every encoding and case, before it touches the disk.
 */
export const deniedClientPaths = ['/assets/agent-sim'] as const

/** Serve the bundled single UI with Adea's private-asset policy. */
export function serveDesktopClient(
  request: Request,
  clientRoot: string,
  transformHtml?: (html: string, request: Request) => string
): Promise<Response> {
  return serveClient(request, { root: clientRoot, deniedPaths: deniedClientPaths, transformHtml })
}
