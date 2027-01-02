import { crc32, deflateSync } from 'node:zlib'

export type Rgb = readonly [number, number, number]
export type Point = readonly [number, number]

export interface FillOptions {
  readonly alpha?: number
  readonly soft?: number
  readonly accent?: boolean
}

export const clamp = (v: number, lo: number, hi: number): number => {
  if (v < lo) return lo
  if (v > hi) return hi
  return v
}

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

export const mix = (c1: Rgb, c2: Rgb, t: number): Rgb => [
  lerp(c1[0], c2[0], t),
  lerp(c1[1], c2[1], t),
  lerp(c1[2], c2[2], t),
]

export const hash = (n: number): number => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return s - Math.floor(s)
}

export interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const INV_ALPHA = new Float64Array(256)
for (let a = 1; a < 256; a += 1) INV_ALPHA[a] = 255 / a

const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
let pngRawScratch = Buffer.allocUnsafe(0)

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const PNG_IEND = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130])

const writePngChunk = (
  out: Buffer,
  offset: number,
  type0: number,
  type1: number,
  type2: number,
  type3: number,
  body: Buffer
): number => {
  const len = body.length
  out.writeUInt32BE(len, offset)
  out[offset + 4] = type0
  out[offset + 5] = type1
  out[offset + 6] = type2
  out[offset + 7] = type3
  body.copy(out, offset + 8)
  const crc = crc32(out.subarray(offset + 4, offset + 8 + len)) >>> 0
  out.writeUInt32BE(crc, offset + 8 + len)
  return offset + 12 + len
}

export class Canvas {
  readonly width: number
  readonly height: number
  readonly data: Uint8ClampedArray
  readonly alpha: Uint8ClampedArray | null
  private dirtyX0: number
  private dirtyY0: number
  private dirtyX1: number
  private dirtyY1: number

  constructor(width: number, height: number, transparent = false, backingData?: Uint8ClampedArray) {
    this.width = width
    this.height = height
    const needed = width * height * 3
    this.data =
      backingData !== undefined && backingData.length >= needed
        ? backingData.subarray(0, needed)
        : new Uint8ClampedArray(needed)
    this.alpha = transparent ? new Uint8ClampedArray(width * height) : null
    this.dirtyX0 = width
    this.dirtyY0 = height
    this.dirtyX1 = 0
    this.dirtyY1 = 0
  }

  markDirty(x0: number, y0: number, x1: number, y1: number): void {
    if (x0 < this.dirtyX0) this.dirtyX0 = x0
    if (y0 < this.dirtyY0) this.dirtyY0 = y0
    if (x1 > this.dirtyX1) this.dirtyX1 = x1
    if (y1 > this.dirtyY1) this.dirtyY1 = y1
  }

  clear(): void {
    const { width, height, data, alpha } = this
    if (this.dirtyX0 >= this.dirtyX1 || this.dirtyY0 >= this.dirtyY1) return
    data.fill(0)
    alpha?.fill(0)
    this.dirtyX0 = width
    this.dirtyY0 = height
    this.dirtyX1 = 0
    this.dirtyY1 = 0
  }

  coveredRect(): Rect | undefined {
    const { width, height, alpha, dirtyX0: x0, dirtyY0: y0, dirtyX1: x1, dirtyY1: y1 } = this
    if (alpha === null) return { x: 0, y: 0, width, height }
    if (x0 >= x1 || y0 >= y1) return undefined
    let left = x1
    let right = -1
    let top = y1
    let bottom = -1
    for (let y = y0; y < y1; y += 1) {
      const row = y * width
      let first = x0
      while (first < x1 && (alpha[row + first] ?? 0) === 0) first += 1
      if (first === x1) continue
      let last = x1 - 1
      while (last > first && (alpha[row + last] ?? 0) === 0) last -= 1
      if (first < left) left = first
      if (last > right) right = last
      if (top === y1) top = y
      bottom = y
    }
    return right < 0
      ? undefined
      : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
  }

  toRGBA({ x, y, width, height }: Rect, target?: Buffer): Buffer {
    const { data, alpha } = this
    const byteLength = width * height * 4
    const out =
      target !== undefined && target.length >= byteLength
        ? target.subarray(0, byteLength)
        : Buffer.allocUnsafe(byteLength)
    const canvasWidth = this.width
    if (IS_LE && (out.byteOffset & 3) === 0) {
      const out32 = new Uint32Array(out.buffer, out.byteOffset, width * height)
      if (alpha === null) {
        for (let row = 0; row < height; row += 1) {
          let from = ((y + row) * canvasWidth + x) * 3
          let to = row * width
          for (let col = 0; col < width; col += 1, from += 3, to += 1) {
            out32[to] =
              (data[from] |
                0 |
                ((data[from + 1] | 0) << 8) |
                ((data[from + 2] | 0) << 16) |
                0xff000000) >>>
              0
          }
        }
        return out
      }
      for (let row = 0; row < height; row += 1) {
        let from = (y + row) * canvasWidth + x
        let to = row * width
        for (let col = 0; col < width; col += 1, from += 1, to += 1) {
          const a = alpha[from] | 0
          if (a === 0) {
            out32[to] = 0
            continue
          }
          const f3 = from * 3
          if (a === 255) {
            out32[to] =
              (data[f3] |
                0 |
                ((data[f3 + 1] | 0) << 8) |
                ((data[f3 + 2] | 0) << 16) |
                0xff000000) >>>
              0
          } else {
            const scale = INV_ALPHA[a] ?? 0
            let r = ((data[f3] | 0) * scale + 0.5) | 0
            let g = ((data[f3 + 1] | 0) * scale + 0.5) | 0
            let b = ((data[f3 + 2] | 0) * scale + 0.5) | 0
            if (r > 255) r = 255
            if (g > 255) g = 255
            if (b > 255) b = 255
            out32[to] = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0
          }
        }
      }
      return out
    }
    for (let row = 0; row < height; row += 1) {
      let from = (y + row) * canvasWidth + x
      let to = row * width * 4
      for (let col = 0; col < width; col += 1, from += 1, to += 4) {
        const a = alpha === null ? 255 : alpha[from] | 0
        if (a === 0) {
          out[to] = 0
          out[to + 1] = 0
          out[to + 2] = 0
          out[to + 3] = 0
          continue
        }
        const f3 = from * 3
        if (a === 255) {
          out[to] = data[f3] | 0
          out[to + 1] = data[f3 + 1] | 0
          out[to + 2] = data[f3 + 2] | 0
          out[to + 3] = 255
        } else {
          const scale = INV_ALPHA[a] ?? 0
          const r = ((data[f3] | 0) * scale + 0.5) | 0
          const g = ((data[f3 + 1] | 0) * scale + 0.5) | 0
          const b = ((data[f3 + 2] | 0) * scale + 0.5) | 0
          out[to] = r > 255 ? 255 : r
          out[to + 1] = g > 255 ? 255 : g
          out[to + 2] = b > 255 ? 255 : b
          out[to + 3] = a
        }
      }
    }
    return out
  }

  fillSolid(y0: number, y1: number, color: Rgb): void {
    const top = clamp(Math.floor(y0), 0, this.height)
    const bottom = clamp(Math.ceil(y1), 0, this.height)
    if (top >= bottom) return
    const [r, g, b] = color
    const stride = this.width * 3
    let o = top * stride
    for (let x = 0; x < this.width; x += 1, o += 3) {
      this.data[o] = r
      this.data[o + 1] = g
      this.data[o + 2] = b
    }
    const firstRow = this.data.subarray(top * stride, (top + 1) * stride)
    for (let y = top + 1; y < bottom; y += 1) {
      this.data.set(firstRow, y * stride)
    }
    this.markDirty(0, top, this.width, bottom)
  }

  vgrad(y0: number, y1: number, stops: readonly (readonly [number, Rgb])[]): void {
    const top = clamp(Math.floor(y0), 0, this.height)
    const bottom = clamp(Math.ceil(y1), 0, this.height)
    if (top >= bottom) return
    for (let y = top; y < bottom; y += 1) {
      const t = (y - y0) / Math.max(1, y1 - y0)
      let index = 0
      while (index < stops.length - 2 && t > (stops[index + 1]?.[0] ?? 1)) index += 1
      const first = stops[index]
      const second = stops[index + 1]
      if (first === undefined || second === undefined) continue
      const [p0, c0] = first
      const [p1, c1] = second
      const [r, g, b] = mix(c0, c1, clamp((t - p0) / (p1 - p0 || 1), 0, 1))
      let o = y * this.width * 3
      for (let x = 0; x < this.width; x += 1, o += 3) {
        this.data[o] = r
        this.data[o + 1] = g
        this.data[o + 2] = b
      }
    }
    this.markDirty(0, top, this.width, bottom)
  }

  toPNG(level = 1): Buffer {
    const { width: w, height: h, data } = this
    const stride = w * 3
    const rawLen = (stride + 1) * h
    if (pngRawScratch.length < rawLen) pngRawScratch = Buffer.allocUnsafe(rawLen)
    const raw = pngRawScratch.subarray(0, rawLen)
    for (let y = 0; y < h; y += 1) {
      const row = y * stride
      const out = y * (stride + 1)
      raw[out] = 0
      raw.set(data.subarray(row, row + stride), out + 1)
    }
    const ihdr = Buffer.allocUnsafe(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr[8] = 8
    ihdr[9] = 2
    ihdr[10] = 0
    ihdr[11] = 0
    ihdr[12] = 0
    const idat = deflateSync(raw, { level })
    const png = Buffer.allocUnsafe(
      PNG_SIGNATURE.length + (12 + 13) + (12 + idat.length) + PNG_IEND.length
    )
    PNG_SIGNATURE.copy(png, 0)
    let offset = PNG_SIGNATURE.length
    offset = writePngChunk(png, offset, 73, 72, 68, 82, ihdr)
    offset = writePngChunk(png, offset, 73, 68, 65, 84, idat)
    PNG_IEND.copy(png, offset)
    return png
  }
}

export const sdCircle = (x: number, y: number, cx: number, cy: number, r: number): number => {
  const dx = x - cx
  const dy = y - cy
  return Math.sqrt(dx * dx + dy * dy) - r
}

export const sdEllipse = (x: number, y: number, rx: number, ry: number): number => {
  const x0 = x / rx
  const y0 = y / ry
  const k0 = Math.sqrt(x0 * x0 + y0 * y0)
  const x1 = x0 / rx
  const y1 = y0 / ry
  const k1 = Math.sqrt(x1 * x1 + y1 * y1)
  return k1 === 0 ? -Math.min(rx, ry) : (k0 * (k0 - 1)) / k1
}

export const DEFAULT_FILL: FillOptions = {}
export const POLY_SCRATCH_CAP = 8
export const polyVx = new Float64Array(POLY_SCRATCH_CAP)
export const polyVy = new Float64Array(POLY_SCRATCH_CAP)
export const polyVjY = new Float64Array(POLY_SCRATCH_CAP)
export const polyEx = new Float64Array(POLY_SCRATCH_CAP)
export const polyEy = new Float64Array(POLY_SCRATCH_CAP)
export const polyInvLenSq = new Float64Array(POLY_SCRATCH_CAP)
export const polyNx = new Float64Array(POLY_SCRATCH_CAP)
export const polyNy = new Float64Array(POLY_SCRATCH_CAP)
export const polyOff = new Float64Array(POLY_SCRATCH_CAP)

export const PREP = {
  px0: 0,
  px1: 0,
  py0: 0,
  py1: 0,
  scale: 0,
  soft: 0,
  softPx: 0,
  invSoftPx: 0,
  base: 0,
  r: 0,
  g: 0,
  bl: 0,
  aInv: 0,
  bInv: 0,
  cInv: 0,
  dInv: 0,
  e: 0,
  f: 0,
  width: 0,
  opaque: false,
}

export const fillBounds = (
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
  pad: number,
  width: number,
  height: number
): boolean => {
  const p0x = a * x0 + c * y0 + e
  const p1x = a * x1 + c * y0 + e
  const p2x = a * x0 + c * y1 + e
  const p3x = a * x1 + c * y1 + e
  let minX = p0x
  let maxX = p0x
  if (p1x < minX) minX = p1x
  if (p1x > maxX) maxX = p1x
  if (p2x < minX) minX = p2x
  if (p2x > maxX) maxX = p2x
  if (p3x < minX) minX = p3x
  if (p3x > maxX) maxX = p3x

  const p0y = b * x0 + d * y0 + f
  const p1y = b * x1 + d * y0 + f
  const p2y = b * x0 + d * y1 + f
  const p3y = b * x1 + d * y1 + f
  let minY = p0y
  let maxY = p0y
  if (p1y < minY) minY = p1y
  if (p1y > maxY) maxY = p1y
  if (p2y < minY) minY = p2y
  if (p2y > maxY) maxY = p2y
  if (p3y < minY) minY = p3y
  if (p3y > maxY) maxY = p3y

  const px0 = clamp(Math.floor(minX - pad), 0, width)
  const px1 = clamp(Math.ceil(maxX + pad), 0, width)
  const py0 = clamp(Math.floor(minY - pad), 0, height)
  const py1 = clamp(Math.ceil(maxY + pad), 0, height)
  if (px0 >= px1 || py0 >= py1) return false
  PREP.px0 = px0
  PREP.px1 = px1
  PREP.py0 = py0
  PREP.py1 = py1
  return true
}

export const writeSolid = (
  data: Uint8ClampedArray,
  coverage: Uint8ClampedArray | null,
  idx: number,
  off: number,
  r: number,
  g: number,
  bl: number
): void => {
  data[off] = r
  data[off + 1] = g
  data[off + 2] = bl
  if (coverage !== null) coverage[idx] = 255
}

export const blendPixel = (
  data: Uint8ClampedArray,
  coverage: Uint8ClampedArray | null,
  idx: number,
  off: number,
  r: number,
  g: number,
  bl: number,
  k: number
): void => {
  if (k >= 1) {
    writeSolid(data, coverage, idx, off, r, g, bl)
    return
  }
  const dr = data[off] ?? 0
  const dg = data[off + 1] ?? 0
  const db = data[off + 2] ?? 0
  data[off] = dr + (r - dr) * k
  data[off + 1] = dg + (g - dg) * k
  data[off + 2] = db + (bl - db) * k
  if (coverage !== null) {
    const dc = coverage[idx] ?? 0
    coverage[idx] = dc + (255 - dc) * k
  }
}

export const fillSpan = (
  data: Uint8ClampedArray,
  coverage: Uint8ClampedArray | null,
  row: number,
  x0: number,
  x1: number,
  r: number,
  g: number,
  bl: number,
  base: number,
  opaque: boolean
): void => {
  let idx = row + x0
  let off = idx * 3
  if (opaque) {
    for (let px = x0; px < x1; px += 1, idx += 1, off += 3)
      writeSolid(data, coverage, idx, off, r, g, bl)
  } else {
    for (let px = x0; px < x1; px += 1, idx += 1, off += 3)
      blendPixel(data, coverage, idx, off, r, g, bl, base)
  }
}

export const polySignedDist = (
  lx: number,
  ly: number,
  n: number,
  v0x: number,
  v0y: number,
  vx: Float64Array,
  vy: Float64Array,
  vjY: Float64Array,
  exArr: Float64Array,
  eyArr: Float64Array,
  invLenSqArr: Float64Array
): number => {
  const d0x = lx - v0x
  const d0y = ly - v0y
  let minDistSq = d0x * d0x + d0y * d0y
  let sign = 1
  for (let index = 0; index < n; index += 1) {
    const ex = exArr[index] ?? 0
    const ey = eyArr[index] ?? 0
    const wx = lx - (vx[index] ?? 0)
    const wy = ly - (vy[index] ?? 0)
    let h = (wx * ex + wy * ey) * (invLenSqArr[index] ?? 0)
    if (h < 0) h = 0
    else if (h > 1) h = 1
    const dx = wx - ex * h
    const dy = wy - ey * h
    const dSq = dx * dx + dy * dy
    if (dSq < minDistSq) minDistSq = dSq
    const c1 = ly >= (vy[index] ?? 0)
    const c2 = ly < (vjY[index] ?? 0)
    const c3 = ex * wy > ey * wx
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) sign = -sign
  }
  return sign * Math.sqrt(minDistSq)
}

export const quadSpans = { out0: 0, out1: 0, in0: 0, in1: 0 }

export const solveQuadSpans = (
  px0: number,
  px1: number,
  mid: number,
  minVal: number,
  invA: number,
  maxSq: number,
  innerSq: number
): boolean => {
  if (minVal >= maxSq) return false
  const outHw = Math.sqrt((maxSq - minVal) * invA)
  const out0 = clamp(px0 + Math.floor(mid - outHw - 1e-9), px0, px1)
  const out1 = clamp(px0 + Math.ceil(mid + outHw + 1e-9) + 1, out0, px1)
  if (out0 >= out1) return false
  let in0 = out1
  let in1 = out0
  if (innerSq > 0 && minVal <= innerSq) {
    const inHw = Math.sqrt((innerSq - minVal) * invA)
    in0 = clamp(px0 + Math.ceil(mid - inHw + 1e-9), out0, out1)
    in1 = clamp(px0 + Math.floor(mid + inHw - 1e-9) + 1, in0, out1)
  }
  quadSpans.out0 = out0
  quadSpans.out1 = out1
  quadSpans.in0 = in0
  quadSpans.in1 = in1
  return true
}

export const computeCover = (dist: number, softPx: number, invSoftPx: number): number => {
  if (softPx > 0) {
    const cover = dist <= 0 ? 1 : 1 - dist * invSoftPx
    return cover <= 0 ? 0 : cover * cover
  }
  const cover = 0.5 - dist
  if (cover <= 0) return 0
  return cover > 1 ? 1 : cover
}
