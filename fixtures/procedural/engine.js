// Original, asset-free acceptance fixture. This is not the production Sim.
const mounts = new WeakMap()

async function mount({ container, engine }) {
  if (!container) throw new Error('A container is required')
  mounts.get(container)?.unmount()
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 400
  canvas.dataset.agentSimEngine = engine.version
  canvas.setAttribute('aria-label', 'Synthetic procedural acceptance scene')
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is unavailable')
  context.fillStyle = '#1c2840'
  context.fillRect(0, 0, 640, 400)
  context.fillStyle = '#70c7a0'
  context.beginPath()
  context.moveTo(320, 90)
  context.lineTo(540, 210)
  context.lineTo(320, 330)
  context.lineTo(100, 210)
  context.closePath()
  context.fill()
  context.fillStyle = '#f8d77d'
  context.fillRect(290, 150, 60, 60)
  container.appendChild(canvas)
  const handle = {
    unmount() {
      if (mounts.get(container) !== handle) return
      mounts.delete(container)
      canvas.remove()
    },
  }
  mounts.set(container, handle)
  return handle
}
window.__adeaAgentSim = { mount }
