import { spawn, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'

import type { Page } from '@playwright/test'

import { stagePiHostBundle } from '../../../desktop/scripts/stage-shell.mjs'

export const AGENT_VIEW_LOCAL_HARNESS_PATH = '/__adea-agent-view-local-harness'
export const AGENT_VIEW_LOCAL_WORKSPACE_ID = '7f0f7a9e-3b0c-4a45-8f6d-2f5d1e7b9a10'
export const AGENT_VIEW_LOCAL_API_KEY = 'sk-e2e-agent-view-key'

const SIDECAR_PORT = 3481
const PI_HOST_PORT = 3482

/**
 * The Pi host bundle the flows run on: ADEA_PI_HOST_BUNDLE when set (a host built from
 * control-plane main), otherwise the release the desktop app pins (pi-host-pin.json), staged where
 * the shell build stages it.
 */
async function piHostBundle(): Promise<string> {
  if (process.env.ADEA_PI_HOST_BUNDLE) return process.env.ADEA_PI_HOST_BUNDLE
  const staged = await stagePiHostBundle()
  if (!staged) throw new Error('The desktop app pins no Pi host release (pi-host-pin.json)')
  return staged
}

export type Sidecar = Readonly<{ stop(): void }>

/** Starts the Bun process that runs the shell's local agent on a real Pi host. */
export async function startAgentViewSidecar(): Promise<Sidecar> {
  const bundle = await piHostBundle()
  const child: ChildProcess = spawn(
    'bun',
    [
      '--conditions=development',
      resolve(process.cwd(), 'apps/web/e2e/helpers/agent-view-local-sidecar.ts'),
    ],
    {
      env: {
        ...process.env,
        ADEA_PI_HOST_BUNDLE: bundle,
        SIDECAR_PORT: String(SIDECAR_PORT),
        PI_HOST_PORT: String(PI_HOST_PORT),
        WORKSPACE_ID: AGENT_VIEW_LOCAL_WORKSPACE_ID,
        MODEL_API_KEY: AGENT_VIEW_LOCAL_API_KEY,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  )
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('sidecar did not start in time')), 90_000)
    child.once('exit', (code) => reject(new Error(`sidecar exited with ${String(code)}`)))
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!chunk.toString().includes('READY')) return
      clearTimeout(timer)
      resolveReady()
    })
  })
  return { stop: () => child.kill('SIGTERM') }
}

/**
 * Opens the Agent view of an unsigned desktop at a Mac window size. The page's bridge forwards the
 * `local_agent_*` commands to the sidecar, and the signed-out Adea workspace list is answered here.
 */
export async function openAgentViewLocal(
  page: Page,
  viewport: Readonly<{ width: number; height: number }> = { width: 1280, height: 720 }
): Promise<string[]> {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize(viewport)
  await page.exposeFunction('agentViewLocalBridge', async (command: string, args: unknown) => {
    // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request - e2e harness calling its own loopback sidecar
    const response = await fetch(`http://127.0.0.1:${SIDECAR_PORT}/command`, {
      method: 'POST',
      body: JSON.stringify({ command, args }),
    })
    const answer = (await response.json()) as { value?: unknown; error?: string }
    if (process.env.AGENT_VIEW_DEBUG)
      console.log(
        'BRIDGE',
        command,
        JSON.stringify(args).slice(0, 160),
        JSON.stringify(answer).slice(0, 200)
      )
    if (answer.error) throw new Error(answer.error)
    return answer.value ?? null
  })
  const workspace = {
    id: AGENT_VIEW_LOCAL_WORKSPACE_ID,
    name: 'Home',
    scene: 'home',
    accent: null,
    logo: { kind: 'monogram' },
    sortOrder: 0,
    version: 1,
    updatedAt: '2026-11-03T00:00:00.000Z',
  }
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: { activeWorkspace: workspace, principal: { temporary: true }, workspaces: [workspace] },
    })
  )
  await page.route('**/api/workspaces', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ contentType: 'application/json', json: [workspace] })
      : route.fallback()
  )
  await page.route('**/api/v1/account/summary', (route) =>
    route.fulfill({ contentType: 'application/json', json: { workspaces: [] } })
  )
  await page.route('**/api/v1/account/**', (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: { items: [], conversations: [], agents: [] },
    })
  )
  await page.route('**' + AGENT_VIEW_LOCAL_HARNESS_PATH, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Agent view</title></head><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(AGENT_VIEW_LOCAL_HARNESS_PATH)
  const harness = resolve(process.cwd(), 'apps/web/e2e/helpers/agent-view-local-harness-app.tsx')
  await page.addScriptTag({
    type: 'module',
    content: `window.agentViewLocalWorkspaceId = ${JSON.stringify(AGENT_VIEW_LOCAL_WORKSPACE_ID)}\nawait import('/@fs${harness}')`,
  })
  return errors
}
