import 'server-only'
import { readCurrentExecutionScopeGrant, readRuntimeNodeServiceTrust } from '@adea-ai/db'
import { applicationDatabase } from './database'
import { createExecutionScopeReaderHandler } from './execution-scope-reader'
import {
  createLeadProductServiceVerifier,
  runtimeNodeServiceTrust,
} from './lead-product-service-auth'

/** Private CP callback for the hosted Pi execution-scope authority. Same trusted CP service as the
 * lead-product reader, under its own audience. */
export async function handleExecutionScopeReaderRequest(request: Request): Promise<Response> {
  const handler = createExecutionScopeReaderHandler({
    verify: createLeadProductServiceVerifier(
      {
        get PI_LEAD_PRODUCT_TRUST() {
          return process.env.PI_LEAD_PRODUCT_TRUST
        },
      },
      Date.now,
      'adea-execution-scope',
      runtimeNodeServiceTrust((keyId) => readRuntimeNodeServiceTrust(applicationDatabase(), keyId))
    ),
    // The product database is read only after strict selectors and the signed service proof pass;
    // a machine's key id is looked up first to find the key that proof must verify against.
    read: (input) => readCurrentExecutionScopeGrant(applicationDatabase(), input),
  })
  return handler(request)
}
