import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'

/** Show a retryable notice when a Window Opacity pick could not be saved. */
export function showDesktopSurfaceMirrorFailure(retry: () => void): () => void {
  const toastId = toast.show({
    title: "Couldn't save window opacity",
    description: 'Change it in Appearance settings.',
    tone: 'destructive',
    persistent: true,
    action: () => (
      <Button variant="outline" size="sm" onClick={retry}>
        Try again
      </Button>
    ),
  })

  return () => toast.dismiss(toastId)
}
