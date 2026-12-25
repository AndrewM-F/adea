/**
 * Adea's answer to the question a write of a name asks first: whether the workspace's machines
 * open sealed names. Undefined for any other request, which the test answers itself.
 */
export function sealedNamesAnswer(input: unknown, sealedNames = false): Response | undefined {
  return String(input).endsWith('/relay/keyring?approvers=1')
    ? Response.json({ keyring: null, approvers: [], ...(sealedNames ? { sealedNames } : {}) })
    : undefined
}
