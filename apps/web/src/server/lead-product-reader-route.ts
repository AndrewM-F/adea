import 'server-only'
import { readRuntimeNodeServiceTrust, withCurrentLeadTurnProduct } from '@adea-ai/db'
import { applicationDatabase } from './database'
import { createLeadProductReaderHandler } from './lead-product-reader'
import {
  createLeadProductServiceVerifier,
  runtimeNodeServiceTrust,
} from './lead-product-service-auth'

/** Private CP callback, separate from browser/desktop authority and model credentials. */
export async function handleLeadProductReaderRequest(request: Request): Promise<Response> {
  const lifetimeMs = Number(process.env.PI_LEAD_PRODUCT_INTENT_LIFETIME_MS)
  const handler = createLeadProductReaderHandler({
    lifetimeMs,
    verify: createLeadProductServiceVerifier(
      {
        get PI_LEAD_PRODUCT_TRUST() {
          return process.env.PI_LEAD_PRODUCT_TRUST
        },
      },
      Date.now,
      undefined,
      runtimeNodeServiceTrust((keyId) => readRuntimeNodeServiceTrust(applicationDatabase(), keyId))
    ),
    // The database is created only after strict selectors and the current signed service proof pass.
    withCurrent: (workspaceId, intentId, disclose) =>
      withCurrentLeadTurnProduct(applicationDatabase(), workspaceId, intentId, disclose),
  })
  return handler(request)
}
