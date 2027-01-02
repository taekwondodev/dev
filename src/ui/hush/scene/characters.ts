import type { Painter, Point, Rgb } from './paint.ts'

const TREAD: Rgb = [54, 49, 44]
const TREAD_FAR: Rgb = [40, 36, 33]
const TREAD_NOTCH: Rgb = [92, 85, 76]
const WHEEL: Rgb = [128, 121, 108]
const HUB: Rgb = [62, 58, 52]
const BODY: Rgb = [226, 170, 54]
const BODY_SHADE: Rgb = [178, 124, 38]
const BODY_EDGE: Rgb = [204, 146, 44]
const RUST: Rgb = [146, 88, 38]
const METAL: Rgb = [158, 156, 148]
const METAL_DARK: Rgb = [104, 102, 96]
const LENS: Rgb = [26, 30, 34]
const GLINT: Rgb = [245, 245, 235]
const BOOT: Rgb = [126, 82, 46]
const BOOT_DARK: Rgb = [84, 52, 30]
const SOIL: Rgb = [66, 44, 28]
const STEM: Rgb = [82, 156, 62]
const LEAF: Rgb = [128, 212, 80]
const SOLAR: Rgb = [70, 66, 58]

const EVE_WHITE: Rgb = [242, 244, 248]
const EVE_SHADE: Rgb = [190, 197, 208]
const VISOR: Rgb = [14, 16, 22]
const EVE_EYE: Rgb = [96, 214, 255]
const THRUSTER: Rgb = [130, 205, 255]
const THRUSTER_GLOW = 0.6

export const WALL_E_BOB_LENGTH = 14

const FAR_TREAD: readonly Point[] = [
  [-25, -3],
  [25, -3],
  [21, -23],
  [-21, -23],
]
const NEAR_TREAD: readonly Point[] = [
  [-28, 0],
  [28, 0],
  [23, -21],
  [-23, -21],
]
const WHEEL_XS = [-15, 0, 15] as const
const EVE_EYES = [
  [4.2, -71.6, 0.18],
  [10.4, -71.6, -0.18],
] as const
const ACCENT_ONLY = { accent: true } as const
const GLOW_THRUSTER = { alpha: 0.45 * THRUSTER_GLOW, soft: 11, accent: true } as const
const GLOW_EYE = { alpha: 0.5, soft: 2.5, accent: true } as const
const RUST_A = { alpha: 0.7 } as const
const RUST_B = { alpha: 0.6 } as const
const RUST_C = { alpha: 0.5 } as const
const EMPTY_OPTS = {} as const

const wrap = (v: number, span: number): number => ((v % span) + span) % span

export interface WallEPose {
  readonly x: number
  readonly y: number
  readonly s: number
  readonly facing?: number
  readonly squash?: number
  readonly travel?: number
}

export const drawWallE = (
  p: Painter,
  { x, y, s, facing = 1, squash = 1, travel = 0 }: WallEPose
): void => {
  const skipDeepInterior =
    p.style.flat === null && p.style.silhouette !== null && p.style.opacity >= 1 && squash > 0.35
  const skipTreadAndBodyInterior = skipDeepInterior || (p.style.flat !== null && squash > 0.35)
  p.save()
  p.translate(x, y)
  p.scale(s * facing * squash, s)

  p.poly(FAR_TREAD, TREAD_FAR, EMPTY_OPTS, 2)
  p.poly(NEAR_TREAD, TREAD, EMPTY_OPTS, 2)
  for (let k = 0; k < 9; k += 1) {
    const bottom = -26 + wrap(k * 6 - travel, 54)
    const top = -21 + wrap(k * 5 + travel, 44)
    p.rrect(bottom - 1.2, -2.6, bottom + 1.2, 0.4, 0.6, TREAD_NOTCH)
    p.rrect(top - 1.2, -22.6, top + 1.2, -20, 0.6, TREAD_NOTCH)
  }
  if (!skipTreadAndBodyInterior) {
    const spin = travel / 5.5
    const cs1 = Math.cos(spin) * 4
    const sn1 = Math.sin(spin) * 4
    const cs2 = -sn1
    const sn2 = cs1
    for (const wx of WHEEL_XS) {
      p.circle(wx, -9, 5.6, WHEEL)
      p.capsule(wx - cs1, -9 - sn1, wx + cs1, -9 + sn1, 0.8, HUB)
      p.capsule(wx - cs2, -9 - sn2, wx + cs2, -9 + sn2, 0.8, HUB)
      p.circle(wx, -9, 1.8, HUB)
    }
  }

  p.translate(0, Math.sin((2 * Math.PI * travel) / WALL_E_BOB_LENGTH) * 0.7)

  p.capsule(8, -46, 30, -50, 2.4, METAL_DARK)

  p.rrect(-21, -61, 21, -23, 2.5, BODY)
  p.rrect(-21, -63, 21, -58, 1.5, BODY_SHADE)
  p.rrect(-21, -29, 21, -23, 2, BODY_SHADE)
  p.rrect(14, -58, 21, -29, 1.5, BODY_EDGE)
  if (!skipTreadAndBodyInterior) {
    p.rrect(-15, -55, 4, -51, 1, SOLAR)
    p.circle(-12, -38, 2.4, RUST, RUST_A)
    p.circle(-4, -45, 1.4, RUST, RUST_B)
    p.circle(9, -34, 1.8, RUST, RUST_C)
  }

  p.capsule(5, -61, 8, -72, 2.6, METAL_DARK)
  p.rrect(-3, -88, 15, -72, 5.5, METAL_DARK)
  if (!skipDeepInterior) p.circle(10, -80, 4.4, LENS)
  p.rrect(7, -87, 27, -70.5, 6, METAL)
  if (!skipDeepInterior) p.circle(20, -78.6, 5.4, LENS)
  p.circle(22, -80.6, 1.5, GLINT, ACCENT_ONLY)
  p.rrect(8, -89.5, 25, -86.5, 1.4, METAL_DARK)

  p.rrect(29, -60, 39, -43, 1.8, BOOT)
  p.rrect(29, -49, 46, -43, 3, BOOT)
  p.rrect(29, -47, 46, -43, 2, BOOT_DARK)
  p.ellipse(34, -60, 5, 1.6, SOIL)
  p.capsule(34, -60, 34.6, -73, 1, STEM, ACCENT_ONLY)
  p.ellipse(29.6, -72, 5.2, 2.3, LEAF, ACCENT_ONLY, -0.55)
  p.ellipse(39.4, -75, 5.6, 2.4, LEAF, ACCENT_ONLY, 0.5)

  p.capsule(10, -43, 31, -47, 2.8, METAL)
  p.rrect(29, -51, 35, -44, 1.5, METAL)

  p.restore()
}

export interface EvePose {
  readonly x: number
  readonly y: number
  readonly s: number
  readonly facing?: number
  readonly squash?: number
  readonly lean?: number
}

export const drawEve = (
  p: Painter,
  { x, y, s, facing = 1, squash = 1, lean = 0.12 }: EvePose
): void => {
  const skipInner =
    p.style.flat === null && p.style.silhouette !== null && p.style.opacity >= 1 && squash > 0.35
  p.save()
  p.translate(x, y)
  p.scale(s * facing * squash, s)
  p.rotate(lean)

  p.circle(0, 2, 4, THRUSTER, GLOW_THRUSTER)
  p.ellipse(-8, -37, 4, 15, EVE_SHADE, EMPTY_OPTS, 0.38)
  p.egg(0, -31, 15.5, 30, EVE_SHADE)
  p.egg(2.6, -32, 12.8, 28, EVE_WHITE)
  p.ellipse(1.5, -72, 14, 10.5, EVE_SHADE)
  p.ellipse(3.2, -72.8, 12, 9.4, EVE_WHITE)
  p.ellipse(6.5, -71.5, 9.6, 6.8, VISOR)
  for (const [ex, ey, rot] of EVE_EYES) {
    p.ellipse(ex, ey, 2.8, 1.7, EVE_EYE, GLOW_EYE, rot)
    p.ellipse(ex, ey, 2.6, 1.6, EVE_EYE, ACCENT_ONLY, rot)
  }
  p.ellipse(-4, -36, 4.6, 16, EVE_SHADE, EMPTY_OPTS, 0.32)
  if (!skipInner) p.ellipse(-3.4, -37, 3.6, 14.6, EVE_WHITE, EMPTY_OPTS, 0.32)

  p.restore()
}
