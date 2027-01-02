import { WALL_E_BOB_LENGTH, drawEve, drawWallE } from './characters.ts'
import { type Canvas, Painter, type Rgb, clamp, hash, lerp, mix } from './paint.ts'

const LOVE: Rgb = [235, 111, 146]
const GOLD: Rgb = [246, 193, 119]
const ROSE: Rgb = [234, 154, 151]
const SHADOW: Rgb = [20, 18, 32]
const RIM = mix(GOLD, ROSE, 0.3)

export const BACKLIT_PERIOD_S = 20
const SUN_X = 0.68
const HORIZON = 0.93
const CHASE_GAP_S = 1.6
const EVE_BOBS = 7

export type BacklitActor = 'wall-e' | 'eve'
export const BACKLIT_ACTORS: readonly BacklitActor[] = ['wall-e', 'eve']

const HALF_WIDTH: Record<BacklitActor, number> = { 'wall-e': 49, eve: 29 }
const nearScale = (H: number): number => (0.8 * H) / 92

export const backlitSpriteWidth = (actor: BacklitActor, H: number): number =>
  2 * Math.ceil(HALF_WIDTH[actor] * nearScale(H))

interface Towers {
  readonly W: number
  readonly base: number
  readonly spacing: number
  readonly minH: number
  readonly maxH: number
  readonly color: Rgb
  readonly seed: number
}

const fillSoftCircleOnBg = (
  data: Uint8ClampedArray,
  W: number,
  maxY: number,
  cx: number,
  cy: number,
  radius: number,
  soft: number,
  alpha: number,
  bg: Rgb,
  color: Rgb
): void => {
  const maxR = radius + soft
  const maxRSq = maxR * maxR
  const rSq = radius * radius
  const invSoft = 1 / soft
  const [bgR, bgG, bgB] = bg
  const dR = color[0] - bgR
  const dG = color[1] - bgG
  const dB = color[2] - bgB
  const py0 = clamp(Math.floor(cy - maxR - 1.5), 0, maxY)
  const py1 = clamp(Math.ceil(cy + maxR + 1.5), 0, maxY)
  const px0 = clamp(Math.floor(cx - maxR - 1.5), 0, W)
  const px1 = clamp(Math.ceil(cx + maxR + 1.5), 0, W)
  for (let py = py0; py < py1; py += 1) {
    const dy = py + 0.5 - cy
    const dySq = dy * dy
    if (dySq >= maxRSq) continue
    const maxDx = Math.sqrt(maxRSq - dySq)
    const sx0 = Math.max(px0, Math.floor(cx - maxDx - 0.5))
    const sx1 = Math.min(px1, Math.ceil(cx + maxDx - 0.5))
    const inDx = dySq < rSq ? Math.sqrt(rSq - dySq) : -1
    const in0 = inDx >= 0 ? Math.max(sx0, Math.ceil(cx - inDx - 0.5)) : sx1
    const in1 = inDx >= 0 ? Math.min(sx1, Math.floor(cx + inDx - 0.5) + 1) : sx0
    let off = (py * W + sx0) * 3
    let dx = sx0 + 0.5 - cx
    const fullR = bgR + dR * alpha
    const fullG = bgG + dG * alpha
    const fullB = bgB + dB * alpha
    for (let px = sx0; px < sx1; px += 1, dx += 1, off += 3) {
      if (px >= in0 && px < in1) {
        data[off] = fullR
        data[off + 1] = fullG
        data[off + 2] = fullB
        continue
      }
      const dSq = dx * dx + dySq
      if (dSq >= maxRSq) continue
      const c = 1 - (Math.sqrt(dSq) - radius) * invSoft
      if (c <= 0) continue
      const k = c * c * alpha
      data[off] = bgR + dR * k
      data[off + 1] = bgG + dG * k
      data[off + 2] = bgB + dB * k
    }
  }
}

const fillSolidCircle = (
  data: Uint8ClampedArray,
  W: number,
  maxY: number,
  cx: number,
  cy: number,
  radius: number,
  color: Rgb
): void => {
  const maxR = radius + 0.5
  const maxRSq = maxR * maxR
  const minR = Math.max(0, radius - 0.5)
  const minRSq = minR * minR
  const [r, g, b] = color
  const py0 = clamp(Math.floor(cy - maxR - 1), 0, maxY)
  const py1 = clamp(Math.ceil(cy + maxR + 1), 0, maxY)
  const px0 = clamp(Math.floor(cx - maxR - 1), 0, W)
  const px1 = clamp(Math.ceil(cx + maxR + 1), 0, W)
  for (let py = py0; py < py1; py += 1) {
    const dy = py + 0.5 - cy
    const dySq = dy * dy
    if (dySq >= maxRSq) continue
    const maxDx = Math.sqrt(maxRSq - dySq)
    const sx0 = Math.max(px0, Math.floor(cx - maxDx - 0.5))
    const sx1 = Math.min(px1, Math.ceil(cx + maxDx - 0.5))
    const inDx = dySq < minRSq ? Math.sqrt(minRSq - dySq) : -1
    const in0 = inDx >= 0 ? Math.max(sx0, Math.ceil(cx - inDx - 0.5)) : sx1
    const in1 = inDx >= 0 ? Math.min(sx1, Math.floor(cx + inDx - 0.5) + 1) : sx0
    let off = (py * W + sx0) * 3
    let dx = sx0 + 0.5 - cx
    for (let px = sx0; px < sx1; px += 1, dx += 1, off += 3) {
      if (px >= in0 && px < in1) {
        data[off] = r
        data[off + 1] = g
        data[off + 2] = b
        continue
      }
      const dSq = dx * dx + dySq
      if (dSq >= maxRSq) continue
      const cover = 0.5 - (Math.sqrt(dSq) - radius)
      if (cover <= 0) continue
      if (cover >= 1) {
        data[off] = r
        data[off + 1] = g
        data[off + 2] = b
      } else {
        const dr = data[off] ?? 0
        const dg = data[off + 1] ?? 0
        const db = data[off + 2] ?? 0
        data[off] = dr + (r - dr) * cover
        data[off + 1] = dg + (g - dg) * cover
        data[off + 2] = db + (b - db) * cover
      }
    }
  }
}

const segDistSq = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  ex: number,
  ey: number,
  invLenSq: number
): number => {
  const wx = px - ax
  const wy = py - ay
  let h = (wx * ex + wy * ey) * invLenSq
  if (h < 0) h = 0
  else if (h > 1) h = 1
  const dx = wx - ex * h
  const dy = wy - ey * h
  return dx * dx + dy * dy
}

const fillTowers = (
  data: Uint8ClampedArray,
  W: number,
  horizonY: number,
  { base, spacing, minH, maxH, color, seed }: Omit<Towers, 'W'>
): void => {
  const [r, g, b] = color
  const last = Math.ceil(W / spacing) + 1
  const bottom = base + 2
  for (let index = -1; index <= last; index += 1) {
    if (hash(seed + index * 3.1) < 0.12) continue
    const width = spacing * lerp(0.45, 0.95, hash(seed + index * 5.7))
    const xL = index * spacing + spacing * 0.3 * hash(seed + index * 1.3)
    const xR = xL + width
    const xM = xL + width * 0.5
    const h = lerp(minH, maxH, hash(seed + index * 7.9))
    const tilt = (hash(seed + index * 2.2) - 0.5) * width * 0.25
    const yR = base - h + tilt
    const yM = base - h - width * 0.06
    const yL = base - h - tilt

    const py0 = clamp(Math.floor(Math.min(yL, yM, yR) - 1), 0, horizonY)
    const py1 = clamp(horizonY, 0, horizonY)
    const px0 = clamp(Math.floor(xL - 1), 0, W)
    const px1 = clamp(Math.ceil(xR + 1), 0, W)
    if (px0 >= px1 || py0 >= py1) continue

    const lex = xM - xL
    const ley = yM - yL
    const lInvLenSq = 1 / (lex * lex + ley * ley || 1)
    const rex = xR - xM
    const rey = yR - yM
    const rInvLenSq = 1 / (rex * rex + rey * rey || 1)
    const leftSlope = ley / lex
    const rightSlope = rey / rex

    const wallIn0 = Math.max(px0, Math.ceil(xL))
    const wallIn1 = Math.min(px1, Math.floor(xR))
    const solidTop = Math.ceil(Math.max(yL, yR) + 1)
    const roofBandTop = Math.min(py1, solidTop)

    for (let py = py0; py < roofBandTop; py += 1) {
      const ly = py + 0.5
      let off = (py * W + px0) * 3
      for (let px = px0; px < px1; px += 1, off += 3) {
        const lx = px + 0.5
        const insideWalls = lx >= xL && lx <= xR && ly <= bottom
        const yRoof = lx <= xM ? yL + (lx - xL) * leftSlope : yM + (lx - xM) * rightSlope
        const inside = insideWalls && ly >= yRoof
        let dSq = segDistSq(lx, ly, xL, yL, lex, ley, lInvLenSq)
        const dR = segDistSq(lx, ly, xM, yM, rex, rey, rInvLenSq)
        if (dR < dSq) dSq = dR
        if (lx - xL < 1 && xL - lx < 1) {
          const dl = Math.abs(lx - xL)
          if (dl * dl < dSq && ly >= yL && ly <= bottom) dSq = dl * dl
        }
        if (lx - xR < 1 && xR - lx < 1) {
          const dr = Math.abs(lx - xR)
          if (dr * dr < dSq && ly >= yR && ly <= bottom) dSq = dr * dr
        }
        const dlCorner = (lx - xL) * (lx - xL) + (ly - yL) * (ly - yL)
        if (dlCorner < dSq) dSq = dlCorner
        const drCorner = (lx - xR) * (lx - xR) + (ly - yR) * (ly - yR)
        if (drCorner < dSq) dSq = drCorner
        const dist = inside ? -Math.sqrt(dSq) : Math.sqrt(dSq)
        const cover = 0.5 - dist
        if (cover <= 0) continue
        if (cover >= 1) {
          data[off] = r
          data[off + 1] = g
          data[off + 2] = b
        } else {
          const dr0 = data[off] ?? 0
          const dg0 = data[off + 1] ?? 0
          const db0 = data[off + 2] ?? 0
          data[off] = dr0 + (r - dr0) * cover
          data[off + 1] = dg0 + (g - dg0) * cover
          data[off + 2] = db0 + (b - db0) * cover
        }
      }
    }

    const leftWallSpanEnd = Math.min(px1, wallIn0)
    const rightWallSpanStart = Math.max(wallIn1, leftWallSpanEnd)
    for (let py = roofBandTop; py < py1; py += 1) {
      const row = py * W
      for (let px = px0; px < leftWallSpanEnd; px += 1) {
        const cover = 0.5 - (xL - (px + 0.5))
        if (cover <= 0) continue
        const off = (row + px) * 3
        if (cover >= 1) {
          data[off] = r
          data[off + 1] = g
          data[off + 2] = b
        } else {
          const dr0 = data[off] ?? 0
          const dg0 = data[off + 1] ?? 0
          const db0 = data[off + 2] ?? 0
          data[off] = dr0 + (r - dr0) * cover
          data[off + 1] = dg0 + (g - dg0) * cover
          data[off + 2] = db0 + (b - db0) * cover
        }
      }
      let off = (row + wallIn0) * 3
      for (let px = wallIn0; px < wallIn1; px += 1, off += 3) {
        data[off] = r
        data[off + 1] = g
        data[off + 2] = b
      }
      for (let px = rightWallSpanStart; px < px1; px += 1) {
        const cover = 0.5 - (px + 0.5 - xR)
        if (cover <= 0) continue
        const o2 = (row + px) * 3
        if (cover >= 1) {
          data[o2] = r
          data[o2 + 1] = g
          data[o2 + 2] = b
        } else {
          const dr0 = data[o2] ?? 0
          const dg0 = data[o2 + 1] ?? 0
          const db0 = data[o2 + 2] ?? 0
          data[o2] = dr0 + (r - dr0) * cover
          data[o2 + 1] = dg0 + (g - dg0) * cover
          data[o2 + 2] = db0 + (b - db0) * cover
        }
      }
    }
  }
}

export const paintBacklitBackdrop = (canvas: Canvas, bg: Rgb): void => {
  const { width: W, height: H, data } = canvas
  const horizon = HORIZON * H
  const horizonY = Math.min(H, Math.ceil(horizon))
  const sunX = W * SUN_X
  canvas.fillSolid(0, H, bg)
  fillSoftCircleOnBg(
    data,
    W,
    horizonY,
    sunX,
    horizon,
    H * 0.5,
    H * 1.1,
    0.35,
    bg,
    mix(bg, LOVE, 0.5)
  )
  fillSolidCircle(data, W, horizonY, sunX, horizon, H * 0.26, mix(GOLD, ROSE, 0.35))
  fillTowers(data, W, horizonY, {
    base: horizon,
    spacing: H * 0.75,
    minH: H * 0.08,
    maxH: H * 0.26,
    color: mix(bg, LOVE, 0.12),
    seed: 71,
  })
  canvas.fillSolid(horizon, H, bg)
  const line = Math.max(1, Math.round(H / 120))
  const glow = mix(GOLD, ROSE, 0.4)
  const [bgR, bgG, bgB] = bg
  const [glR, glG, glB] = glow
  const invSpan = 1 / (W * 0.22)
  for (let y = Math.round(horizon); y < Math.round(horizon) + line && y < H; y += 1) {
    let o = y * W * 3
    for (let x = 0; x < W; x += 1, o += 3) {
      const d = (x - sunX) * invSpan
      const t = 0.85 * Math.exp(-(d * d))
      data[o] = Math.round(bgR + (glR - bgR) * t)
      data[o + 1] = Math.round(bgG + (glG - bgG) * t)
      data[o + 2] = Math.round(bgB + (glB - bgB) * t)
    }
  }
}

interface Stance {
  readonly x: number
  readonly travel: number
  readonly facing: number
  readonly squash: number
}

const LEG_S = BACKLIT_PERIOD_S / 2
const PHASE_SCALE = Math.PI / LEG_S
const EVE_TIME_OFFSET = LEG_S * 0.15
const WALL_E_TIME_OFFSET = EVE_TIME_OFFSET - CHASE_GAP_S

const actorXAt = (time: number, margin: number, run: number): number => {
  const tt = ((time % BACKLIT_PERIOD_S) + BACKLIT_PERIOD_S) % BACKLIT_PERIOD_S
  return margin + run * (0.5 - 0.5 * Math.cos(PHASE_SCALE * tt))
}

const stanceAt = (
  time: number,
  margin: number,
  run: number,
  invSN: number,
  stride: number
): Stance => {
  const tt = ((time % BACKLIT_PERIOD_S) + BACKLIT_PERIOD_S) % BACKLIT_PERIOD_S
  const phase = PHASE_SCALE * tt
  const legs = Math.floor(tt / LEG_S)
  const x = margin + run * (0.5 - 0.5 * Math.cos(phase))
  const legStart = legs % 2 === 0 ? margin : margin + run
  const sin = Math.sin(phase)
  return {
    x,
    travel: (legs * run + Math.abs(x - legStart)) * invSN * stride,
    facing: sin >= 0 ? 1 : -1,
    squash: 0.14 + 0.86 * Math.abs(sin) ** 0.6,
  }
}

const stage = (
  t: number,
  W: number,
  H: number
): { readonly 'wall-e': Stance; readonly eve: Stance; readonly hop: number } => {
  const sN = nearScale(H)
  const invSN = 1 / sN
  const margin = backlitSpriteWidth('wall-e', H) / 2
  const run = Math.max(0, W - 2 * margin)
  const lap = 2 * run * invSN
  const stride =
    lap > 0 ? (Math.max(1, Math.round(lap / WALL_E_BOB_LENGTH)) * WALL_E_BOB_LENGTH) / lap : 1
  const eve = stanceAt(t + EVE_TIME_OFFSET, margin, run, invSN, stride)
  const wall = stanceAt(t + WALL_E_TIME_OFFSET, margin, run, invSN, stride)
  const apart = (eve.x - wall.x) / (46 * sN)
  const meet = eve.facing === wall.facing ? 0 : Math.exp(-apart * apart)
  return { 'wall-e': wall, eve, hop: 34 * meet }
}

export const backlitActorPositions = (
  t: number,
  W: number,
  H: number,
  out?: Record<BacklitActor, number>
): Record<BacklitActor, number> => {
  const margin = backlitSpriteWidth('wall-e', H) / 2
  const run = Math.max(0, W - 2 * margin)
  const wallX = actorXAt(t + WALL_E_TIME_OFFSET, margin, run)
  const eveX = actorXAt(t + EVE_TIME_OFFSET, margin, run)
  if (out !== undefined) {
    out['wall-e'] = wallX
    out.eve = eveX
    return out
  }
  return { 'wall-e': wallX, eve: eveX }
}

export const backlitActorX = (actor: BacklitActor, t: number, W: number, H: number): number => {
  const margin = backlitSpriteWidth('wall-e', H) / 2
  const run = Math.max(0, W - 2 * margin)
  return actorXAt(t + (actor === 'eve' ? EVE_TIME_OFFSET : WALL_E_TIME_OFFSET), margin, run)
}

export const paintBacklitActor = (
  sprite: Canvas,
  actor: BacklitActor,
  t: number,
  W: number,
  H: number
): void => {
  const p = new Painter(sprite)
  const sN = nearScale(H)
  const groundY = HORIZON * H
  const sunX = W * SUN_X
  const { [actor]: who, hop } = stage(t, W, H)
  const x = sprite.width / 2
  const r = Math.max(1, H / 110)
  const near = Math.exp(-(((who.x - sunX) / (W * 0.45)) ** 2))
  const rimDx = (Math.sign(sunX - who.x) || 1) * r
  const rimDy = -r * 0.6
  const eveY =
    actor === 'eve'
      ? groundY - (16 + 3 * Math.sin((2 * Math.PI * EVE_BOBS * t) / BACKLIT_PERIOD_S) + hop) * sN
      : 0
  const eveLean = actor === 'eve' ? 0.14 * who.squash - hop * 0.004 * who.facing : 0

  for (let pass = 0; pass < 2; pass += 1) {
    p.save()
    let dx = 0
    let dy = 0
    if (pass === 0) {
      p.style.flat = RIM
      p.style.opacity = 0.35 + 0.65 * near
      dx = rimDx
      dy = rimDy
    } else {
      p.style.silhouette = SHADOW
    }
    if (actor === 'wall-e') {
      drawWallE(p, {
        x: x + dx,
        y: groundY + dy,
        s: sN,
        facing: who.facing,
        squash: who.squash,
        travel: who.travel,
      })
    } else {
      drawEve(p, {
        x: x + dx,
        y: eveY + dy,
        s: sN,
        facing: who.facing,
        squash: who.squash,
        lean: eveLean,
      })
    }
    p.restore()
  }
}
