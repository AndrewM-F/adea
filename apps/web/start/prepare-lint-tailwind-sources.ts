import { fileURLToPath } from 'node:url'
import { resolveConfig } from 'vite'

// The lint plugin reads globals.css without running a Vite build. Resolving the real
// web config runs the same Tailwind source discovery hook, without bundling or serving.
const configFile = fileURLToPath(new URL('../vite.config.ts', import.meta.url))
await resolveConfig({ configFile }, 'build', 'production')
