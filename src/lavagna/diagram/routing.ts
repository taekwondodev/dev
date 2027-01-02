export interface Pt {
  readonly x: number
  readonly y: number
}

export interface Rect {
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
}

export const ZERO_P: Pt = { x: 0, y: 0 }
export const ZERO_R: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 }
export const emptyR = (r: Rect): boolean => r.x0 === 0 && r.y0 === 0 && r.x1 === 0 && r.y1 === 0
export const hitR = (a: Rect, b: Rect): boolean =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

export function segHits(a: Pt, b: Pt, r: Rect): boolean {
  let [t0, t1] = [0, 1]
  const [dx, dy] = [b.x - a.x, b.y - a.y]
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0
    if (p < 0) t0 = Math.max(t0, q / p)
    else t1 = Math.min(t1, q / p)
    return true
  }
  return (
    clip(-dx, a.x - r.x0) &&
    clip(dx, r.x1 - a.x) &&
    clip(-dy, a.y - r.y0) &&
    clip(dy, r.y1 - a.y) &&
    t0 < t1
  )
}

const rcx = (r: Rect): number => (r.x0 + r.x1) / 2
const rcy = (r: Rect): number => (r.y0 + r.y1) / 2

function pathHitsRect(pts: readonly Pt[], r: Rect): boolean {
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i]
    const p2 = pts[i + 1]
    if (p1 && p2 && segHits(p1, p2, r)) return true
  }
  return false
}

function pathHitsAnyNode(
  pts: readonly Pt[],
  nRects: readonly Rect[],
  skipA: number,
  skipB: number
): boolean {
  for (let v = 0; v < nRects.length; v++) {
    if (v === skipA || v === skipB) continue
    const r = nRects[v]
    if (r && pathHitsRect(pts, r)) return true
  }
  return false
}

export interface RouteFlowInput {
  readonly edgesR: readonly (readonly [number, number])[]
  readonly rev: readonly boolean[]
  readonly layer: readonly number[]
  readonly nRects: readonly Rect[]
  readonly elbls: readonly Pt[]
  readonly pairOff: number
  readonly labelClr: number
}

export function routeFlowEdges(input: RouteFlowInput): { paths: Pt[][]; labels: Rect[] } {
  const { edgesR, rev, layer, nRects, elbls, pairOff, labelClr } = input
  const n = nRects.length
  const paths: Pt[][] = []
  const lRects: Rect[] = []
  const seenPair = new Map<string, number>()
  const backInTotal = new Map<number, number>()
  const backOutTotal = new Map<number, number>()
  edgesR.forEach(([a, b], e) => {
    if (!rev[e]) return
    backInTotal.set(a, (backInTotal.get(a) ?? 0) + 1)
    backOutTotal.set(b, (backOutTotal.get(b) ?? 0) + 1)
  })
  const backInSeen = new Map<number, number>()
  const backOutSeen = new Map<number, number>()
  let returnLaneIdx = 0

  edgesR.forEach(([a, b], e) => {
    const key = `${a}:${b}`
    const j = seenPair.get(key) ?? 0
    seenPair.set(key, j + 1)
    const off = j * pairOff
    const ra = nRects[a] ?? ZERO_R
    const rb = nRects[b] ?? ZERO_R
    const la = layer[a] ?? 0
    const lb = layer[b] ?? 0
    let path: Pt[]
    if (rev[e]) {
      const inIdx = backInSeen.get(a) ?? 0
      backInSeen.set(a, inIdx + 1)
      const inTot = backInTotal.get(a) ?? 1
      const outIdx = backOutSeen.get(b) ?? 0
      backOutSeen.set(b, outIdx + 1)
      const outTot = backOutTotal.get(b) ?? 1
      const tx = a === b ? rcx(ra) - 10 : rcx(ra) + (inIdx - (inTot - 1) / 2) * 10
      const outX = a === b ? rcx(rb) + 10 : rcx(rb) + (outIdx - (outTot - 1) / 2) * 10
      const ty = ra.y1 + 3
      const spanLo = Math.min(la, lb)
      const spanHi = Math.max(la, lb)
      let maxBotSpan = Math.max(ra.y1, rb.y1)
      for (let v = 0; v < n; v++) {
        const lv = layer[v] ?? 0
        const rv = nRects[v]
        if (rv && lv >= spanLo && lv <= spanHi) maxBotSpan = Math.max(maxBotSpan, rv.y1)
      }
      const laneY = maxBotSpan + 16 + returnLaneIdx * 16
      returnLaneIdx += 1
      let blockedBelowB = false
      let maxRightInColB = rb.x1
      let blockedBelowA = false
      let minLeftInColA = ra.x0
      for (let v = 0; v < n; v++) {
        const lv = layer[v] ?? 0
        const rv = nRects[v]
        if (!rv) continue
        if (lv === lb) {
          maxRightInColB = Math.max(maxRightInColB, rv.x1)
          if (v !== b && rv.y0 > rb.y1) blockedBelowB = true
        }
        if (lv === la) {
          minLeftInColA = Math.min(minLeftInColA, rv.x0)
          if (v !== a && rv.y0 > ra.y1) blockedBelowA = true
        }
      }
      const rightOff = outIdx * 12
      const leftOff = inIdx * 12
      const clearRightX = maxRightInColB + 18 + rightOff
      const clearLeftX = minLeftInColA - 18 - leftOff
      path = []
      if (blockedBelowB) {
        path.push(
          { x: rb.x1 + 2, y: rcy(rb) },
          { x: clearRightX, y: rcy(rb) },
          { x: clearRightX, y: laneY }
        )
      } else {
        path.push({ x: outX, y: rb.y1 + 2 }, { x: outX, y: laneY })
      }
      if (blockedBelowA) {
        path.push(
          { x: clearLeftX, y: laneY },
          { x: clearLeftX, y: rcy(ra) },
          { x: ra.x0 - 3, y: rcy(ra) }
        )
      } else {
        path.push({ x: tx, y: laneY }, { x: tx, y: ty })
      }
    } else {
      const p: Pt = { x: ra.x1 + 2, y: rcy(ra) + off }
      const qPt: Pt = { x: rb.x0 - 3, y: rcy(rb) + off }
      const sameRow = Math.abs(p.y - qPt.y) < 1
      const midX = (p.x + qPt.x) / 2
      let bendX = midX
      if (lb === la + 1) {
        bendX = p.y < qPt.y ? Math.min(p.x + 18, midX) : Math.max(qPt.x - 18, midX)
      }
      const direct: Pt[] = sameRow
        ? [p, qPt]
        : [p, { x: bendX, y: p.y }, { x: bendX, y: qPt.y }, qPt]
      if (lb - la <= 1 || !pathHitsAnyNode(direct, nRects, a, b)) {
        path = direct
      } else {
        let maxBotSpan = Math.max(ra.y1, rb.y1)
        for (let v = 0; v < n; v++) {
          const lv = layer[v] ?? 0
          if (lv >= la && lv <= lb) maxBotSpan = Math.max(maxBotSpan, nRects[v]?.y1 ?? 0)
        }
        const laneY = maxBotSpan + 20 + returnLaneIdx * 16
        returnLaneIdx += 1
        const sx = rcx(ra) + off
        const tx = rcx(rb) + off
        path = [
          { x: sx, y: ra.y1 + 2 },
          { x: sx, y: laneY },
          { x: tx, y: laneY },
          { x: tx, y: rb.y1 + 3 },
        ]
      }
    }
    paths.push(path)
    const sz = elbls[e] ?? ZERO_P
    if (sz.x === 0) {
      lRects.push(ZERO_R)
      return
    }
    let bestP1 = path[0] ?? ZERO_P
    let bestP2 = path[1] ?? ZERO_P
    let bestHorizLen = -1
    let bestAnyLen = -1
    for (let i = 0; i < path.length - 1; i++) {
      const p1 = path[i] ?? ZERO_P
      const p2 = path[i + 1] ?? ZERO_P
      const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y)
      if (Math.abs(p1.y - p2.y) < 1 && segLen > bestHorizLen) {
        bestHorizLen = segLen
        bestP1 = p1
        bestP2 = p2
      } else if (bestHorizLen < 0 && segLen > bestAnyLen) {
        bestAnyLen = segLen
        bestP1 = p1
        bestP2 = p2
      }
    }
    const minX = Math.min(bestP1.x, bestP2.x)
    const maxX = Math.max(bestP1.x, bestP2.x)
    const mx = (bestP1.x + bestP2.x) / 2
    const my = (bestP1.y + bestP2.y) / 2
    const loBound = rev[e] ? minX + 8 : Math.max(minX + 6, ra.x1 + 6)
    const hiBound = rev[e] ? maxX - 8 : Math.min(maxX - 6, rb.x0 - 6)
    let x0 = mx - sz.x / 2
    if (hiBound - loBound >= sz.x) {
      x0 = Math.max(loBound, Math.min(mx - sz.x / 2, hiBound - sz.x))
    } else if (bestHorizLen >= sz.x + 16) {
      x0 = Math.max(minX + 8, Math.min(mx - sz.x / 2, maxX - 8 - sz.x))
    }
    const cand: Rect = { x0, y0: my - labelClr - sz.y, x1: x0 + sz.x, y1: my - labelClr }
    const collides =
      nRects.some(r => hitR(cand, r)) ||
      lRects.some(r => !emptyR(r) && hitR(cand, r)) ||
      paths.some((pt, o) => o !== e && pathHitsRect(pt, cand))
    lRects.push(
      collides ? { x0, y0: my + labelClr, x1: x0 + sz.x, y1: my + labelClr + sz.y } : cand
    )
  })
  return { paths, labels: lRects }
}
