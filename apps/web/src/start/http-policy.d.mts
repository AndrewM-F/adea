export const ENTRY_ACCESS_HEADER: string
export function failure(status: number, message: string, allow?: string): Response
export function rootDocumentPolicy(request: Request, webUiEnabled?: string): Response | null
export function stripEntryAccessHeader(request: Request): Request
export function withEntryAccess(request: Request, access: 'allowed' | 'denied'): Request
export function finalizeDynamicResponse(response: Response, request: Request): Promise<Response>
