import { createComponent, render } from '@solidjs/web'
import { toast, Toaster } from '@adea-ai/ui/components/ui/toast'

render(() => createComponent(Toaster, {}), document.getElementById('root')!)
Object.assign(window, { toast })
