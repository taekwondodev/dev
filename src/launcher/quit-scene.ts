import { deflateSync } from 'node:zlib'

export const ROWS = 2

export interface TerminalHold {
  readonly begin: () => void
  readonly end: () => void
}

export interface QuitGraphics {
  readonly cellWidth: number
  readonly cellHeight: number
  readonly columns: number
  readonly allocateImageId: () => number
  readonly hold: TerminalHold
}

export interface SceneShape {
  readonly dots: number
  readonly branches: number
}

export type BranchState =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'active'; readonly since: number }
  | { readonly kind: 'merged'; readonly at: number }
  | { readonly kind: 'failed'; readonly at: number }

export interface Scene {
  readonly dots: number
  readonly branches: readonly BranchState[]
}

export interface Settled {
  readonly shape: SceneShape
  readonly at: number
}

export interface Canvas {
  readonly width: number
  readonly height: number
  readonly px: Float32Array
}

type Rgb = readonly [number, number, number]
type Point = readonly [number, number]
type Shade = (x: number, y: number) => readonly [Rgb, number]

export type OrbWork =
  | { readonly kind: 'returning'; readonly since: number }
  | {
      readonly kind: 'returned' | 'unchanged' | 'diverged' | 'failed'
      readonly at: number
    }

export type OrbFate =
  | { readonly kind: 'present' }
  | { readonly kind: 'deleting'; readonly since: number }
  | { readonly kind: 'deleted' | 'undeleted'; readonly at: number }

export interface OrbScene {
  readonly work: OrbWork
  readonly fate: OrbFate
  readonly spare: boolean
}

export type OrbArrival =
  | { readonly kind: 'awaited' }
  | { readonly kind: 'reserved'; readonly at: number }
  | { readonly kind: 'building'; readonly since: number }
  | { readonly kind: 'active'; readonly at: number }

export type OrbLaunch =
  | { readonly kind: 'pending' }
  | { readonly kind: 'ready' | 'failed' | 'cancelled'; readonly at: number }

export interface OrbStartScene {
  readonly arrival: OrbArrival
  readonly upload: number | undefined
  readonly launch: OrbLaunch
  readonly fate: OrbFate
}

export const SETTLED_AT = -1_000_000
export const SCAN_SHAPE: SceneShape = { dots: 2, branches: 2 }
export const ORB_SHAPE: SceneShape = { dots: 0, branches: 1 }

const WAITING = 0.6
const STAGGER = 35
export const SCAN_PERIOD = 1100
export const SCAN_DRAW_MS = 320
export const VANISH_MS = 90
const PULSE_PERIOD = 820
const LOOP_LIMIT_MS = 2000
const SLIDE_MS = 240
const RING_MS = 260
const FINALE_MS = 280
const FINALE_GAP = 40
const FAILED_TAIL = 220
const SWEEP_GROW_MS = 200
const SWEEP_SPRING_MS = 220
const SWEEP_HEAD_DELAY_MS = 160
const RETRACT_MS = 300
const BREATH_PERIOD = 1100
const SPARE_DELAY = 180
const NODE_MS = 380
const ORBIT_PERIOD = 2000
const ORBIT_IN_MS = 320
const DOCK_MS = 320
const ORBIT_TILT = (-18 * Math.PI) / 180
const START_BREATH_PERIOD = ORBIT_PERIOD / 2

const bezier = (x1: number, y1: number, x2: number, y2: number) => {
  const cx = (t: number): number => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3
  const cy = (t: number): number => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3
  return (x: number): number => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    let lo = 0
    let hi = 1
    let t = x
    for (let step = 0; step < 30; step += 1) {
      t = (lo + hi) / 2
      if (cx(t) < x) lo = t
      else hi = t
    }
    return cy(t)
  }
}

export const easeOut = bezier(0.23, 1, 0.32, 1)
export const easeInOut = bezier(0.77, 0, 0.175, 1)
const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))
const progress = (t: number, start: number, duration: number): number =>
  clamp01((t - start) / duration)
const mix = (a: number, b: number, k: number): number => a + (b - a) * k

export const spring = (t: number, from: number, duration: number): number => {
  if (t <= 0) return from
  if (t >= duration) return 1
  const k = t / duration
  return 1 - (1 - from) * Math.exp(-5 * k) * Math.cos(2 * Math.PI * 1.15 * k)
}

const hex = (value: string): Rgb => [
  parseInt(value.slice(1, 3), 16) / 255,
  parseInt(value.slice(3, 5), 16) / 255,
  parseInt(value.slice(5, 7), 16) / 255,
]

export const PALETTE = {
  green: hex('#3FB950'),
  purple: hex('#A371F7'),
  gray: hex('#8B949E'),
  red: hex('#F85149'),
  white: hex('#F0F6FC'),
  blue: hex('#58A6FF'),
  yellow: hex('#D29922'),
}

export const makeCanvas = (width: number, height: number): Canvas => ({
  width,
  height,
  px: new Float32Array(width * height * 4),
})

export const clearCanvas = (canvas: Canvas): void => {
  canvas.px.fill(0)
}

const blend = (canvas: Canvas, x: number, y: number, rgb: Rgb, alpha: number): void => {
  if (alpha <= 0.002) return
  const i = (y * canvas.width + x) * 4
  const p = canvas.px
  const inverse = 1 - alpha
  p[i] = rgb[0] * alpha + (p[i] ?? 0) * inverse
  p[i + 1] = rgb[1] * alpha + (p[i + 1] ?? 0) * inverse
  p[i + 2] = rgb[2] * alpha + (p[i + 2] ?? 0) * inverse
  p[i + 3] = alpha + (p[i + 3] ?? 0) * inverse
}

const fill = (
  canvas: Canvas,
  box: readonly [number, number, number, number],
  sdf: (x: number, y: number) => number,
  shade: Shade
): void => {
  const x0 = Math.max(0, Math.floor(box[0]))
  const y0 = Math.max(0, Math.floor(box[1]))
  const x1 = Math.min(canvas.width - 1, Math.ceil(box[2]))
  const y1 = Math.min(canvas.height - 1, Math.ceil(box[3]))
  for (let y = y0; y <= y1; y += 1)
    for (let x = x0; x <= x1; x += 1) {
      const px = x + 0.5
      const py = y + 0.5
      const cover = clamp01(0.5 - sdf(px, py))
      if (cover <= 0) continue
      const [rgb, alpha] = shade(px, py)
      blend(canvas, x, y, rgb, alpha * cover)
    }
}

const solid =
  (rgb: Rgb, alpha: number): Shade =>
  () => [rgb, alpha]

const circle = (
  canvas: Canvas,
  cx: number,
  cy: number,
  radius: number,
  rgb: Rgb,
  alpha: number
): void =>
  fill(
    canvas,
    [cx - radius - 1, cy - radius - 1, cx + radius + 1, cy + radius + 1],
    (x, y) => {
      const dx = x - cx
      const dy = y - cy
      return Math.sqrt(dx * dx + dy * dy) - radius
    },
    solid(rgb, alpha)
  )

const ring = (
  canvas: Canvas,
  cx: number,
  cy: number,
  radius: number,
  width: number,
  rgb: Rgb,
  alpha: number
): void =>
  fill(
    canvas,
    [cx - radius - width, cy - radius - width, cx + radius + width, cy + radius + width],
    (x, y) => {
      const dx = x - cx
      const dy = y - cy
      return Math.abs(Math.sqrt(dx * dx + dy * dy) - radius) - width / 2
    },
    solid(rgb, alpha)
  )

const segmentDistance = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number => {
  const dx = bx - ax
  const dy = by - ay
  const length2 = dx * dx + dy * dy || 1
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / length2)
  const rx = px - ax - t * dx
  const ry = py - ay - t * dy
  return Math.sqrt(rx * rx + ry * ry)
}

let coverageScratch = new Float32Array(0)

const ensureCoverage = (size: number): Float32Array => {
  if (coverageScratch.length < size) coverageScratch = new Float32Array(size)
  return coverageScratch
}

const polyline = (
  canvas: Canvas,
  points: readonly Point[],
  width: number,
  rgb: Rgb,
  alpha: number
): void => {
  if (points.length < 2) return
  const { width: canvasWidth, height: canvasHeight } = canvas
  const coverage = ensureCoverage(canvasWidth * canvasHeight)
  const halfWidth = width / 2
  let minX = canvasWidth
  let minY = canvasHeight
  let maxX = -1
  let maxY = -1
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1] as Point
    const b = points[i] as Point
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - width))
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - width))
    const x1 = Math.min(canvasWidth - 1, Math.ceil(Math.max(a[0], b[0]) + width))
    const y1 = Math.min(canvasHeight - 1, Math.ceil(Math.max(a[1], b[1]) + width))
    for (let y = y0; y <= y1; y += 1) {
      const rowOffset = y * canvasWidth
      const py = y + 0.5
      for (let x = x0; x <= x1; x += 1) {
        const distance = segmentDistance(x + 0.5, py, a[0], a[1], b[0], b[1]) - halfWidth
        const cover = clamp01(0.5 - distance)
        if (cover <= 0) continue
        const index = rowOffset + x
        if (cover > (coverage[index] ?? 0)) coverage[index] = cover
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) return
  for (let y = minY; y <= maxY; y += 1) {
    const rowOffset = y * canvasWidth
    for (let x = minX; x <= maxX; x += 1) {
      const index = rowOffset + x
      const cover = coverage[index] ?? 0
      if (cover <= 0) continue
      coverage[index] = 0
      blend(canvas, x, y, rgb, alpha * cover)
    }
  }
}

const pathLengthsCache = new WeakMap<readonly Point[], readonly number[]>()

const pathLengths = (points: readonly Point[]): readonly number[] => {
  const cached = pathLengthsCache.get(points)
  if (cached !== undefined) return cached
  const lengths = [0]
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1] as Point
    const b = points[i] as Point
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    lengths.push((lengths[i - 1] ?? 0) + Math.sqrt(dx * dx + dy * dy))
  }
  pathLengthsCache.set(points, lengths)
  return lengths
}

const subPath = (points: readonly Point[], from: number, to: number): readonly Point[] => {
  if (to - from < 0.0001) return []
  const lengths = pathLengths(points)
  const total = lengths[lengths.length - 1] ?? 1
  const at = (fraction: number): Point => {
    const target = fraction * total
    let i = 1
    while (i < points.length - 1 && (lengths[i] ?? 0) < target) i += 1
    const a = points[i - 1] as Point
    const b = points[i] as Point
    const before = lengths[i - 1] ?? 0
    const k = (target - before) / ((lengths[i] ?? 0) - before || 1)
    return [mix(a[0], b[0], k), mix(a[1], b[1], k)]
  }
  const out: Point[] = [at(from)]
  for (let i = 1; i < points.length - 1; i += 1) {
    const fraction = (lengths[i] ?? 0) / total
    if (fraction > from && fraction < to) out.push(points[i] as Point)
  }
  out.push(at(to))
  return out
}

const pointAt = (points: readonly Point[], fraction: number): Point => {
  if (points.length === 0) return [0, 0]
  const lengths = pathLengths(points)
  const total = lengths[lengths.length - 1] ?? 1
  const target = Math.max(fraction, 0.0001) * total
  let i = 1
  while (i < points.length - 1 && (lengths[i] ?? 0) < target) i += 1
  const a = points[i - 1] as Point
  const b = points[i] as Point
  const before = lengths[i - 1] ?? 0
  const k = (target - before) / ((lengths[i] ?? 0) - before || 1)
  return [mix(a[0], b[0], k), mix(a[1], b[1], k)]
}

const cubic = (p0: Point, p1: Point, p2: Point, p3: Point, steps = 28): readonly Point[] =>
  Array.from({ length: steps + 1 }, (_, i): Point => {
    const t = i / steps
    const u = 1 - t
    const axis = (k: 0 | 1): number =>
      u ** 3 * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t ** 3 * p3[k]
    return [axis(0), axis(1)]
  })

interface Layout {
  readonly left: number
  readonly mainY: number
  readonly dots: readonly number[]
  readonly branches: readonly (readonly Point[])[]
  readonly lineEnd: number
  readonly width: number
}

const layoutCache = new Map<string, Layout>()

const layout = (H: number, shape: SceneShape): Layout => {
  const key = `${H}:${shape.dots}:${shape.branches}`
  const cached = layoutCache.get(key)
  if (cached !== undefined) return cached
  const left = 0.3 * H
  const mainY = 0.7 * H
  const nodeY = 0.22 * H
  const dots = Array.from({ length: shape.dots }, (_, j) => left + 0.3 * H + j * 0.5 * H)
  const lastDot = dots[dots.length - 1]
  const branchStart = lastDot === undefined ? left + 0.15 * H : lastDot + 0.45 * H
  const branches = Array.from({ length: shape.branches }, (_, i) => {
    const nx = branchStart + i * 1.3 * H
    return cubic([nx, nodeY], [nx + 0.42 * H, nodeY], [nx + 0.5 * H, mainY], [nx + 0.86 * H, mainY])
  })
  const lastBranch = branches[branches.length - 1]
  const lastX = lastBranch
    ? (lastBranch[lastBranch.length - 1] as Point)[0]
    : (lastDot ?? left + 0.4 * H)
  const lineEnd = lastX + 0.9 * H
  const result: Layout = { left, mainY, dots, branches, lineEnd, width: lineEnd + 0.2 * H }
  layoutCache.set(key, result)
  return result
}

export const stripColumns = (graphics: QuitGraphics, shape: SceneShape): number =>
  Math.ceil(layout(ROWS * graphics.cellHeight, shape).width / graphics.cellWidth)

export const fitsStrip = (
  graphics: QuitGraphics,
  shape: SceneShape,
  labelColumns: number
): boolean => stripColumns(graphics, shape) + 2 + labelColumns <= graphics.columns

const mainLine = (
  canvas: Canvas,
  L: Layout,
  to: number,
  end: number,
  rgb: Rgb,
  alpha: number
): void => {
  const H = canvas.height
  const w = 0.07 * H
  if (to <= L.left) return
  fill(
    canvas,
    [L.left - w, L.mainY - w, to + w, L.mainY + w],
    (x, y) => Math.max(Math.abs(y - L.mainY) - w / 2, L.left - x, x - to),
    x => [rgb, alpha * clamp01((end - x) / (0.6 * H))]
  )
}

const dotAt = (canvas: Canvas, L: Layout, j: number, scale: number): void => {
  if (scale <= 0) return
  circle(
    canvas,
    L.dots[j] ?? 0,
    L.mainY,
    0.13 * canvas.height * scale,
    PALETTE.green,
    clamp01(scale * 1.4)
  )
}

const shake = (since: number, amplitude: number): number =>
  since < FAILED_TAIL ? Math.sin(since / 18) * amplitude * (1 - since / FAILED_TAIL) : 0

export const settleDuration = (shape: SceneShape): number =>
  STAGGER * (shape.dots + shape.branches) + SWEEP_GROW_MS + 40

const scanReach = (scan: Layout, t: number): number =>
  mix(scan.left, scan.lineEnd, easeOut(progress(t, 0, SCAN_DRAW_MS)))

export const drawSweep = (canvas: Canvas, t: number, settled?: Settled): void => {
  const H = canvas.height
  const scan = layout(H, SCAN_SHAPE)
  const drawn = scanReach(scan, t)
  if (settled === undefined) {
    mainLine(canvas, scan, drawn, scan.lineEnd, PALETTE.gray, 0.55)
    const f = (t % SCAN_PERIOD) / SCAN_PERIOD
    const x = mix(scan.left, scan.lineEnd - 0.4 * H, f)
    const a = Math.sin(Math.PI * f)
    circle(canvas, x, scan.mainY, 0.14 * H, PALETTE.white, 0.16 * a)
    circle(canvas, x, scan.mainY, 0.06 * H, PALETTE.white, 0.95 * a)
    return
  }
  const L = layout(H, settled.shape)
  const s = t - settled.at
  const extend = easeOut(progress(s, 0, SWEEP_GROW_MS))
  const end = mix(scan.lineEnd, L.lineEnd, extend)
  const startedAt = scanReach(scan, settled.at)
  mainLine(canvas, L, mix(startedAt, end, extend), end, PALETTE.gray, 0.55)
  L.dots.forEach((_, j) => {
    const local = s - j * STAGGER
    dotAt(canvas, L, j, local < 0 ? 0 : spring(local, 0.6, SWEEP_SPRING_MS))
  })
  L.branches.forEach((path, i) => {
    const local = s - (settled.shape.dots + i) * STAGGER
    if (local < 0) return
    const grown = easeOut(progress(local, 0, SWEEP_GROW_MS))
    polyline(canvas, subPath(path, 1 - grown, 1), 0.065 * H, PALETTE.purple, WAITING)
    const head = path[0] as Point
    if (grown > 0.8)
      circle(
        canvas,
        head[0],
        head[1],
        0.15 * H * spring(local - SWEEP_HEAD_DELAY_MS, 0.7, SWEEP_SPRING_MS),
        PALETTE.purple,
        WAITING
      )
  })
}

export const fadeAway = (canvas: Canvas, elapsed: number): void => {
  const k = easeOut(progress(elapsed, 0, VANISH_MS))
  const cutoff = canvas.width * (1 - 0.7 * k)
  const edge = 0.3 * canvas.height
  const p = canvas.px
  for (let y = 0; y < canvas.height; y += 1)
    for (let x = 0; x < canvas.width; x += 1) {
      const keep = clamp01((cutoff - x) / edge) * (1 - k)
      const i = (y * canvas.width + x) * 4
      for (let c = 0; c < 4; c += 1) p[i + c] = (p[i + c] ?? 0) * keep
    }
}

const commonPeriod = (a: number, b: number): number => {
  let x = a
  let y = b
  while (y !== 0) [x, y] = [y, x % y]
  return (a / x) * b
}

const loopOf = (periods: readonly number[]): number | undefined => {
  if (periods.length === 0) return 0
  const period = periods.reduce(commonPeriod)
  return period > LOOP_LIMIT_MS ? undefined : period
}

export const releasePeriod = (scene: Scene): number | undefined =>
  loopOf(scene.branches.some(branch => branch.kind === 'active') ? [PULSE_PERIOD] : [])

const settledTimes = (scene: Scene): readonly number[] =>
  scene.branches.flatMap(branch =>
    branch.kind === 'merged' || branch.kind === 'failed' ? [branch.at] : []
  )

const finaleStart = (scene: Scene): number | undefined =>
  scene.branches.length > 0 && scene.branches.every(branch => branch.kind === 'merged')
    ? Math.max(...settledTimes(scene)) + SLIDE_MS + FINALE_GAP
    : undefined

export const releaseEnd = (scene: Scene): number => {
  const finale = finaleStart(scene)
  if (finale !== undefined) return finale + FINALE_MS + FINALE_GAP
  return Math.max(
    0,
    ...scene.branches.map(branch => {
      if (branch.kind === 'merged') return branch.at + SLIDE_MS + RING_MS
      if (branch.kind === 'failed') return branch.at + FAILED_TAIL
      return 0
    })
  )
}

export const drawRelease = (canvas: Canvas, scene: Scene, t: number): void => {
  const H = canvas.height
  const L = layout(H, { dots: scene.dots, branches: scene.branches.length })
  mainLine(canvas, L, L.lineEnd, L.lineEnd, PALETTE.gray, 0.55)
  const finale = finaleStart(scene)
  if (finale !== undefined && t >= finale) {
    const f = easeInOut(progress(t, finale, FINALE_MS))
    mainLine(canvas, L, mix(L.left, L.lineEnd, f), L.lineEnd, PALETTE.green, 0.9)
  }
  L.dots.forEach((_, j) => dotAt(canvas, L, j, 1))
  L.branches.forEach((path, i) => {
    const state = scene.branches[i] ?? { kind: 'waiting' }
    const head = path[0] as Point
    const merge = path[path.length - 1] as Point
    if (state.kind !== 'merged') {
      const active = state.kind === 'active'
      const failed = state.kind === 'failed'
      const color = failed ? PALETTE.red : PALETTE.purple
      const alpha = active || failed ? 1 : WAITING
      const dx = failed ? shake(t - state.at, 0.07 * H) : 0
      polyline(
        canvas,
        path.map((point): Point => [point[0] + dx, point[1]]),
        0.065 * H,
        color,
        alpha
      )
      circle(canvas, head[0] + dx, head[1], 0.15 * H, color, alpha)
      if (active) {
        const [px, py] = pointAt(path, Math.max(0, (t - state.since) % PULSE_PERIOD) / PULSE_PERIOD)
        circle(canvas, px, py, 0.13 * H, PALETTE.white, 0.18)
        circle(canvas, px, py, 0.065 * H, PALETTE.white, 0.95)
      }
      return
    }
    const since = t - state.at
    const k = easeInOut(progress(since, 0, SLIDE_MS))
    if (k < 1) {
      polyline(canvas, subPath(path, k, 1), 0.065 * H, PALETTE.purple, 1)
      const [px, py] = pointAt(path, k)
      circle(canvas, px, py, mix(0.15, 0.12, k) * H, PALETTE.purple, 1)
    }
    const landed = since - SLIDE_MS
    if (landed >= 0) {
      const r = easeOut(progress(landed, 0, RING_MS))
      if (r < 1)
        ring(
          canvas,
          merge[0],
          merge[1],
          mix(0.12, 0.3, r) * H,
          0.045 * H,
          PALETTE.green,
          0.85 * (1 - r)
        )
      circle(canvas, merge[0], merge[1], 0.13 * H * spring(landed, 0.7, SLIDE_MS), PALETTE.green, 1)
    }
  })
}

const workEnd = (work: OrbWork): number => {
  switch (work.kind) {
    case 'returning':
      return 0
    case 'returned':
    case 'diverged':
      return work.at + SLIDE_MS + RING_MS
    case 'unchanged':
      return work.at + RETRACT_MS
    case 'failed':
      return work.at + FAILED_TAIL
  }
}

const fateEnd = (fate: OrbFate): number => {
  switch (fate.kind) {
    case 'present':
    case 'deleting':
      return 0
    case 'deleted':
      return fate.at + RING_MS
    case 'undeleted':
      return fate.at + FAILED_TAIL
  }
}

const orbFinale = (scene: OrbScene): number | undefined =>
  (scene.work.kind === 'returned' || scene.work.kind === 'unchanged') &&
  scene.fate.kind === 'deleted'
    ? Math.max(workEnd(scene.work), fateEnd(scene.fate)) + FINALE_GAP
    : undefined

export const orbPeriod = (scene: OrbScene): number | undefined =>
  loopOf([
    ...(scene.work.kind === 'returning' ? [PULSE_PERIOD] : []),
    ...(scene.fate.kind === 'deleting' ? [BREATH_PERIOD] : []),
  ])

export const orbEnd = (scene: OrbScene): number => {
  const finale = orbFinale(scene)
  return Math.max(
    SCAN_DRAW_MS,
    NODE_MS,
    scene.spare ? SPARE_DELAY + NODE_MS : 0,
    workEnd(scene.work),
    fateEnd(scene.fate),
    finale === undefined ? 0 : finale + FINALE_MS + FINALE_GAP
  )
}

const landing = (canvas: Canvas, at: Point, landed: number, rgb: Rgb): void => {
  if (landed < 0) return
  const H = canvas.height
  const r = easeOut(progress(landed, 0, RING_MS))
  if (r < 1) ring(canvas, at[0], at[1], mix(0.12, 0.3, r) * H, 0.045 * H, rgb, 0.85 * (1 - r))
  circle(canvas, at[0], at[1], 0.13 * H * spring(landed, 0.7, SLIDE_MS), rgb, 1)
}

const drawOrbWork = (canvas: Canvas, scene: OrbScene, path: readonly Point[], t: number): void => {
  const H = canvas.height
  const width = 0.065 * H
  const head = path[0] as Point
  const merge = path[path.length - 1] as Point
  const { work } = scene
  switch (work.kind) {
    case 'returning': {
      polyline(canvas, path, width, PALETTE.blue, 1)
      const [px, py] = pointAt(path, Math.max(0, (t - work.since) % PULSE_PERIOD) / PULSE_PERIOD)
      circle(canvas, px, py, 0.13 * H, PALETTE.white, 0.18)
      circle(canvas, px, py, 0.065 * H, PALETTE.white, 0.95)
      return
    }
    case 'failed': {
      const dx = shake(t - work.at, 0.07 * H)
      polyline(
        canvas,
        path.map((point): Point => [point[0] + dx, point[1]]),
        width,
        PALETTE.red,
        1
      )
      return
    }
    case 'unchanged':
      polyline(
        canvas,
        subPath(path, 0, 1 - easeOut(progress(t - work.at, 0, RETRACT_MS))),
        width,
        PALETTE.blue,
        1
      )
      return
    case 'returned': {
      const k = easeInOut(progress(t - work.at, 0, SLIDE_MS))
      if (k < 1) {
        polyline(canvas, subPath(path, k, 1), width, PALETTE.blue, 1)
        const [px, py] = pointAt(path, k)
        circle(canvas, px, py, 0.12 * H, PALETTE.blue, 1)
      }
      landing(canvas, merge, t - work.at - SLIDE_MS, PALETTE.green)
      return
    }
    case 'diverged': {
      const k = easeInOut(progress(t - work.at, 0, SLIDE_MS))
      const parallel: readonly Point[] = [head, [merge[0], head[1]]]
      if (k < 1) polyline(canvas, path, width, PALETTE.blue, 1 - k)
      polyline(canvas, subPath(parallel, 0, k), width, PALETTE.yellow, 1)
      if (k < 1) {
        const [px, py] = pointAt(parallel, k)
        circle(canvas, px, py, 0.12 * H, PALETTE.yellow, 1)
      }
      landing(canvas, parallel[1] as Point, t - work.at - SLIDE_MS, PALETTE.yellow)
    }
  }
}

const orbFailedAt = (scene: OrbScene): number | undefined => {
  if (scene.work.kind === 'failed') return scene.work.at
  if (scene.fate.kind === 'undeleted') return scene.fate.at
  return undefined
}

const drawOrbNode = (canvas: Canvas, scene: OrbScene, head: Point, t: number): void => {
  const H = canvas.height
  const { fate } = scene
  const failedAt = orbFailedAt(scene)
  const rgb = failedAt === undefined ? PALETTE.blue : PALETTE.red
  const x = head[0] + (failedAt === undefined ? 0 : shake(t - failedAt, 0.07 * H))
  const grown = spring(t, 0.7, NODE_MS)
  switch (fate.kind) {
    case 'deleting': {
      const breath = 0.5 + 0.5 * Math.cos((2 * Math.PI * (t - fate.since)) / BREATH_PERIOD)
      circle(canvas, x, head[1], 0.15 * H * grown, rgb, mix(0.35, 1, breath))
      return
    }
    case 'deleted': {
      const k = easeOut(progress(t - fate.at, 0, VANISH_MS))
      if (k < 1) circle(canvas, x, head[1], 0.15 * H * mix(1, 0.9, k), rgb, 1 - k)
      const r = easeOut(progress(t - fate.at, 0, RING_MS))
      if (r < 1) ring(canvas, x, head[1], mix(0.15, 0.32, r) * H, 0.035 * H, rgb, 0.5 * (1 - r))
      return
    }
    case 'present':
    case 'undeleted':
      ring(canvas, x, head[1], 0.21 * H * grown, 0.035 * H, rgb, 0.35)
      circle(canvas, x, head[1], 0.15 * H * grown, rgb, 1)
  }
}

export const drawOrb = (canvas: Canvas, scene: OrbScene, t: number): void => {
  const H = canvas.height
  const L = layout(H, ORB_SHAPE)
  const path = L.branches[0] as readonly Point[]
  const head = path[0] as Point
  const merge = path[path.length - 1] as Point
  mainLine(canvas, L, scanReach(L, t), L.lineEnd, PALETTE.gray, 0.55)
  const finale = orbFinale(scene)
  if (finale !== undefined && t >= finale) {
    const f = easeInOut(progress(t, finale, FINALE_MS))
    mainLine(canvas, L, mix(L.left, L.lineEnd, f), L.lineEnd, PALETTE.green, 0.9)
  }
  if (scene.spare && t >= SPARE_DELAY)
    ring(
      canvas,
      merge[0] + 0.6 * H,
      head[1],
      0.11 * H * spring(t - SPARE_DELAY, 0.7, NODE_MS),
      0.04 * H,
      PALETTE.blue,
      0.6
    )
  drawOrbWork(canvas, scene, path, t)
  drawOrbNode(canvas, scene, head, t)
}

const GROW_MS = 340
const READY_MS = 200

const orbitGone = (scene: OrbStartScene): number | undefined =>
  scene.upload ?? (scene.launch.kind === 'pending' ? undefined : scene.launch.at)

const launchEnd = (launch: OrbLaunch): number => {
  switch (launch.kind) {
    case 'pending':
      return 0
    case 'ready':
      return launch.at + READY_MS
    case 'failed':
      return launch.at + FAILED_TAIL
    case 'cancelled':
      return launch.at
  }
}

export const orbStartEnd = (scene: OrbStartScene): number => {
  const gone = orbitGone(scene)
  const { arrival } = scene
  return Math.max(
    SCAN_DRAW_MS,
    gone === undefined ? 0 : gone + DOCK_MS,
    scene.upload === undefined ? 0 : scene.upload + GROW_MS,
    arrival.kind === 'active' || arrival.kind === 'reserved'
      ? arrival.at + Math.max(RING_MS, NODE_MS)
      : 0,
    launchEnd(scene.launch),
    fateEnd(scene.fate)
  )
}

export const orbStartPeriod = (scene: OrbStartScene): number | undefined => {
  const { arrival, fate, launch } = scene
  const orbShown = arrival.kind !== 'awaited' && fate.kind !== 'deleted'
  return loopOf([
    ...(orbitGone(scene) === undefined ? [ORBIT_PERIOD] : []),
    ...(orbShown && (arrival.kind === 'building' || fate.kind === 'deleting')
      ? [START_BREATH_PERIOD]
      : []),
    ...(scene.upload !== undefined && launch.kind === 'pending' ? [PULSE_PERIOD] : []),
  ])
}

interface OrbitView {
  readonly scale: number
  readonly alpha: number
  readonly theta: number
  readonly failed: boolean
}

const orbitView = (scene: OrbStartScene, t: number): OrbitView | undefined => {
  const gone = orbitGone(scene)
  const dock = gone === undefined ? 0 : easeOut(progress(t, gone, DOCK_MS))
  if (dock >= 1) return undefined
  const appear = easeOut(progress(t, 0, ORBIT_IN_MS))
  return {
    scale: mix(0.6, 1, appear) * mix(1, 0.55, dock),
    alpha: appear * (1 - dock),
    theta: (2 * Math.PI * Math.min(t, gone ?? t)) / ORBIT_PERIOD,
    failed: scene.launch.kind === 'failed',
  }
}

const orbitPoint = (center: Point, H: number, scale: number, theta: number): Point => {
  const x = -0.3 * H * scale * Math.cos(theta)
  const y = 0.09 * H * scale * Math.sin(theta)
  const c = Math.cos(ORBIT_TILT)
  const s = Math.sin(ORBIT_TILT)
  return [center[0] + x * c - y * s, center[1] + x * s + y * c]
}

const drawOrbitHalf = (
  canvas: Canvas,
  center: Point,
  orbit: OrbitView,
  half: 'behind' | 'ahead'
): void => {
  const H = canvas.height
  const from = half === 'ahead' ? 0 : Math.PI
  const arc = Array.from({ length: 25 }, (_, i) =>
    orbitPoint(center, H, orbit.scale, from + (Math.PI * i) / 24)
  )
  polyline(canvas, arc, 0.03 * H, PALETTE.gray, 0.55 * orbit.alpha)
  if (Math.sin(orbit.theta) < 0 !== (half === 'behind')) return
  const [x, y] = orbitPoint(center, H, orbit.scale, orbit.theta)
  const rgb = orbit.failed ? PALETTE.red : PALETTE.white
  circle(canvas, x, y, 0.1 * H * orbit.scale, rgb, 0.18 * orbit.alpha)
  circle(canvas, x, y, 0.05 * H * orbit.scale, rgb, 0.95 * orbit.alpha)
}

const drawUpload = (
  canvas: Canvas,
  scene: OrbStartScene,
  path: readonly Point[],
  t: number
): void => {
  if (scene.upload === undefined) return
  const H = canvas.height
  const since = t - scene.upload
  const grown = easeOut(progress(since, 0, GROW_MS))
  const { launch } = scene
  if (launch.kind === 'failed') {
    const dx = shake(t - launch.at, 0.07 * H)
    polyline(
      canvas,
      subPath(path, 1 - grown, 1).map((point): Point => [point[0] + dx, point[1]]),
      0.065 * H,
      PALETTE.red,
      1
    )
    return
  }
  polyline(canvas, subPath(path, 1 - grown, 1), 0.065 * H, PALETTE.blue, 1)
  if (launch.kind !== 'pending' || since < GROW_MS) return
  const [px, py] = pointAt(path, 1 - ((since - GROW_MS) % PULSE_PERIOD) / PULSE_PERIOD)
  circle(canvas, px, py, 0.13 * H, PALETTE.white, 0.18)
  circle(canvas, px, py, 0.065 * H, PALETTE.white, 0.95)
}

const startFailedAt = (scene: OrbStartScene): number | undefined => {
  if (scene.launch.kind === 'failed') return scene.launch.at
  if (scene.fate.kind === 'undeleted') return scene.fate.at
  return undefined
}

const drawArrival = (canvas: Canvas, scene: OrbStartScene, head: Point, t: number): void => {
  const H = canvas.height
  const { arrival, launch, fate } = scene
  if (arrival.kind === 'awaited') return
  const failedAt = startFailedAt(scene)
  const rgb = failedAt === undefined ? PALETTE.blue : PALETTE.red
  const x = head[0] + (failedAt === undefined ? 0 : shake(t - failedAt, 0.07 * H))
  if (fate.kind === 'deleted') {
    const k = easeOut(progress(t - fate.at, 0, VANISH_MS))
    if (k < 1) circle(canvas, x, head[1], 0.15 * H * mix(1, 0.9, k), rgb, 1 - k)
    const r = easeOut(progress(t - fate.at, 0, RING_MS))
    if (r < 1) ring(canvas, x, head[1], mix(0.15, 0.32, r) * H, 0.035 * H, rgb, 0.5 * (1 - r))
    return
  }
  const shown =
    fate.kind === 'deleting'
      ? mix(0.35, 1, 0.5 + 0.5 * Math.cos((2 * Math.PI * (t - fate.since)) / START_BREATH_PERIOD))
      : 1
  switch (arrival.kind) {
    case 'reserved':
      ring(
        canvas,
        x,
        head[1],
        0.13 * H * spring(t - arrival.at, 0.7, 380),
        0.04 * H,
        rgb,
        0.9 * shown
      )
      return
    case 'building': {
      const breath = 0.5 - 0.5 * Math.cos((2 * Math.PI * (t - arrival.since)) / START_BREATH_PERIOD)
      ring(canvas, x, head[1], 0.13 * H, 0.04 * H, rgb, 0.9 * shown)
      circle(canvas, x, head[1], 0.13 * H, rgb, mix(0.15, 0.55, breath) * shown)
      return
    }
    case 'active': {
      const r = easeOut(progress(t - arrival.at, 0, RING_MS))
      if (r < 1)
        ring(canvas, x, head[1], mix(0.15, 0.32, r) * H, 0.035 * H, rgb, 0.5 * (1 - r) * shown)
      if (launch.kind === 'ready')
        ring(
          canvas,
          x,
          head[1],
          0.21 * H * spring(t - launch.at, 0.7, READY_MS),
          0.035 * H,
          rgb,
          0.35
        )
      circle(canvas, x, head[1], 0.15 * H * spring(t - arrival.at, 0.85, 380), rgb, shown)
    }
  }
}

export const drawOrbStart = (canvas: Canvas, scene: OrbStartScene, t: number): void => {
  const L = layout(canvas.height, ORB_SHAPE)
  const path = L.branches[0] as readonly Point[]
  const head = path[0] as Point
  mainLine(canvas, L, scanReach(L, t), L.lineEnd, PALETTE.gray, 0.55)
  drawUpload(canvas, scene, path, t)
  const orbit = orbitView(scene, t)
  if (orbit !== undefined) drawOrbitHalf(canvas, head, orbit, 'behind')
  drawArrival(canvas, scene, head, t)
  if (orbit !== undefined) drawOrbitHalf(canvas, head, orbit, 'ahead')
}

export const toRgba = (canvas: Canvas, target?: Buffer): Buffer => {
  const bytes = canvas.width * canvas.height * 4
  const out = target !== undefined && target.length === bytes ? target : Buffer.alloc(bytes)
  const pixels = canvas.width * canvas.height
  const { px } = canvas
  for (let i = 0; i < pixels; i += 1) {
    const o = i * 4
    const alpha = px[o + 3] ?? 0
    if (alpha > 0) {
      const invAlpha = 1 / alpha
      out[o] = Math.round(clamp01((px[o] ?? 0) * invAlpha) * 255)
      out[o + 1] = Math.round(clamp01((px[o + 1] ?? 0) * invAlpha) * 255)
      out[o + 2] = Math.round(clamp01((px[o + 2] ?? 0) * invAlpha) * 255)
      out[o + 3] = Math.round(alpha * 255)
    } else {
      out[o] = 0
      out[o + 1] = 0
      out[o + 2] = 0
      out[o + 3] = 0
    }
  }
  return out
}

const SYNC_BEGIN = '\x1b[?2026h'
const SYNC_END = '\x1b[?2026l'
const CHUNK = 4096

export interface KittyFrame {
  readonly rgba: Buffer
  readonly widthPx: number
  readonly heightPx: number
  readonly columns: number
  readonly id: number
  readonly previousId?: number
  readonly before: string
  readonly after: string
}

export const deleteImage = (id: number): string => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`

export const selectFrame = (id: number, frame: number): string =>
  `\x1b_Ga=a,i=${id},c=${frame},q=2\x1b\\`

export const encodeClipStep = (id: number, frame: number | undefined, label: string): string => {
  const body = `${frame === undefined ? '' : selectFrame(id, frame)}${label}`
  return body.length === 0 ? '' : `${SYNC_BEGIN}${body}${SYNC_END}`
}

const encodePayload = (pixels: Buffer): string =>
  deflateSync(pixels, { level: 1 }).toString('base64')

const transmitData = (first: string, rest: string, data: string): string => {
  let chunks = ''
  for (let i = 0; i < data.length; i += CHUNK) {
    const more = i + CHUNK < data.length ? 1 : 0
    chunks += `\x1b_G${i === 0 ? `${first},` : rest}m=${more};${data.slice(i, i + CHUNK)}\x1b\\`
  }
  return chunks
}

const transmit = (first: string, rest: string, pixels: Buffer): string =>
  transmitData(first, rest, encodePayload(pixels))

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const changedRect = (a: Buffer, b: Buffer, widthPx: number, heightPx: number): Rect => {
  let left = widthPx
  let top = heightPx
  let right = -1
  let bottom = -1
  const aligned = (a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0
  const wordsA = aligned ? new Uint32Array(a.buffer, a.byteOffset, widthPx * heightPx) : undefined
  const wordsB = aligned ? new Uint32Array(b.buffer, b.byteOffset, widthPx * heightPx) : undefined
  for (let y = 0; y < heightPx; y += 1) {
    const rowBytes = y * widthPx * 4
    if (a.compare(b, rowBytes, rowBytes + widthPx * 4, rowBytes, rowBytes + widthPx * 4) === 0)
      continue
    if (y < top) top = y
    bottom = y
    if (wordsA !== undefined && wordsB !== undefined) {
      const rowWords = y * widthPx
      for (let x = 0; x < widthPx; x += 1) {
        if (wordsA[rowWords + x] === wordsB[rowWords + x]) continue
        if (x < left) left = x
        if (x > right) right = x
      }
    } else {
      for (let x = 0; x < widthPx; x += 1) {
        if (a.readUInt32LE(rowBytes + x * 4) === b.readUInt32LE(rowBytes + x * 4)) continue
        if (x < left) left = x
        if (x > right) right = x
      }
    }
  }
  return right < 0
    ? { x: 0, y: 0, width: 1, height: 1 }
    : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
}

const cut = (rgba: Buffer, widthPx: number, rect: Rect): Buffer => {
  const out = Buffer.alloc(rect.width * rect.height * 4)
  for (let y = 0; y < rect.height; y += 1) {
    const from = ((rect.y + y) * widthPx + rect.x) * 4
    rgba.copy(out, y * rect.width * 4, from, from + rect.width * 4)
  }
  return out
}

export interface EncodedClipFrame {
  readonly index: number
  readonly rect?: Rect
  readonly data: string
}

export const encodeClipFrameData = (
  previous: Buffer | undefined,
  frame: Buffer,
  index: number,
  widthPx: number,
  heightPx: number
): EncodedClipFrame => {
  if (previous === undefined || index === 0) return { index: 0, data: encodePayload(frame) }
  const rect = changedRect(previous, frame, widthPx, heightPx)
  return { index, rect, data: encodePayload(cut(frame, widthPx, rect)) }
}

export interface KittyClip extends Omit<KittyFrame, 'rgba'> {
  readonly frames: readonly Buffer[]
}

export interface KittyEncodedClip extends Omit<KittyFrame, 'rgba'> {
  readonly frames: readonly EncodedClipFrame[]
}

export const assembleClip = (clip: KittyEncodedClip): string => {
  const { widthPx, heightPx, id } = clip
  let chunks = ''
  for (const frame of clip.frames) {
    if (frame.index === 0 || frame.rect === undefined) {
      chunks += transmitData(
        `a=T,f=32,o=z,s=${widthPx},v=${heightPx},i=${id},p=1,c=${clip.columns},r=${ROWS},C=1,q=2`,
        '',
        frame.data
      )
    } else {
      const { rect } = frame
      chunks += transmitData(
        `a=f,f=32,o=z,i=${id},c=${frame.index},x=${rect.x},y=${rect.y},s=${rect.width},v=${rect.height},X=1,q=2`,
        'a=f,',
        frame.data
      )
    }
  }
  const removal = clip.previousId === undefined ? '' : deleteImage(clip.previousId)
  return `${SYNC_BEGIN}${clip.before}${chunks}${removal}${clip.after}${SYNC_END}`
}

export const encodeClip = (clip: KittyClip): string =>
  assembleClip({
    ...clip,
    frames: clip.frames.map((frame, index) =>
      encodeClipFrameData(
        index === 0 ? undefined : clip.frames[index - 1],
        frame,
        index,
        clip.widthPx,
        clip.heightPx
      )
    ),
  })

export interface KittyFrameDelta {
  readonly previous: Buffer
  readonly rgba: Buffer
  readonly widthPx: number
  readonly heightPx: number
  readonly id: number
  readonly after: string
}

export const encodeFrameDelta = (delta: KittyFrameDelta): string => {
  const rect = changedRect(delta.previous, delta.rgba, delta.widthPx, delta.heightPx)
  const chunks = transmit(
    `a=f,f=32,o=z,i=${delta.id},r=1,x=${rect.x},y=${rect.y},s=${rect.width},v=${rect.height},X=1,q=2`,
    'a=f,',
    cut(delta.rgba, delta.widthPx, rect)
  )
  return `${SYNC_BEGIN}${chunks}${delta.after}${SYNC_END}`
}

export const encodeFrame = (frame: KittyFrame): string => {
  const chunks = transmit(
    `a=T,f=32,o=z,s=${frame.widthPx},v=${frame.heightPx},i=${frame.id},p=1,c=${frame.columns},r=${ROWS},C=1,q=2`,
    '',
    frame.rgba
  )
  const removal = frame.previousId === undefined ? '' : deleteImage(frame.previousId)
  return `${SYNC_BEGIN}${frame.before}${chunks}${removal}${frame.after}${SYNC_END}`
}
