/** Runs `check` as the browser of one operating system (`navigator.platform`). */
export function onSystem(platform: string, check: () => void): void {
  const own = Object.getOwnPropertyDescriptor(navigator, 'platform')
  Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
  try {
    check()
  } finally {
    if (own) Object.defineProperty(navigator, 'platform', own)
    else delete (navigator as { platform?: string }).platform
  }
}
