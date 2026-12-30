// Test-only, deliberately value-free diagnostics for the synthetic Dev certification journey.
// Both functions are self-contained because Playwright serializes them into the page.
type CertFocusWindow = Window & {
  adeaCertFocusStop?: (failed: boolean) => string | undefined
}

export function installCertFocusDiagnostics() {
  const host = window as CertFocusWindow
  host.adeaCertFocusStop?.(false)
  const roles = ['menuitem', 'menu', 'dialog', 'alertdialog', 'tab', 'tablist', 'region', 'button']
  const keys = ['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown']
  const events: Array<{ phase: string; role: string; inside: string; scene: boolean }> = []
  const record = (phase: string) => {
    const active = document.activeElement
    const role = active?.getAttribute('role') ?? ''
    const inside =
      active === document.body
        ? 'body'
        : active?.closest('[role="dialog"],[role="alertdialog"]')
          ? 'dialog'
          : active?.closest('[role="menu"]')
            ? 'menu'
            : active?.closest('#dev-center')
              ? 'dev'
              : 'other'
    events.push({
      phase,
      role: roles.includes(role) ? role : 'other',
      inside,
      scene: new URLSearchParams(window.location.search).has('scene'),
    })
    if (events.length > 24) events.shift()
  }
  const focus = () => record('focus')
  const key = (event: KeyboardEvent) => {
    if (keys.includes(event.key)) record('key-' + event.key)
  }
  const stop = (failed: boolean) => {
    document.removeEventListener('focusin', focus, true)
    document.removeEventListener('keydown', key, true)
    delete host.adeaCertFocusStop
    if (!failed) return undefined
    record('failure')
    const summary = JSON.stringify({ schema: 'adea-cert-focus/v1', events })
    return summary.length <= 4096 ? summary : '{"schema":"adea-cert-focus/v1","truncated":true}'
  }
  host.adeaCertFocusStop = stop
  document.addEventListener('focusin', focus, true)
  document.addEventListener('keydown', key, true)
  record('start')
}

export function finishCertFocusDiagnostics(failed: boolean) {
  return (window as CertFocusWindow).adeaCertFocusStop?.(failed)
}
