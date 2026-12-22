import { memo, useEffect, useRef } from 'react'

// A fixed dot lattice is the resting surface. The ball itself is never drawn.
const COLUMNS = 27
const ROWS = 17
const PITCH = 12
const WIDTH = (COLUMNS + 1) * PITCH
const HEIGHT = (ROWS + 1) * PITCH
const TAU = 2 * Math.PI
const FRAME_MS = 1000 / 24
const BASE_RADIUS = 0.75
const BASE_OPACITY = 0.30
const DOME_RADIUS_SQUARED = 48 ** 2
const TRACK_RADIUS = 54
const TRACK_SPEED = 30 // Canvas pixels per second, starting at the first frame.

function drawSurface(ctx: CanvasRenderingContext2D, elapsed: number, still: boolean) {
  // Linear arc length on a circle: no easing on startup or at the loop seam.
  const angle = (elapsed * TRACK_SPEED / TRACK_RADIUS) % TAU - TAU / 3
  const ballX = WIDTH / 2 + (still ? 0 : TRACK_RADIUS * Math.cos(angle))
  const ballY = HEIGHT * .54 + (still ? 0 : TRACK_RADIUS * Math.sin(angle))

  ctx.clearRect(0, 0, WIDTH, HEIGHT)
  const flatDots = new Path2D()
  for (let row = 1; row <= ROWS; row++) {
    const y = row * PITCH
    for (let col = 1; col <= COLUMNS; col++) {
      const x = col * PITCH
      const dx = x - ballX
      const dy = y - ballY
      const distance = dx * dx + dy * dy
      if (distance >= DOME_RADIUS_SQUARED) {
        flatDots.moveTo(x + BASE_RADIUS, y)
        flatDots.arc(x, y, BASE_RADIUS, 0, TAU)
        continue
      }
      // Lift falls to zero smoothly at the edge. Project height diagonally
      // and stretch the grid locally, keeping the rest of the surface rigid.
      const lift = (1 - distance / DOME_RADIUS_SQUARED) ** 2
      const u = x + (dx * .06 - 2) * lift
      const v = y + (dy * .045 - 6) * lift
      ctx.globalAlpha = BASE_OPACITY + .4 * lift
      ctx.beginPath()
      ctx.arc(u, v, BASE_RADIUS + .34 * lift, 0, TAU)
      ctx.fill()
    }
  }
  ctx.globalAlpha = BASE_OPACITY
  ctx.fill(flatDots)
}

export const SvgParticlePlaceholder = memo(function SvgParticlePlaceholder() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(canvas.width / WIDTH, canvas.height / HEIGHT)
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let visible = true
    let timer: number | undefined
    let elapsed = 0
    let previous = 0

    function draw() {
      if (ctx) drawSurface(ctx, elapsed, motion.matches)
    }

    function tick() {
      const now = performance.now()
      elapsed += Math.min(.12, (now - previous) / 1000)
      previous = now
      draw()
      timer = window.setTimeout(tick, FRAME_MS)
    }
    function sync() {
      window.clearTimeout(timer)
      if (document.hidden || !visible) return
      // A Canvas currentColor can resolve to black rather than its CSS color.
      // Sample only on lifecycle/theme changes, never per grain or per frame.
      if (ctx && canvas) ctx.fillStyle = getComputedStyle(canvas).color
      draw()
      if (!motion.matches) {
        previous = performance.now()
        timer = window.setTimeout(tick, FRAME_MS)
      }
    }
    const observer = typeof IntersectionObserver !== 'undefined' && new IntersectionObserver(([entry]) => {
      if (entry && entry.isIntersecting !== visible) { visible = entry.isIntersecting; sync() }
    })
    if (observer) observer.observe(canvas)
    // Redraw the still frame as well when switching theme with reduced motion.
    const theme = new MutationObserver(sync)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
    motion.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      window.clearTimeout(timer)
      if (observer) observer.disconnect()
      theme.disconnect()
      motion.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
    }
  }, [])
  return <div role="status" aria-label="正在绘制图示" className="gm-streaming-svg-placeholder">
    <canvas ref={ref} width={WIDTH * 2} height={HEIGHT * 2} aria-hidden="true" />
  </div>
})
