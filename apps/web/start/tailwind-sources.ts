import { tailwindSources, type TailwindSourcesOptions } from '@adea-ai/ui/vite'

/** The web and desktop builds share one client graph and stylesheet. */
export function adeaTailwindSources(
  webRoot: string,
  options: Pick<TailwindSourcesOptions, 'check' | 'watch'> = {}
) {
  return tailwindSources({
    name: 'adea',
    webRoot,
    entrypoints: [
      'src/start/client.tsx',
      // TanStack Start injects the router through StartClient's runtime; it
      // is not a source import from client.tsx, so include its real app entry.
      'src/start/router.tsx',
    ],
    styleEntry: 'src/start/globals.css',
    watch: ['src', '../../packages', ...(options.watch ?? [])],
    check: options.check,
  })
}
