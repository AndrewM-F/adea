export const ENTRY_ACCESS_HEADER: string
export function failure(status: number, message: string, allow?: string): Response
export function rootDocumentPolicy(request: Request): Response | null
export const REMOTE_DOCUMENT_PATHS: readonly string[]
export function isRemoteDocumentPath(pathname: string): boolean
export const OCTY_HOME: string
export function documentGate(pathname: string, workspaceLane: boolean): 'octy' | 'workspace' | null
export function remoteDocumentPolicy(request: Request): Response | null
export function stripEntryAccessHeader(request: Request): Request
export function withEntryAccess(request: Request, access: 'allowed' | 'denied'): Request
export function finalizeDynamicResponse(response: Response, request: Request): Promise<Response>
