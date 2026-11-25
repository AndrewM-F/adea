export type SceneNavigationType = 'navigate' | 'push' | 'replace' | 'traverse' | 'scene-mount'

export type ScenePerformanceReport = {
  version: 1
  event: 'load' | 'runtime' | 'dispose' | 'error'
  release?: string
  scene: string
  path: string
  navigation: { id: string; type: SceneNavigationType; startTime: number }
  milestones: {
    firstRenderedFrameMs?: number
    playableCharacterMs?: number
    phasesMs: Record<string, number>
  }
  network: {
    requests: number
    networkRequests: number
    cacheHits: number
    unknownCacheStatus: number
    transferBytes: number
    encodedBodyBytes: number
    decodedBodyBytes: number
  }
  runtime: {
    sampleWindowMs: number
    frames: number
    fps?: number
    p50FrameMs?: number
    p95FrameMs?: number
    longestFrameMs?: number
    p95FrameIntervalMs?: number
    longestFrameIntervalMs?: number
    longTasks: number
    longTaskDurationMs: number
    drawCalls?: number
    drawCallsP95?: number
    drawCallsMax?: number
    triangles?: number
    geometries?: number
    textures?: number
    programs?: number
    reactCommits?: number
    reactCommitDurationMs?: number
    reactMaxCommitMs?: number
  }
  renderables: SceneRuntimeStats
  lifecycle: {
    disposedGeometries: number
    disposedMaterials: number
    disposedTextures: number
  }
  device: {
    tier: 'high' | 'standard' | 'low'
    mobile: boolean
    devicePixelRatio: number
    hardwareConcurrency: number
    deviceMemoryGb?: number
    webglVersion: string
    gpu?: string
    maxTextureSize?: number
  }
  error?: string
}

export type SceneRuntimeStats = {
  meshes: number
  visibleMeshes: number
  frustumCulledMeshes: number
  materials: number
  instancedMeshes: number
  instances: number
  foliageMeshes: number
  foliageInstances: number
  fenceMeshes: number
  fenceInstances: number
  repeatedGeometryGroups: number
  repeatedGeometryInstances: number
}

type NavigationStart = {
  id: string
  url: string
  startTime: number
  type: 'navigate' | 'push' | 'replace' | 'traverse'
  claimed?: boolean
}

declare global {
  interface Window {
    __ADEA_NAVIGATION_START__?: NavigationStart
    __ADEA_RELEASE__?: string
  }
}

export function recordNavigation(
  url: string,
  type: 'navigate' | 'push' | 'replace' | 'traverse',
  startTime: number
): void {
  window.__ADEA_NAVIGATION_START__ = {
    id: `nav-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    url,
    startTime,
    type,
  }
}

try {
  const navigation = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined
  recordNavigation(window.location.href, 'navigate', navigation?.startTime ?? 0)
  const release = process.env.ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA
  if (release) window.__ADEA_RELEASE__ = release
} catch {
  // Navigation timing must never interfere with page initialization.
}

export function onRouterTransitionStart(
  url: string,
  navigationType: 'push' | 'replace' | 'traverse'
): void {
  try {
    recordNavigation(new URL(url, window.location.href).href, navigationType, performance.now())
  } catch {
    // Invalid route metadata should not affect navigation.
  }
}
