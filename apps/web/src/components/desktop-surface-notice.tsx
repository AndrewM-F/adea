import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'

/** Show a retryable notice when the desktop surface could not be confirmed for next launch. */
export function showDesktopSurfaceMirrorFailure(retry: () => void): () => void {
  const toastId = toast.show({
    title: "Couldn't confirm window appearance for next launch",
    description: 'Change the window surface in Appearance settings, or try again here.',
    tone: 'destructive',
    persistent: true,
    get action() {
      return (
        <Button variant="outline" size="sm" onClick={retry}>
          Try again
        </Button>
      )
    },
  })

  return () => toast.dismiss(toastId)
}
