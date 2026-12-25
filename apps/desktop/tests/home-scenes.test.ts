import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { leaveOutHomeScenes } from '../../../scripts/desktop/desktop-home-scenes'
import { createHomeScenes } from '../shell/src/home-scenes'

const LOOP = 'the whole loop'
let root: string
let clientRoot: string
let directory: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'home-scenes-'))
  clientRoot = join(root, 'client')
  directory = join(root, 'data', 'home-scenes')
  mkdirSync(join(clientRoot, 'home'), { recursive: true })
  writeFileSync(join(clientRoot, 'home/koi-garden.webp'), LOOP)
  writeFileSync(join(clientRoot, 'home/koi-garden-still.webp'), 'still')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const open = (answer: () => Response | Promise<Response>) => {
  const asked: string[] = []
  const fetcher = (async (url: URL | string) => {
    asked.push(String(url))
    return answer()
  }) as unknown as typeof fetch
  const scenes = createHomeScenes({
    clientRoot,
    directory,
    origin: 'https://cloud.example',
    fetch: fetcher,
  })
  return { scenes, asked }
}

test('a build that keeps its scenes serves them from the client', () => {
  expect(open(() => new Response(LOOP)).scenes.handles('/home/koi-garden.webp')).toBe(false)
})

test('the build leaves out the loops and keeps the stills', () => {
  expect(leaveOutHomeScenes(clientRoot)).toBe(LOOP.length)
  expect(readdirSync(join(clientRoot, 'home'))).toEqual(['koi-garden-still.webp'])
  const { scenes } = open(() => new Response(LOOP))
  expect(scenes.handles('/home/koi-garden.webp')).toBe(true)
  expect(scenes.handles('/home/koi-garden-still.webp')).toBe(false)
  expect(scenes.handles('/home/constructor.webp')).toBe(false)
  expect(scenes.handles('/home/../koi-garden.webp')).toBe(false)
})

test('the build refuses a loop without a still, and removes nothing', () => {
  writeFileSync(join(clientRoot, 'home/new-scene.webp'), LOOP)
  expect(() => leaveOutHomeScenes(clientRoot)).toThrow('new-scene.webp has no still')
  expect(existsSync(join(clientRoot, 'home/koi-garden.webp'))).toBe(true)
})

test('a scene downloads once, for every window that asks, and is kept', async () => {
  leaveOutHomeScenes(clientRoot)
  const first = open(() => new Response(LOOP))
  const answers = await Promise.all([
    first.scenes.serve('/home/koi-garden.webp'),
    first.scenes.serve('/home/koi-garden.webp'),
  ])
  for (const answer of answers) {
    expect(answer.headers.get('content-type')).toBe('image/webp')
    expect(await answer.text()).toBe(LOOP)
  }
  expect(first.asked).toEqual(['https://cloud.example/home/koi-garden.webp'])
  // The next launch, offline.
  const offline = open(() => Promise.reject(new Error('offline')))
  expect(await (await offline.scenes.serve('/home/koi-garden.webp')).text()).toBe(LOOP)
  expect(offline.asked).toEqual([])
})

test('a download the last run left halfway is cleared, and kept scenes stay', () => {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, '.0b2c.partial'), 'half')
  writeFileSync(join(directory, 'abc.webp'), LOOP)
  open(() => new Response(LOOP))
  expect(readdirSync(directory)).toEqual(['abc.webp'])
})

test('a failed, changed or oversized download answers 503, keeps nothing and can be tried again', async () => {
  leaveOutHomeScenes(clientRoot)
  const answers: (() => Response | Promise<Response>)[] = [
    () => Promise.reject(new Error('offline')),
    () => new Response('missing', { status: 404 }),
    () => new Response('another loop!!'),
    () => new Response(`${LOOP} and more`),
    () => new Response(LOOP),
  ]
  const { scenes } = open(() => answers.shift()!())
  for (let attempt = 0; attempt < 4; attempt += 1) {
    expect((await scenes.serve('/home/koi-garden.webp')).status).toBe(503)
    expect(readdirSync(directory)).toEqual([])
  }
  expect((await scenes.serve('/home/koi-garden.webp')).status).toBe(200)
})
