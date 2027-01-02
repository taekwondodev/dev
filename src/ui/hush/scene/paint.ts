import {
  type Canvas,
  DEFAULT_FILL,
  type FillOptions,
  POLY_SCRATCH_CAP,
  PREP,
  type Point,
  type Rgb,
  blendPixel,
  clamp,
  computeCover,
  fillBounds,
  fillSpan,
  polyEx,
  polyEy,
  polyInvLenSq,
  polyNx,
  polyNy,
  polyOff,
  polySignedDist,
  polyVjY,
  polyVx,
  polyVy,
  quadSpans,
  solveQuadSpans,
  writeSolid,
} from './paint-canvas.ts'

export { Canvas, clamp, hash, lerp, mix, sdCircle, sdEllipse } from './paint-canvas.ts'
export type { FillOptions, Point, Rect, Rgb } from './paint-canvas.ts'

type Matrix = [number, number, number, number, number, number]
type Sdf = (x: number, y: number) => number

interface Style {
  silhouette: Rgb | null
  flat: Rgb | null
  opacity: number
}

export class Painter {
  readonly c: Canvas
  style: Style = { silhouette: null, flat: null, opacity: 1 }
  private m: Matrix = [1, 0, 0, 1, 0, 0]
  private readonly stack: { m: Matrix; style: Style }[] = []

  constructor(canvas: Canvas) {
    this.c = canvas
  }

  save(): void {
    const { m, style: s } = this
    this.stack.push({
      m: [m[0], m[1], m[2], m[3], m[4], m[5]],
      style: { silhouette: s.silhouette, flat: s.flat, opacity: s.opacity },
    })
  }

  restore(): void {
    const saved = this.stack.pop()
    if (saved === undefined) return
    this.m = saved.m
    this.style = saved.style
  }

  translate(x: number, y: number): void {
    const { m } = this
    m[4] = m[0] * x + m[2] * y + m[4]
    m[5] = m[1] * x + m[3] * y + m[5]
  }

  scale(sx: number, sy = sx): void {
    const { m } = this
    m[0] *= sx
    m[1] *= sx
    m[2] *= sy
    m[3] *= sy
  }

  rotate(r: number): void {
    const cs = Math.cos(r)
    const sn = Math.sin(r)
    const { m } = this
    const [a, b, c, d] = m
    m[0] = a * cs + c * sn
    m[1] = b * cs + d * sn
    m[2] = c * cs - a * sn
    m[3] = d * cs - b * sn
  }

  private ink(color: Rgb, accent: boolean): Rgb {
    if (this.style.flat !== null) return this.style.flat
    return this.style.silhouette !== null && !accent ? this.style.silhouette : color
  }

  private prep(
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: Rgb,
    o: FillOptions
  ): boolean {
    const det = a * d - b * c
    if (det === 0) return false
    const base = (o.alpha ?? 1) * this.style.opacity
    if (base <= 0) return false
    const soft = o.soft ?? 0
    const scale = Math.sqrt(Math.abs(det))
    const softPx = soft * scale
    const { width, height, alpha: coverage } = this.c
    if (!fillBounds(a, b, c, d, e, f, x0, y0, x1, y1, softPx + 1.5, width, height)) return false
    this.c.markDirty(PREP.px0, PREP.py0, PREP.px1, PREP.py1)
    const [r, g, bl] = this.ink(color, o.accent ?? false)
    const invDet = 1 / det
    PREP.scale = scale
    PREP.soft = soft
    PREP.softPx = softPx
    PREP.invSoftPx = softPx > 0 ? 1 / softPx : 0
    PREP.base = base
    PREP.r = r
    PREP.g = g
    PREP.bl = bl
    PREP.aInv = a * invDet
    PREP.bInv = b * invDet
    PREP.cInv = c * invDet
    PREP.dInv = d * invDet
    PREP.e = e
    PREP.f = f
    PREP.width = width
    PREP.opaque = base >= 1 && coverage !== null
    return true
  }

  fill(
    sdf: Sdf,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: Rgb,
    o: FillOptions = DEFAULT_FILL
  ): void {
    const [a, b, c, d, e, f] = this.m
    if (!this.prep(a, b, c, d, e, f, x0, y0, x1, y1, color, o)) return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
    } = PREP
    const { data, alpha: coverage } = this.c
    const xStart = px0 + 0.5 - e
    const lxShift = dInv * xStart
    const lyShift = -bInv * xStart
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f
      let lx = -cInv * Y + lxShift
      let ly = aInv * Y + lyShift
      let idx = py * width + px0
      let off = idx * 3
      for (let px = px0; px < px1; px += 1, lx += dInv, ly -= bInv, idx += 1, off += 3) {
        const cover = computeCover(sdf(lx, ly) * scale, softPx, invSoftPx)
        if (cover <= 0) continue
        blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
      }
    }
  }

  private circleSpan(
    row: number,
    sx0: number,
    sx1: number,
    dx0: number,
    dy0: number,
    px0: number,
    dInv: number,
    bInv: number,
    maxLocalSq: number,
    radius: number,
    scale: number,
    softPx: number,
    invSoftPx: number,
    base: number,
    r: number,
    g: number,
    bl: number
  ): void {
    const { data, alpha: coverage } = this.c
    const step = sx0 - px0
    let dx = dx0 + step * dInv,
      dy = dy0 - step * bInv,
      idx = row + sx0,
      off = idx * 3
    for (let px = sx0; px < sx1; px += 1, dx += dInv, dy -= bInv, idx += 1, off += 3) {
      const dSq = dx * dx + dy * dy
      if (dSq >= maxLocalSq) continue
      const cover = computeCover((Math.sqrt(dSq) - radius) * scale, softPx, invSoftPx)
      if (cover > 0) blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
    }
  }

  circle(cx: number, cy: number, radius: number, color: Rgb, o: FillOptions = DEFAULT_FILL): void {
    const [a, b, c, d, e, f] = this.m
    if (!this.prep(a, b, c, d, e, f, cx - radius, cy - radius, cx + radius, cy + radius, color, o))
      return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      soft,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
      opaque,
    } = PREP
    const { data, alpha: coverage } = this.c
    const maxLocal = radius + (softPx > 0 ? soft : 0.5 / scale),
      maxLocalSq = maxLocal * maxLocal
    const innerLocal = radius - (softPx > 0 ? 0 : 0.5 / scale),
      innerLocalSq = innerLocal > 0 ? innerLocal * innerLocal : -1
    const xStart = px0 + 0.5 - e,
      lxShift = dInv * xStart - cx,
      lyShift = -bInv * xStart - cy
    const invA = 1 / (dInv * dInv + bInv * bInv)
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f,
        dx0 = -cInv * Y + lxShift,
        dy0 = aInv * Y + lyShift
      const halfB = dx0 * dInv - dy0 * bInv
      if (
        !solveQuadSpans(
          px0,
          px1,
          -halfB * invA,
          dx0 * dx0 + dy0 * dy0 - halfB * halfB * invA,
          invA,
          maxLocalSq,
          innerLocalSq
        )
      )
        continue
      const { out0, out1, in0, in1 } = quadSpans,
        row = py * width
      if (in0 < in1) {
        this.circleSpan(
          row,
          out0,
          in0,
          dx0,
          dy0,
          px0,
          dInv,
          bInv,
          maxLocalSq,
          radius,
          scale,
          softPx,
          invSoftPx,
          base,
          r,
          g,
          bl
        )
        fillSpan(data, coverage, row, in0, in1, r, g, bl, base, opaque)
        this.circleSpan(
          row,
          in1,
          out1,
          dx0,
          dy0,
          px0,
          dInv,
          bInv,
          maxLocalSq,
          radius,
          scale,
          softPx,
          invSoftPx,
          base,
          r,
          g,
          bl
        )
      } else {
        this.circleSpan(
          row,
          out0,
          out1,
          dx0,
          dy0,
          px0,
          dInv,
          bInv,
          maxLocalSq,
          radius,
          scale,
          softPx,
          invSoftPx,
          base,
          r,
          g,
          bl
        )
      }
    }
  }

  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    color: Rgb,
    o: FillOptions = DEFAULT_FILL,
    rot = 0
  ): void {
    const { m } = this
    let [a, b, c, d] = m
    const e = a * cx + c * cy + m[4]
    const f = b * cx + d * cy + m[5]
    if (rot !== 0) {
      const cs = Math.cos(rot)
      const sn = Math.sin(rot)
      const na = a * cs + c * sn
      const nb = b * cs + d * sn
      c = c * cs - a * sn
      d = d * cs - b * sn
      a = na
      b = nb
    }
    if (!this.prep(a, b, c, d, e, f, -rx, -ry, rx, ry, color, o)) return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      soft,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
      opaque,
    } = PREP
    const { data, alpha: coverage } = this.c
    const invRx = 1 / rx,
      invRy = 1 / ry,
      invRx4 = invRx ** 4,
      invRy4 = invRy ** 4
    const minR = rx < ry ? rx : ry,
      negMinR = -minR
    const maxK0 = 1 + (softPx > 0 ? soft : 0.5 / scale) / minR + 1e-9,
      maxK0Sq = maxK0 * maxK0
    const innerK0 = 1 - (softPx > 0 ? 0 : 0.5 / scale) / minR - 1e-9,
      innerK0Sq = innerK0 > 0 ? innerK0 * innerK0 : -1
    const xStart = px0 + 0.5 - e,
      lxShift = dInv * xStart,
      lyShift = -bInv * xStart
    const dux = dInv * invRx,
      duy = -bInv * invRy,
      invA = 1 / (dux * dux + duy * duy)
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f,
        lx0 = -cInv * Y + lxShift,
        ly0 = aInv * Y + lyShift
      const ux = lx0 * invRx,
        uy = ly0 * invRy,
        halfB = ux * dux + uy * duy
      if (
        !solveQuadSpans(
          px0,
          px1,
          -halfB * invA,
          ux * ux + uy * uy - halfB * halfB * invA,
          invA,
          maxK0Sq,
          innerK0Sq
        )
      )
        continue
      const { out0, out1, in0, in1 } = quadSpans,
        row = py * width
      if (in0 < in1) fillSpan(data, coverage, row, in0, in1, r, g, bl, base, opaque)
      const leftEnd = in0 < in1 ? in0 : out1
      for (let seg = 0; seg < 2; seg += 1) {
        if (seg === 1 && in0 >= in1) break
        const sx0 = seg === 0 ? out0 : in1,
          sx1 = seg === 0 ? leftEnd : out1
        let lx = lx0 + (sx0 - px0) * dInv,
          ly = ly0 - (sx0 - px0) * bInv,
          idx = row + sx0,
          off = idx * 3
        for (let px = sx0; px < sx1; px += 1, lx += dInv, ly -= bInv, idx += 1, off += 3) {
          const x0 = lx * invRx,
            y0 = ly * invRy,
            k0Sq = x0 * x0 + y0 * y0
          if (k0Sq >= maxK0Sq) continue
          const k1Sq = lx * lx * invRx4 + ly * ly * invRy4,
            k0 = Math.sqrt(k0Sq)
          const cover = computeCover(
            (k1Sq === 0 ? negMinR : (k0 * (k0 - 1)) / Math.sqrt(k1Sq)) * scale,
            softPx,
            invSoftPx
          )
          if (cover > 0) blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
        }
      }
    }
  }

  egg(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    color: Rgb,
    o: FillOptions = DEFAULT_FILL
  ): void {
    const [a, b, c, d, e, f] = this.m
    if (!this.prep(a, b, c, d, e, f, cx - rx, cy - ry, cx + rx, cy + ry, color, o)) return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      soft,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
      opaque,
    } = PREP
    const { data, alpha: coverage } = this.c
    const invRx = 1 / rx,
      invRy = 1 / ry,
      minR = rx < ry ? rx : ry,
      negMinR = -minR,
      minK = 0.5
    const maxK0 = 1 + (softPx > 0 ? soft : 0.5 / scale) / (minR * minK) + 1e-9,
      maxK0Sq = maxK0 * maxK0
    const innerK0 = 1 - (softPx > 0 ? 0 : 0.5 / scale) / (minR * minK) - 1e-9,
      innerK0Sq = innerK0 > 0 ? innerK0 * innerK0 : -1
    const xStart = px0 + 0.5 - e,
      lxShift = dInv * xStart - cx,
      lyShift = -bInv * xStart - cy
    const spanLen = px1 - px0 - 1,
      duy = -bInv * invRy,
      duySq = duy * duy
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f,
        dx0 = -cInv * Y + lxShift,
        dy0 = aInv * Y + lyShift,
        dyEnd = dy0 - spanLen * bInv
      const minDy = dy0 < dyEnd ? dy0 : dyEnd,
        maxDy = dy0 > dyEnd ? dy0 : dyEnd
      let out0 = px0,
        out1 = px1,
        in0 = px1,
        in1 = px0
      const row = py * width
      if (maxDy <= 0) {
        const dux = dInv * invRx,
          invA = 1 / (dux * dux + duySq),
          ux = dx0 * invRx,
          uy = dy0 * invRy,
          hb = ux * dux + uy * duy
        if (
          !solveQuadSpans(
            px0,
            px1,
            -hb * invA,
            ux * ux + uy * uy - hb * hb * invA,
            invA,
            maxK0Sq,
            innerK0Sq
          )
        )
          continue
        ;({ out0, out1, in0, in1 } = quadSpans)
      } else if (minDy > 0) {
        const kMin = 1 - 0.42 * (maxDy * invRy) ** 2,
          kMax = 1 - 0.42 * (minDy * invRy) ** 2
        if (kMin >= minK) {
          const iRxO = invRx / kMax,
            duxO = dInv * iRxO,
            invAO = 1 / (duxO * duxO + duySq),
            uxO = dx0 * iRxO,
            uy = dy0 * invRy,
            hbO = uxO * duxO + uy * duy
          if (
            !solveQuadSpans(
              px0,
              px1,
              -hbO * invAO,
              uxO * uxO + uy * uy - hbO * hbO * invAO,
              invAO,
              maxK0Sq,
              -1
            )
          )
            continue
          ;({ out0, out1 } = quadSpans)
          if (innerK0Sq > 0) {
            const iRxI = invRx / kMin,
              duxI = dInv * iRxI,
              invAI = 1 / (duxI * duxI + duySq),
              uxI = dx0 * iRxI,
              hbI = uxI * duxI + uy * duy
            if (
              solveQuadSpans(
                px0,
                px1,
                -hbI * invAI,
                uxI * uxI + uy * uy - hbI * hbI * invAI,
                invAI,
                maxK0Sq,
                innerK0Sq
              )
            ) {
              ;({ in0, in1 } = quadSpans)
            }
          }
        }
      }
      if (in0 < in1) fillSpan(data, coverage, row, in0, in1, r, g, bl, base, opaque)
      const leftEnd = in0 < in1 ? in0 : out1
      for (let seg = 0; seg < 2; seg += 1) {
        if (seg === 1 && in0 >= in1) break
        const sx0 = seg === 0 ? out0 : in1,
          sx1 = seg === 0 ? leftEnd : out1
        let dx = dx0 + (sx0 - px0) * dInv,
          dy = dy0 - (sx0 - px0) * bInv,
          idx = row + sx0,
          off = idx * 3
        for (let px = sx0; px < sx1; px += 1, dx += dInv, dy -= bInv, idx += 1, off += 3) {
          const y0 = dy * invRy,
            y0Sq = y0 * y0,
            k = dy > 0 ? 1 - 0.42 * y0Sq : 1
          if (k >= minK && y0Sq >= maxK0Sq) continue
          const x0 = (dx / k) * invRx,
            k0Sq = x0 * x0 + y0Sq
          if (k >= minK && k0Sq >= maxK0Sq) continue
          const k0 = Math.sqrt(k0Sq),
            x1 = x0 * invRx,
            y1 = y0 * invRy,
            k1 = Math.sqrt(x1 * x1 + y1 * y1)
          const cover = computeCover(
            (k1 === 0 ? negMinR : (k0 * (k0 - 1)) / k1) * (k < 1 ? k : 1) * scale,
            softPx,
            invSoftPx
          )
          if (cover > 0) blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
        }
      }
    }
  }

  rrect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
    color: Rgb,
    o: FillOptions = DEFAULT_FILL
  ): void {
    const [a, b, c, d, e, f] = this.m
    if (!this.prep(a, b, c, d, e, f, x0, y0, x1, y1, color, o)) return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
      opaque,
    } = PREP
    const { data, alpha: coverage } = this.c
    const cx = (x0 + x1) * 0.5
    const cy = (y0 + y1) * 0.5
    const hw = (x1 - x0) * 0.5
    const hh = (y1 - y0) * 0.5
    const cr = Math.min(radius, hw, hh)
    const bx = hw - cr
    const by = hh - cr
    const xStart = px0 + 0.5 - e

    if (b === 0 && c === 0 && softPx === 0) {
      const lxStart = dInv * xStart - cx
      const halfPx = 0.5 / scale
      const invDInv = 1 / dInv
      for (let py = py0; py < py1; py += 1) {
        const ady = Math.abs(aInv * (py + 0.5 - f) - cy)
        const qy = ady - by
        const oy = qy > 0 ? qy : 0
        const oySq = oy * oy
        const row = py * width
        let in0 = px1
        let in1 = px0
        if (ady <= hh - halfPx) {
          const innerHalfX = ady <= by ? hw - halfPx : bx
          if (innerHalfX > 0) {
            const f0 = (-innerHalfX - lxStart) * invDInv
            const f1 = (innerHalfX - lxStart) * invDInv
            const lo = dInv > 0 ? f0 : f1
            const hi = dInv > 0 ? f1 : f0
            in0 = clamp(px0 + Math.ceil(lo + 1e-9), px0, px1)
            in1 = clamp(px0 + Math.floor(hi - 1e-9) + 1, in0, px1)
          }
        }
        const leftEnd = in0 < in1 ? in0 : px1
        for (let seg = 0; seg < 2; seg += 1) {
          const sx0 = seg === 0 ? px0 : in1
          const sx1 = seg === 0 ? leftEnd : px1
          if (seg === 1 && in0 >= in1) break
          let dx = lxStart + (sx0 - px0) * dInv
          let idx = row + sx0
          let off = idx * 3
          for (let px = sx0; px < sx1; px += 1, dx += dInv, idx += 1, off += 3) {
            const qx = Math.abs(dx) - bx
            const ox = qx > 0 ? qx : 0
            let outside = 0
            if (ox > 0 || oy > 0) outside = oy === 0 ? ox : Math.sqrt(ox * ox + oySq)
            const rawDist = outside + Math.min(qx > qy ? qx : qy, 0) - cr
            const cover = 0.5 - rawDist * scale
            if (cover > 0)
              blendPixel(data, coverage, idx, off, r, g, bl, (cover > 1 ? 1 : cover) * base)
          }
        }
        if (in0 < in1) fillSpan(data, coverage, row, in0, in1, r, g, bl, base, opaque)
      }
      return
    }

    const lxShift = dInv * xStart - cx
    const lyShift = -bInv * xStart - cy
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f
      let dx = -cInv * Y + lxShift
      let dy = aInv * Y + lyShift
      let idx = py * width + px0
      let off = idx * 3
      for (let px = px0; px < px1; px += 1, dx += dInv, dy -= bInv, idx += 1, off += 3) {
        const qx = Math.abs(dx) - bx
        const qy = Math.abs(dy) - by
        const ox = qx > 0 ? qx : 0
        const oy = qy > 0 ? qy : 0
        const dist = (Math.sqrt(ox * ox + oy * oy) + Math.min(qx > qy ? qx : qy, 0) - cr) * scale
        const cover = computeCover(dist, softPx, invSoftPx)
        if (cover > 0) blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
      }
    }
  }

  capsule(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    radius: number,
    color: Rgb,
    o: FillOptions = DEFAULT_FILL
  ): void {
    const [a, b, c, d, e, f] = this.m
    const x0 = (ax < bx ? ax : bx) - radius
    const y0 = (ay < by ? ay : by) - radius
    const x1 = (ax > bx ? ax : bx) + radius
    const y1 = (ay > by ? ay : by) + radius
    if (!this.prep(a, b, c, d, e, f, x0, y0, x1, y1, color, o)) return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      soft,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
      opaque,
    } = PREP
    const { data, alpha: coverage } = this.c
    const ex = bx - ax
    const ey = by - ay
    const invLenSq = 1 / (ex * ex + ey * ey || 1)
    const maxLocal = radius + (softPx > 0 ? soft : 0.5 / scale)
    const maxLocalSq = maxLocal * maxLocal
    const innerLocal = radius - (softPx > 0 ? 0 : 0.5 / scale)
    const innerLocalSq = innerLocal > 0 ? innerLocal * innerLocal : -1
    const xStart = px0 + 0.5 - e
    const lxShift = dInv * xStart - ax
    const lyShift = -bInv * xStart - ay

    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f
      let pxx = -cInv * Y + lxShift
      let pyy = aInv * Y + lyShift
      let idx = py * width + px0
      let off = idx * 3
      for (let px = px0; px < px1; px += 1, pxx += dInv, pyy -= bInv, idx += 1, off += 3) {
        let h = (pxx * ex + pyy * ey) * invLenSq
        if (h < 0) h = 0
        else if (h > 1) h = 1
        const dx = pxx - ex * h
        const dy = pyy - ey * h
        const dSq = dx * dx + dy * dy
        if (dSq >= maxLocalSq) continue
        if (dSq <= innerLocalSq) {
          if (opaque) writeSolid(data, coverage, idx, off, r, g, bl)
          else blendPixel(data, coverage, idx, off, r, g, bl, base)
          continue
        }
        const cover = computeCover((Math.sqrt(dSq) - radius) * scale, softPx, invSoftPx)
        if (cover > 0) blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
      }
    }
  }

  poly(points: readonly Point[], color: Rgb, o: FillOptions = DEFAULT_FILL, round = 0): void {
    const n = points.length
    const first = points[0]
    if (n === 0 || first === undefined) return
    let minX = first[0]
    let maxX = minX
    let minY = first[1]
    let maxY = minY
    for (let index = 1; index < n; index += 1) {
      const point = points[index]
      if (point === undefined) continue
      const [px, py] = point
      if (px < minX) minX = px
      if (px > maxX) maxX = px
      if (py < minY) minY = py
      if (py > maxY) maxY = py
    }
    const [a, b, c, d, e, f] = this.m
    if (
      !this.prep(a, b, c, d, e, f, minX - round, minY - round, maxX + round, maxY + round, color, o)
    )
      return
    const {
      px0,
      px1,
      py0,
      py1,
      scale,
      softPx,
      invSoftPx,
      base,
      r,
      g,
      bl,
      aInv,
      bInv,
      cInv,
      dInv,
      width,
      opaque,
    } = PREP
    const { data, alpha: coverage } = this.c

    const vx = n <= POLY_SCRATCH_CAP ? polyVx : new Float64Array(n)
    const vy = n <= POLY_SCRATCH_CAP ? polyVy : new Float64Array(n)
    const vjY = n <= POLY_SCRATCH_CAP ? polyVjY : new Float64Array(n)
    const exArr = n <= POLY_SCRATCH_CAP ? polyEx : new Float64Array(n)
    const eyArr = n <= POLY_SCRATCH_CAP ? polyEy : new Float64Array(n)
    const invLenSqArr = n <= POLY_SCRATCH_CAP ? polyInvLenSq : new Float64Array(n)
    for (let index = 0, prev = n - 1; index < n; prev = index, index += 1) {
      const pi = points[index]
      const pj = points[prev]
      if (pi === undefined || pj === undefined) continue
      const [xi, yi] = pi
      const ex = pj[0] - xi
      const ey = pj[1] - yi
      vx[index] = xi
      vy[index] = yi
      vjY[index] = pj[1]
      exArr[index] = ex
      eyArr[index] = ey
      invLenSqArr[index] = 1 / (ex * ex + ey * ey)
    }

    const v0x = vx[0] ?? 0
    const v0y = vy[0] ?? 0
    const xStart = px0 + 0.5 - e
    const lxShift = dInv * xStart

    if (b === 0 && c === 0 && softPx === 0 && n >= 3) {
      let turnSign = 0,
        convex = true
      for (let i = 0; i < n; i += 1) {
        const next = (i + 1) % n
        const cross = (exArr[i] ?? 0) * (eyArr[next] ?? 0) - (eyArr[i] ?? 0) * (exArr[next] ?? 0)
        if (cross > 0) {
          if (turnSign < 0) {
            convex = false
            break
          }
          turnSign = 1
        } else if (cross < 0) {
          if (turnSign > 0) {
            convex = false
            break
          }
          turnSign = -1
        }
      }
      if (convex && turnSign !== 0) {
        const nxArr = n <= POLY_SCRATCH_CAP ? polyNx : new Float64Array(n)
        const nyArr = n <= POLY_SCRATCH_CAP ? polyNy : new Float64Array(n)
        const offArr = n <= POLY_SCRATCH_CAP ? polyOff : new Float64Array(n)
        for (let i = 0; i < n; i += 1) {
          const invLen = Math.sqrt(invLenSqArr[i] ?? 0)
          const nx = -turnSign * (eyArr[i] ?? 0) * invLen,
            ny = turnSign * (exArr[i] ?? 0) * invLen
          nxArr[i] = nx
          nyArr[i] = ny
          offArr[i] = nx * (vx[i] ?? 0) + ny * (vy[i] ?? 0)
        }
        const halfPx = 0.5 / scale,
          outMargin = halfPx + round + 1e-9
        const inMargin = (halfPx > round ? halfPx - round : 0) + 1e-9,
          maxT = px1 - px0 - 1
        for (let py = py0; py < py1; py += 1) {
          const ly = aInv * (py + 0.5 - f)
          let oMin = 0,
            oMax = maxT,
            iMin = 0,
            iMax = maxT,
            outEmpty = false
          for (let i = 0; i < n; i += 1) {
            const nx = nxArr[i] ?? 0,
              baseVal = nx * lxShift + (nyArr[i] ?? 0) * ly - (offArr[i] ?? 0),
              slope = nx * dInv
            if (slope === 0) {
              if (baseVal > outMargin) {
                outEmpty = true
                break
              }
              if (baseVal > -inMargin) iMin = iMax + 1
            } else {
              const invSlope = 1 / slope,
                tOut = (outMargin - baseVal) * invSlope,
                tIn = (-inMargin - baseVal) * invSlope
              if (slope > 0) {
                if (tOut < oMax) oMax = tOut
                if (tIn < iMax) iMax = tIn
              } else {
                if (tOut > oMin) oMin = tOut
                if (tIn > iMin) iMin = tIn
              }
            }
          }
          if (outEmpty || oMin > oMax) continue
          const out0 = clamp(px0 + Math.floor(oMin - 1e-9), px0, px1),
            out1 = clamp(px0 + Math.ceil(oMax + 1e-9) + 1, out0, px1)
          if (out0 >= out1) continue
          const in0 = iMin <= iMax ? clamp(px0 + Math.ceil(iMin + 1e-9), out0, out1) : out1
          const in1 = iMin <= iMax ? clamp(px0 + Math.floor(iMax - 1e-9) + 1, in0, out1) : out0
          const row = py * width,
            hasIn = in0 < in1
          if (hasIn) fillSpan(data, coverage, row, in0, in1, r, g, bl, base, opaque)
          const leftEnd = hasIn ? in0 : out1
          for (let seg = 0; seg < 2; seg += 1) {
            if (seg === 1 && !hasIn) break
            const sx0 = seg === 0 ? out0 : in1,
              sx1 = seg === 0 ? leftEnd : out1
            let lx = lxShift + (sx0 - px0) * dInv,
              idx = row + sx0,
              off = idx * 3
            for (let px = sx0; px < sx1; px += 1, lx += dInv, idx += 1, off += 3) {
              const d0x = lx - v0x,
                d0y = ly - v0y
              let minDistSq = d0x * d0x + d0y * d0y,
                sign = 1
              for (let j = 0; j < n; j += 1) {
                const ex = exArr[j] ?? 0,
                  ey = eyArr[j] ?? 0,
                  wx = lx - (vx[j] ?? 0),
                  wy = ly - (vy[j] ?? 0)
                let h = (wx * ex + wy * ey) * (invLenSqArr[j] ?? 0)
                if (h < 0) h = 0
                else if (h > 1) h = 1
                const dx = wx - ex * h,
                  dy = wy - ey * h,
                  dSq = dx * dx + dy * dy
                if (dSq < minDistSq) minDistSq = dSq
                const c1 = ly >= (vy[j] ?? 0),
                  c2 = ly < (vjY[j] ?? 0),
                  c3 = ex * wy > ey * wx
                if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) sign = -sign
              }
              const cover = 0.5 - (sign * Math.sqrt(minDistSq) - round) * scale
              if (cover > 0)
                blendPixel(data, coverage, idx, off, r, g, bl, (cover > 1 ? 1 : cover) * base)
            }
          }
        }
        return
      }
    }

    const lyShift = -bInv * xStart
    for (let py = py0; py < py1; py += 1) {
      const Y = py + 0.5 - f
      let lx = -cInv * Y + lxShift
      let ly = aInv * Y + lyShift
      let idx = py * width + px0
      let off = idx * 3
      for (let px = px0; px < px1; px += 1, lx += dInv, ly -= bInv, idx += 1, off += 3) {
        const dist = polySignedDist(lx, ly, n, v0x, v0y, vx, vy, vjY, exArr, eyArr, invLenSqArr)
        const cover = computeCover((dist - round) * scale, softPx, invSoftPx)
        if (cover > 0) blendPixel(data, coverage, idx, off, r, g, bl, cover * base)
      }
    }
  }
}
