import { expect, test } from '@playwright/test'

test('a mounted region releases dismissed toasts without exit animation', async ({ page }) => {
  await page.goto('/test/toast-retention.html')
  await page.waitForFunction(() => 'toast' in window)
  const retained = await page.evaluateHandle(async () => {
    const { toast } = window as Window & {
      toast: typeof import('@adea-ai/ui/components/ui/toast').toast
    }
    const roots: WeakRef<Element>[] = []
    for (let index = 0; index < 12; index++) {
      const id = toast.info('Saved', { persistent: true })
      await new Promise<number>(requestAnimationFrame)
      const root = document.querySelector('[data-slot="toast"]')
      if (!root) throw new Error('Toast did not mount')
      roots.push(new WeakRef(root))
      toast.dismiss(id)
      await new Promise<number>(requestAnimationFrame)
      if (root.isConnected) throw new Error('Toast did not close')
    }
    return roots
  })
  const session = await page.context().newCDPSession(page)
  await expect
    .poll(async () => {
      await session.send('HeapProfiler.collectGarbage')
      return retained.evaluate((roots) => roots.filter((ref) => ref.deref()).length)
    })
    .toBe(0)
})
