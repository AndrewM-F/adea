// The Worker that runs the #1621 R2 probe (vp-r2-cache-r2-probe.ts) on Cloudflare.
//
// THIS NEEDS ANDREW'S APPROVAL FIRST: a throwaway bucket and nothing else. It never runs in CI.
//
//   1. The bucket exists in the Adea Cloudflare account (created by Andrew 2026-11-07, public access off):
//        adea-vp-r2-cache-qualification. It needs no API token, credential or binding of its own:
//        `wrangler dev --remote` uses the operator's own Cloudflare login for the session only.
//   2. From the repository root, run the Worker on Cloudflare's edge with that real bucket
//      (`--remote` runs it there; nothing is deployed to a route):
//        export PROBE_TOKEN=$(openssl rand -hex 24)
//        (cd apps/web && bunx wrangler dev --remote \
//          --config ../../scripts/build/cache/vp-r2-cache-r2-probe.wrangler.jsonc --var PROBE_TOKEN:$PROBE_TOKEN)
//   3. In another terminal:
//        curl -sS -X POST -H "authorization: Bearer $PROBE_TOKEN" http://127.0.0.1:8787/probe | tee P7.json
//      Expect "status": "passed": every atomicity round has exactly one created write out of 20,
//      the failed precondition returns null, checksums are 32-byte ArrayBuffers, missing keys
//      read null, the cancellation checks pass and the probe prefix is empty afterwards.
//   4. Stop wrangler, then delete the bucket:
//        (cd apps/web && bunx wrangler r2 bucket delete adea-vp-r2-cache-qualification)
//
// The transport itself stays off (`ADEA_VP_R2_CACHE_ENABLED`); this Worker only measures the binding.

import { runR2AtomicityProbe, type ProbeBucket } from './vp-r2-cache-r2-probe.ts'

/** The bindings `wrangler dev` gives this Worker: the qualification bucket and the operator's token. */
export interface ProbeWorkerEnvironment {
  PROBE_BUCKET: ProbeBucket
  PROBE_TOKEN?: string
}

export default {
  async fetch(request: Request, env: ProbeWorkerEnvironment): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'POST' || url.pathname !== '/probe') {
      return new Response('not found', { status: 404 })
    }
    const token = env.PROBE_TOKEN ?? ''
    if (token.length < 32 || request.headers.get('authorization') !== `Bearer ${token}`) {
      return new Response('unauthorized', { status: 401 })
    }
    const writers = Number(url.searchParams.get('writers') ?? 20)
    const rounds = Number(url.searchParams.get('rounds') ?? 5)
    if (!Number.isInteger(writers) || writers < 2 || writers > 50) {
      return new Response('writers must be 2 to 50', { status: 400 })
    }
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
      return new Response('rounds must be 1 to 20', { status: 400 })
    }
    const receipt = await runR2AtomicityProbe(env.PROBE_BUCKET, { writers, rounds })
    return Response.json(receipt, {
      status: receipt.status === 'passed' ? 200 : 500,
      headers: { 'cache-control': 'no-store' },
    })
  },
}
