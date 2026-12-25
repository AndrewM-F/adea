// Home's looping backgrounds in a release build. The app ships each scene's still and leaves the
// loop (about 5 MB each) out: the client build lists the scenes it left out, with their size and
// SHA-256, in `home-scenes.json` (scripts/desktop/desktop-home-scenes.ts). The window still asks
// this server for `/home/<scene>.webp`. The first request downloads that one file from the cloud
// origin the build targets, checks it, and keeps it on this device; later requests read the copy.
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'

import { downloadToFile } from './app-packages/fetch'

export const HOME_SCENES_FILE = 'home-scenes.json'
/** Longest one scene may take to download; the route's idle timeout must outlast it. */
export const HOME_SCENE_TIMEOUT_MS = 120_000

const PARTIAL = '.partial'
const ROUTE = /^\/home\/([a-z0-9-]+\.webp)$/

/** The scenes a client build left out, by file name. */
export type HomeSceneList = Readonly<Record<string, Readonly<{ bytes: number; sha256: string }>>>

function readSceneList(clientRoot: string): HomeSceneList {
  try {
    return JSON.parse(readFileSync(join(clientRoot, HOME_SCENES_FILE), 'utf8')) as HomeSceneList
  } catch {
    // A build that kept its scenes has no list; the client tree serves them.
    return {}
  }
}

/** Clears downloads that a quit cut short; a new one starts from nothing under a new name. */
function clearPartials(directory: string): void {
  try {
    for (const name of readdirSync(directory))
      if (name.endsWith(PARTIAL)) rmSync(join(directory, name), { force: true })
  } catch {
    // No scene was ever downloaded, or the folder cannot be read: scenes still work without this.
  }
}

const kept = (path: string, bytes: number) => existsSync(path) && statSync(path).size === bytes

export function createHomeScenes(options: {
  clientRoot: string
  /** Where downloaded scenes are kept, named by their SHA-256. */
  directory: string
  origin: string
  fetch?: typeof fetch
}) {
  const scenes = readSceneList(options.clientRoot)
  clearPartials(options.directory)
  const downloads = new Map<string, Promise<void>>()

  const download = async (name: string, path: string) => {
    const scene = scenes[name]!
    mkdirSync(options.directory, { recursive: true, mode: 0o700 })
    const partial = join(options.directory, `.${randomUUID()}${PARTIAL}`)
    try {
      const result = await downloadToFile(`${options.origin}/home/${name}`, partial, {
        fetch: options.fetch,
        timeoutMs: HOME_SCENE_TIMEOUT_MS,
        maxBytes: scene.bytes,
      })
      if (result.sha256 !== scene.sha256) throw new Error('The scene does not match its checksum')
      renameSync(partial, path)
    } finally {
      rmSync(partial, { force: true })
    }
  }

  return {
    /** Whether `pathname` is a scene this build left out. */
    handles(pathname: string): boolean {
      const name = ROUTE.exec(pathname)?.[1]
      return name !== undefined && Object.hasOwn(scenes, name)
    },

    /** The scene, downloaded first if this device has no copy; 503 when it cannot be. */
    async serve(pathname: string): Promise<Response> {
      const name = ROUTE.exec(pathname)?.[1]
      const scene = name !== undefined && Object.hasOwn(scenes, name) ? scenes[name] : undefined
      if (!name || !scene) return new Response(null, { status: 404 })
      const path = join(options.directory, `${scene.sha256}.webp`)
      if (!kept(path, scene.bytes)) {
        // Home and a pop-out may ask for the same scene at once: one download serves both.
        let pending = downloads.get(name)
        if (!pending) {
          pending = download(name, path).finally(() => downloads.delete(name))
          downloads.set(name, pending)
        }
        try {
          await pending
        } catch {
          return Response.json(
            { code: 'home_scene_unavailable' },
            { status: 503, headers: { 'cache-control': 'no-store' } }
          )
        }
      }
      return new Response(Bun.file(path), {
        headers: {
          'content-type': 'image/webp',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    },
  }
}
