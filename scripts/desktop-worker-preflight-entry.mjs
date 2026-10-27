// Harmless fixture for the bundled runtime's worker guard preflight.
let denied = false
try {
  await fetch('https://example.invalid/adea-ci-sentinel')
} catch {
  denied = true
}
let nested = false
try {
  const unexpected = new Worker('unused')
  unexpected.terminate()
} catch {
  nested = true
}
postMessage({ denied, nested })
