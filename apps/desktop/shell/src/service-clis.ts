// The command-line tools of the services a workspace commonly works with (Settings › Connections).
// Finding one means only that its executable is on this machine: it is looked up by a fixed name in
// the PATH and the usual install folders, never run, and never named by the renderer.
import { hostFile } from './flatpak-host'
import { envPath, executableCandidates, splitPathList } from './env-path'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type ServiceCli = Readonly<{
  /** Stable id; also the company mark the renderer draws. */
  id: string
  /** The service, as its company writes it. */
  label: string
  /** The command a person types. */
  command: string
}>

/** In the order they are listed: source hosts first, then platforms. */
const TABLE: readonly Readonly<{ id: string; label: string; commands: readonly string[] }>[] = [
  { id: 'git', label: 'Git', commands: ['git'] },
  { id: 'github', label: 'GitHub', commands: ['gh'] },
  { id: 'gitlab', label: 'GitLab', commands: ['glab'] },
  { id: 'docker', label: 'Docker', commands: ['docker'] },
  { id: 'cloudflare', label: 'Cloudflare', commands: ['wrangler', 'cf'] },
  { id: 'vercel', label: 'Vercel', commands: ['vercel'] },
  { id: 'railway', label: 'Railway', commands: ['railway'] },
  { id: 'supabase', label: 'Supabase', commands: ['supabase'] },
  { id: 'netlify', label: 'Netlify', commands: ['netlify'] },
  { id: 'flydotio', label: 'Fly.io', commands: ['fly', 'flyctl'] },
  { id: 'firebase', label: 'Firebase', commands: ['firebase'] },
  { id: 'googlecloud', label: 'Google Cloud', commands: ['gcloud'] },
  { id: 'aws', label: 'AWS', commands: ['aws'] },
  { id: 'azure', label: 'Azure', commands: ['az'] },
  { id: 'digitalocean', label: 'DigitalOcean', commands: ['doctl'] },
  { id: 'kubernetes', label: 'Kubernetes', commands: ['kubectl'] },
  { id: 'terraform', label: 'Terraform', commands: ['terraform'] },
  { id: 'stripe', label: 'Stripe', commands: ['stripe'] },
]

type Lookup = Readonly<{
  path?: string
  home?: string
  platform?: NodeJS.Platform
  isFile?: (path: string) => boolean
}>

function isRegularFile(path: string): boolean {
  try {
    return statSync(hostFile(path)).isFile()
  } catch {
    return false
  }
}

/** PATH first, then where package managers install when a GUI launch did not inherit them. */
function searchDirectories(options: Lookup): readonly string[] {
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const pathList = options.path ?? envPath(process.env, platform)
  // Windows has no usual install folders outside PATH; its installers add themselves to it.
  if (platform === 'win32') return [...new Set(splitPathList(pathList, platform))]
  const fromPath = splitPathList(pathList, platform).filter((directory) =>
    directory.startsWith('/')
  )
  return [
    ...new Set([
      ...fromPath,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      join(home, '.local', 'bin'),
      join(home, 'bin'),
    ]),
  ]
}

/** The service tools installed on this machine, in the table's order. */
export function installedServiceClis(options: Lookup = {}): readonly ServiceCli[] {
  const isFile = options.isFile ?? isRegularFile
  const directories = searchDirectories(options)
  const platform = options.platform ?? process.platform
  return TABLE.flatMap(({ id, label, commands }) => {
    const command = commands.find((name) =>
      directories.some((directory) =>
        platform === 'win32'
          ? executableCandidates(directory, name, process.env, platform).some(isFile)
          : isFile(join(directory, name))
      )
    )
    return command ? [{ id, label, command }] : []
  })
}
