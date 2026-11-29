// The issuer a machine's Pi host names in its assertions. It lives apart from the verifier in
// lead-product-service-auth.ts so that the pairing route, which only names the issuer, does not
// import the Control Plane contract schemas the verifier needs (adea#292): every route module is
// evaluated when a Worker isolate starts, and those schemas load on the relay connect path only.

/** The issuer a machine's Pi host names in its assertions (`PI_HOST_ASSERTION_ISSUER`). */
export function runtimeNodeServiceIssuer(runtimeNodeRefId: string): string {
  return `https://runtime-nodes.adea.invalid/${runtimeNodeRefId}`
}
