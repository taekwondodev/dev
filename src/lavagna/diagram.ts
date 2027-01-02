import { escapeHtml } from './highlight.ts'

type Tone = 0 | 1 | 2 | 3
interface Elem {
  label: string
  tone: Tone
  badge: number
}
type Edge = Elem & { from: number; to: number; dashed: boolean }
type Group = Elem & { members: number[] }
type Step = Elem & { note: boolean; from: number; to: number; dashed: boolean }
interface Pt {
  readonly x: number
  readonly y: number
}
interface Rect {
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
}
interface Wrapped {
  readonly lines: readonly string[]
  readonly width: number
}
interface Geo {
  nodes: Rect[]
  paths: Pt[][]
  labels: Rect[]
  groups: Rect[]
}
interface Style {
  readonly size: number
  readonly weight: number
  readonly lead: number
}

const TONE_CLASS = ['dg-neutral', 'dg-change', 'dg-risk', 'dg-problem']
const [MARGIN, BADGE_R, BOX_PX, BOX_PY, BOX_MIN_W, ARROW_H, STEP_GAP] = [12, 8.5, 12, 8, 80, 8, 14]
const [LABEL_INSET, LABEL_CLR, GRP_PX, GRP_PY, GRP_TPAD, PAIR_OFF] = [20, 4, 12, 10, 6, 8]
const BADGE_SP = 4 + 2 * BADGE_R

const NAME_ST: Style = { size: 13, weight: 700, lead: 16 }
const TEXT_ST: Style = { size: 12, weight: 400, lead: 15 }
const NOTE_ST: Style = { size: 12, weight: 650, lead: 15 }
const ZERO_R: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 }
const ZERO_P: Pt = { x: 0, y: 0 }
const EMPTY_E: Elem = { label: '', tone: 0, badge: 0 }

const MARKER_RE = /(?:^|\s+)([!?+])([1-9][0-9]?)?$/
const GROUP_RE = /^group\s+([^:]+?)\s*:\s*(.*)$/
const ALIAS_RE = /^([^\s=]+)\s*=\s*(.+)$/
const SUBGRAPH_RE = /^subgraph\s+(.+)$/
const PIPE_RE = /^(.+?)\s*(-{2,}>|-\.+->|={2,}>|-{3,}|->)\s*\|([^|]*)\|\s*(.+)$/
const LBL_RE = /^(.+?)\s*(?:--\s+(.+?)\s+-->|-\.\s+(.+?)\s+\.->|==\s+(.+?)\s+==>)\s*(.+)$/
const BASIC_RE = /^(.+?)\s*(-{2,}>|-\.+->|={2,}>|->)\s*([^:]+?)(?:\s*:\s*(.*))?$/
const BASIC_MM_RE = /^(.+?)\s*(-{2,}>|-\.+->|={2,}>|->)\s*(.+)$/
const SEQ_PART_RE = /^(?:participant|actor)\s+(\S+)(?:\s+as\s+(.+))?$/i
const SEQ_MSG_RE = /^(.+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([^:]+?)(?:\s*:\s*(.*))?$/
const SEQ_NOTE_RE = /^note\s+(?:(?:over|right\s+of|left\s+of)\s+)?([^:]+?)\s*:\s*(.*)$/i

const zeros = (n: number): number[] => Array.from({ length: n }, () => 0)
const fmt = (v: number): string => String(Math.round(v * 100) / 100 || 0)
const emptyR = (r: Rect): boolean => r.x0 === 0 && r.y0 === 0 && r.x1 === 0 && r.y1 === 0
const [rw, rh] = [(r: Rect): number => r.x1 - r.x0, (r: Rect): number => r.y1 - r.y0]
const hitR = (a: Rect, b: Rect): boolean => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1
const swapR = (r: Rect): Rect => (emptyR(r) ? r : { x0: r.y0, y0: r.x0, x1: r.y1, y1: r.x1 })
const dash = (d: boolean): string => (d ? ' stroke-dasharray="5 4"' : '')
const tcls = (t: Tone): string => TONE_CLASS[t] ?? 'dg-neutral'
const unquote = (s: string): string => s.replace(/^(["'])(.*)\1$/, '$2')

function segHits(a: Pt, b: Pt, r: Rect): boolean {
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

const chEm = (ch: string): number => {
  if (ch === ' ') return 0.27
  if ("ijlI|!.,:;'`".includes(ch)) return 0.28
  if ('rtfk()[]{}'.includes(ch)) return 0.36
  if ('mwMW'.includes(ch)) return 0.86
  if (ch >= 'A' && ch <= 'Z') return 0.66
  return ch.charCodeAt(0) > 127 ? 0.9 : 0.54
}
const textW = (text: string, size: number, weight: number): number =>
  [...text].reduce((acc, ch) => acc + chEm(ch), 0) * size * (weight >= 650 ? 1.06 : 1)

function measure(e: Elem, maxW: number, s: Style): Wrapped {
  if (e.label === '') return { lines: [], width: 0 }
  const wOf = (t: string): number => textW(t, s.size, s.weight)
  const lines: string[] = []
  let cur = ''
  let best = 0
  let last = 0
  const flush = (): void => {
    lines.push(cur)
    last = wOf(cur)
    best = Math.max(best, last)
    cur = ''
  }
  for (const word of e.label.split(/\s+/).filter(Boolean)) {
    if (cur && wOf(`${cur} ${word}`) <= maxW) {
      cur = `${cur} ${word}`
      continue
    }
    if (cur) flush()
    if (wOf(word) <= maxW) {
      cur = word
      continue
    }
    for (const ch of word) {
      if (cur && wOf(cur + ch) > maxW) {
        flush()
        cur = ch
      } else cur += ch
    }
  }
  if (cur || lines.length === 0) flush()
  return { lines, width: e.badge > 0 ? Math.max(best, last + 2 * BADGE_SP) : best }
}

function cleanLbl(text: string): string {
  const s = [...text.replaceAll(/<br\s*\/?>|\\n/gi, ' ')]
    .map(c => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
    .join('')
  const chars = [...s.trim().replaceAll(/\s+/g, ' ')]
  return chars.length > 120 ? `${chars.slice(0, 119).join('')}…` : chars.join('')
}

function marker(text: string): { elem: Elem; rest: string } {
  const elem: Elem = { label: '', tone: 0, badge: 0 }
  const m = MARKER_RE.exec(text)
  if (!m) return { elem, rest: text.trim() }
  const tones: Record<string, Tone> = { '!': 3, '?': 2, '+': 1 }
  elem.tone = tones[m[1] ?? ''] ?? 0
  if (m[2] !== undefined) elem.badge = Number.parseInt(m[2], 10)
  return { elem, rest: text.slice(0, m.index).trim() }
}

const WRAPPERS = ['([', '[(', '((', '[[', '[', '(', '{'].map(
  (op, i) => [op, ['])', ')]', '))', ']]', ']', ')', '}'][i] ?? ''] as const
)
function parseNodeTok(raw: string): { id: string; label: string; elem: Elem } {
  let s = raw.trim()
  const ci = s.indexOf(':::')
  if (ci !== -1) s = s.slice(0, ci).trim()
  const out = marker(s)
  s = out.rest
  for (const [op, cl] of WRAPPERS) {
    const idx = s.indexOf(op)
    if (idx > 0 && s.endsWith(cl) && !/\s/.test(s.slice(0, idx).trim())) {
      const inner = marker(unquote(s.slice(idx + op.length, s.length - cl.length).trim()))
      out.elem.tone ||= inner.elem.tone
      out.elem.badge ||= inner.elem.badge
      return { id: s.slice(0, idx).trim(), label: cleanLbl(inner.rest), elem: out.elem }
    }
  }
  return { id: s, label: '', elem: out.elem }
}

function parseEdge(
  raw: string,
  mm: boolean
): { from: string; to: string; label: string; dashed: boolean } | undefined {
  let m = PIPE_RE.exec(raw)
  if (m)
    return {
      from: (m[1] ?? '').trim(),
      to: (m[4] ?? '').trim(),
      label: (m[3] ?? '').trim(),
      dashed: (m[2] ?? '').startsWith('-.') || (!mm && m[2] === '-->'),
    }
  m = LBL_RE.exec(raw)
  if (m)
    return {
      from: (m[1] ?? '').trim(),
      to: (m[5] ?? '').trim(),
      label: (m[2] || m[3] || m[4] || '').trim(),
      dashed: Boolean(m[3]),
    }
  if (mm) {
    m = BASIC_MM_RE.exec(raw)
    return m
      ? {
          from: (m[1] ?? '').trim(),
          to: (m[3] ?? '').trim(),
          label: '',
          dashed: (m[2] ?? '').startsWith('-.'),
        }
      : undefined
  }
  m = BASIC_RE.exec(raw)
  return m
    ? {
        from: (m[1] ?? '').trim(),
        to: (m[3] ?? '').trim(),
        label: (m[4] ?? '').trim(),
        dashed: (m[2] ?? '').startsWith('-.') || m[2] === '-->',
      }
    : undefined
}

function parseFlow(
  lines: readonly string[],
  mm: boolean,
  initTD: boolean
): { nodes: Elem[]; edges: Edge[]; groups: Group[]; td: boolean } | null {
  let td = initTD
  const nodes: Elem[] = []
  const edges: Edge[] = []
  const groups: Group[] = []
  const aliases = new Map<string, string>()
  const tones = new Map<string, Elem>()
  const nIdx = new Map<string, number>()
  const inGrp = new Map<number, number>()
  const expGrps: { elem: Elem; members: string[] }[] = []
  const sgStack: number[] = []
  let fail = false
  const addNode = (canonRaw: string, elem: Elem): number => {
    const canon = cleanLbl(canonRaw)
    if (canon === '') return -1
    if (elem.tone || elem.badge) tones.set(canon, elem)
    let idx = nIdx.get(canon)
    if (idx === undefined) {
      if (nodes.length >= 32) {
        fail = true
        return -1
      }
      const p = tones.get(canon)
      idx = nodes.length
      nodes.push({ label: canon, tone: p?.tone ?? 0, badge: p?.badge ?? 0 })
      nIdx.set(canon, idx)
    } else if (elem.tone || elem.badge) {
      const target = nodes[idx]
      if (target) {
        target.tone = elem.tone
        if (elem.badge > 0) target.badge = elem.badge
      }
    }
    const og = sgStack[0]
    const g = og === undefined ? undefined : groups[og]
    if (g && og !== undefined && !inGrp.has(idx)) {
      inGrp.set(idx, og)
      g.members.push(idx)
    }
    return idx
  }
  const ensure = (raw: string): number => {
    const { id, label, elem } = parseNodeTok(raw)
    if (id && label) aliases.set(id, label)
    return addNode(label || aliases.get(id) || id, elem)
  }
  for (const line of lines) {
    const raw = (line.endsWith(';') ? line.slice(0, -1) : line).trim()
    if (!raw) continue
    const low = raw.toLowerCase()
    if (/^(?:classdef|class|style|linkstyle|click)\s/.test(low)) continue
    if (/^(?:flowchart|graph|direction)\s/.test(low)) {
      const d = low.split(/\s+/)[1]
      if (d === 'td' || d === 'tb') td = true
      else if (d === 'lr') td = false
      continue
    }
    if (low === 'end') {
      sgStack.pop()
      continue
    }
    const sm = SUBGRAPH_RE.exec(raw)
    if (sm) {
      if (sgStack[0] !== undefined) {
        sgStack.push(sgStack[0])
        continue
      }
      const o = marker((sm[1] ?? '').trim())
      const tr = o.rest.trim()
      const op = tr.indexOf('[')
      const inn = marker(unquote(op !== -1 && tr.endsWith(']') ? tr.slice(op + 1, -1).trim() : tr))
      sgStack.push(
        groups.length < 8
          ? groups.push({
              label: cleanLbl(inn.rest) || 'Group',
              tone: o.elem.tone || inn.elem.tone,
              badge: o.elem.badge || inn.elem.badge,
              members: [],
            }) - 1
          : -1
      )
      continue
    }
    if (GROUP_RE.test(raw)) {
      const o = marker(raw)
      const gm = GROUP_RE.exec(o.rest)
      if (!gm) continue
      const nm = marker((gm[1] ?? '').trim())
      const elem: Elem = {
        label: cleanLbl(nm.rest),
        tone: o.elem.tone || nm.elem.tone,
        badge: o.elem.badge || nm.elem.badge,
      }
      expGrps.push({
        elem,
        members: (gm[2] ?? '')
          .split(',')
          .map(p => p.trim())
          .filter(Boolean),
      })
      continue
    }
    const edge = parseEdge(raw, mm)
    if (edge) {
      const er = marker(edge.label)
      let toRaw = edge.to
      if (!er.rest) {
        const tr = marker(toRaw)
        if (tr.elem.tone || tr.elem.badge) {
          er.elem.tone = tr.elem.tone
          er.elem.badge = tr.elem.badge
          toRaw = tr.rest
        }
      }
      const from = ensure(edge.from)
      const to = ensure(toRaw)
      if (from < 0 || to < 0 || from === to) continue
      if (edges.length >= 64) {
        fail = true
        break
      }
      const grp = { label: cleanLbl(er.rest), tone: er.elem.tone, badge: er.elem.badge }
      edges.push({ ...grp, from, to, dashed: edge.dashed })
      continue
    }
    const am = ALIAS_RE.exec(raw)
    if (am && !/[[\](){}]/.test(am[1] ?? '')) {
      const r = marker((am[2] ?? '').trim())
      const lbl = cleanLbl(r.rest)
      if (lbl) {
        aliases.set((am[1] ?? '').trim(), lbl)
        addNode(lbl, r.elem)
      }
      continue
    }
    ensure(raw)
  }
  for (const eg of expGrps) {
    if (groups.length >= 8) break
    const members: number[] = []
    for (const nm of eg.members) {
      const idx = nIdx.get(cleanLbl(aliases.get(nm) ?? nm))
      if (idx !== undefined && !inGrp.has(idx)) {
        inGrp.set(idx, groups.length)
        members.push(idx)
      }
    }
    if (members.length > 0) groups.push({ ...eg.elem, members })
  }
  const nonEmpty = groups.filter(g => g.members.length > 0)
  return fail || nodes.length === 0 ? null : { nodes, edges, groups: nonEmpty, td }
}

function parseSeq(
  initLines: readonly string[],
  mm: boolean
): { parts: Elem[]; steps: Step[] } | null {
  let lines = initLines
  if (lines.length > 60) return null
  const parts: Elem[] = []
  const steps: Step[] = []
  const aliases = new Map<string, number>()
  const addP = (idRaw: string, dispRaw: string, elem: Elem): number => {
    const id = idRaw.trim()
    const label = cleanLbl(dispRaw) || cleanLbl(id)
    const ex = aliases.get(id)
    if (ex !== undefined) return ex
    const bi = parts.findIndex(p => p.label === label)
    if (bi !== -1) {
      aliases.set(id, bi)
      return bi
    }
    if (parts.length >= 12) return -1
    const idx = parts.length
    parts.push({ label, tone: elem.tone, badge: elem.badge })
    aliases.set(id, idx)
    aliases.set(label, idx)
    return idx
  }
  const first = lines[0]
  if (!mm && first?.includes('|') && !SEQ_NOTE_RE.test(first) && !SEQ_MSG_RE.test(first)) {
    for (const seg of first.split('|')) {
      const r = marker(seg.trim())
      if (r.rest) addP(r.rest, r.rest, r.elem)
    }
    lines = lines.slice(1)
  }
  for (const line of lines) {
    const raw = (line.endsWith(';') ? line.slice(0, -1) : line).trim()
    const low = raw.toLowerCase()
    if (
      !raw ||
      low === 'autonumber' ||
      low === 'end' ||
      low === 'else' ||
      /^(?:activate|deactivate|loop|alt|opt|par|and|else|rect|critical)\s/.test(low)
    )
      continue
    const { elem, rest } = marker(raw)
    const pm = SEQ_PART_RE.exec(rest)
    if (pm) {
      const d = marker((pm[2] ?? '').trim())
      addP(pm[1] ?? '', d.rest, {
        label: '',
        tone: elem.tone || d.elem.tone,
        badge: elem.badge || d.elem.badge,
      })
      continue
    }
    const nm = SEQ_NOTE_RE.exec(rest)
    if (nm) {
      const tgt = (nm[1] ?? '').split(',')[0]?.trim() ?? ''
      const from = addP(tgt, tgt, EMPTY_E)
      const label = cleanLbl(nm[2] ?? '')
      if (from >= 0 && label)
        steps.push({
          label,
          tone: elem.tone,
          badge: elem.badge,
          note: true,
          from,
          to: from,
          dashed: false,
        })
      continue
    }
    const ms = SEQ_MSG_RE.exec(rest)
    if (ms) {
      const from = addP((ms[1] ?? '').trim(), (ms[1] ?? '').trim(), EMPTY_E)
      const toRaw = (ms[3] ?? '').replace(/^[+-]+/, '').trim()
      const to = addP(toRaw, toRaw, EMPTY_E)
      if (from < 0 || to < 0) continue
      steps.push({
        label: cleanLbl(ms[4] ?? ''),
        tone: elem.tone,
        badge: elem.badge,
        note: false,
        from,
        to,
        dashed: (ms[2] ?? '').startsWith('--'),
      })
      continue
    }
    return null
  }
  return steps.length === 0 ? null : { parts, steps }
}

class Canvas {
  readonly buf: string[] = []
  push(...s: string[]): void {
    this.buf.push(...s)
  }
  text(
    x: number,
    y: number,
    lines: readonly string[],
    s: Style,
    anchor: string,
    cls: string
  ): void {
    this.buf.push(
      `<text class="${cls}" x="${fmt(x)}" y="${fmt(y)}" font-size="${fmt(s.size)}" font-weight="${fmt(s.weight)}" text-anchor="${anchor}">`
    )
    if (lines.length === 1) this.buf.push(escapeHtml(lines[0] ?? ''))
    else
      lines.forEach((l, i) =>
        this.buf.push(`<tspan x="${fmt(x)}" y="${fmt(y + i * s.lead)}">${escapeHtml(l)}</tspan>`)
      )
    this.buf.push('</text>')
  }
  badge(x: number, y: number, n: number): void {
    this.buf.push(
      `<circle class="dg-badge" cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(BADGE_R)}"/><text class="dg-badge-text" x="${fmt(x)}" y="${fmt(y + 4.2)}" font-size="12" font-weight="800" text-anchor="middle">${n}</text>`
    )
  }
  lbl(e: Elem, w: Wrapped, x: number, y: number, s: Style): void {
    this.text(x, y, w.lines, s, 'middle', 'dg-text')
    if (e.badge > 0 && w.lines.length > 0)
      this.badge(
        x + textW(w.lines.at(-1) ?? '', s.size, s.weight) / 2 + BADGE_SP - BADGE_R,
        y + (w.lines.length - 1) * s.lead - 4,
        e.badge
      )
  }
  head(x: number, y: number, dir: number): void {
    this.buf.push(
      `<path class="dg-head" d="M${fmt(x)} ${fmt(y)}L${fmt(x - dir * ARROW_H)} ${fmt(y - 4)}L${fmt(x - dir * ARROW_H)} ${fmt(y + 4)}Z"/>`
    )
  }
  arrow(points: readonly Pt[], dashed: boolean): void {
    if (points.length < 2) return
    const pts = [...points]
    if (
      pts.length > 2 &&
      Math.hypot(
        (pts.at(-1)?.x ?? 0) - (pts.at(-2)?.x ?? 0),
        (pts.at(-1)?.y ?? 0) - (pts.at(-2)?.y ?? 0)
      ) <
        ARROW_H + 2
    )
      pts.splice(-2, 1)
    const tip = pts.at(-1) ?? ZERO_P
    const from = pts.at(-2) ?? ZERO_P
    const len = Math.hypot(tip.x - from.x, tip.y - from.y)
    if (len === 0) return
    const ux = (tip.x - from.x) / len
    const uy = (tip.y - from.y) / len
    const b: Pt = { x: tip.x - ux * ARROW_H, y: tip.y - uy * ARROW_H }
    const d = [
      ...pts.slice(0, -1).map((q, i) => `${i === 0 ? 'M' : 'L'}${fmt(q.x)} ${fmt(q.y)}`),
      `L${fmt(b.x)} ${fmt(b.y)}`,
    ].join('')
    this.buf.push(
      `<path class="dg-line" d="${d}" fill="none"${dash(dashed)}/>`,
      `<path class="dg-head" d="M${fmt(tip.x)} ${fmt(tip.y)}L${fmt(b.x - uy * 4)} ${fmt(b.y + ux * 4)}L${fmt(b.x + uy * 4)} ${fmt(b.y - ux * 4)}Z"/>`
    )
  }
  legend(used: readonly boolean[], startY: number, width: number): number {
    if (!used[1] && !used[2] && !used[3]) return startY
    const labels = ['standard', 'new', 'risk', 'critical']
    let x = MARGIN
    let y = startY + TEXT_ST.lead
    for (const t of [3, 2, 1, 0] as readonly Tone[]) {
      if (!used[t]) continue
      const label = labels[t] ?? ''
      const w = 24 + textW(label, TEXT_ST.size, TEXT_ST.weight)
      if (x > MARGIN && x + w > width - MARGIN) {
        x = MARGIN
        y += TEXT_ST.lead + 4
      }
      this.buf.push(
        `<g class="${tcls(t)}"><line class="dg-swatch" x1="${fmt(x)}" y1="${fmt(y - 4)}" x2="${fmt(x + 18)}" y2="${fmt(y - 4)}"/></g>`
      )
      this.text(x + 24, y, [label], TEXT_ST, 'start', 'dg-legend')
      x += w + 16
    }
    return y + 4
  }
  rect(cls: string, r: Rect, rx: number): void {
    this.buf.push(
      `<rect class="${cls}" x="${fmt(r.x0)}" y="${fmt(r.y0)}" width="${fmt(rw(r))}" height="${fmt(rh(r))}" rx="${fmt(rx)}"/>`
    )
  }
  svg(title: string, width: number, height: number): string {
    const w = fmt(Math.ceil(width))
    const h = fmt(Math.ceil(height))
    return `<svg xmlns="http://www.w3.org/2000/svg" class="diagram-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeHtml(title)}">${this.buf.join('')}</svg>`
  }
}

function drawSeq(title: string, parts: readonly Elem[], steps: readonly Step[]): string {
  const names = parts.map(e => measure(e, 140, NAME_ST))
  const bw = names.map(n => Math.max(BOX_MIN_W, n.width + 2 * BOX_PX))
  const bh = names.reduce((a, n) => Math.max(a, n.lines.length * NAME_ST.lead + 2 * BOX_PY), 0)
  const lbls = steps.map(s => measure(s, s.note ? 180 : 200, s.note ? NOTE_ST : TEXT_ST))
  const x: number[] = []
  for (let c = 0; c < parts.length; c++) {
    const w = bw[c] ?? BOX_MIN_W
    let cx =
      c > 0
        ? Math.max(MARGIN + w / 2, (x[c - 1] ?? 0) + (bw[c - 1] ?? BOX_MIN_W) / 2 + 32 + w / 2)
        : MARGIN + w / 2
    for (let k = 0; k < steps.length; k++) {
      const s = steps[k]
      const l = lbls[k]
      if (!s || !l) continue
      if (s.note && s.from === c) cx = Math.max(cx, MARGIN + l.width / 2 + 10)
      else if (!s.note && s.from === s.to && s.from === c - 1)
        cx = Math.max(cx, (x[c - 1] ?? 0) + 48 + l.width)
      else if (!s.note && s.from !== s.to && Math.max(s.from, s.to) === c)
        cx = Math.max(cx, (x[Math.min(s.from, s.to)] ?? 0) + l.width + 32)
    }
    x.push(cx)
  }
  let right = bw.reduce((a, w, c) => Math.max(a, (x[c] ?? 0) + w / 2), 0)
  steps.forEach((s, k) => {
    const l = lbls[k]
    if (!l) return
    if (s.note) right = Math.max(right, (x[s.from] ?? 0) + l.width / 2 + 10)
    else if (s.from === s.to) right = Math.max(right, (x[s.from] ?? 0) + 32 + l.width)
  })
  const width = right + MARGIN
  const used = [false, false, false, false]
  const body = new Canvas()
  const bottom = MARGIN + bh
  let y = bottom + 18
  steps.forEach((s, k) => {
    const l = lbls[k]
    if (!l) return
    used[s.tone] = true
    const fx = x[s.from] ?? 0
    body.push(`<g class="${tcls(s.tone)}">`)
    if (s.note) {
      const h = l.lines.length * NOTE_ST.lead + 10
      const w = l.width + 20
      body.rect(
        'dg-note',
        { x0: fx - w / 2, y0: y, x1: fx + w / 2, y1: y + h },
        l.lines.length === 1 ? h / 2 : 8
      )
      body.lbl(s, l, fx, y + 5 + NOTE_ST.size, NOTE_ST)
      y += h + STEP_GAP
    } else if (s.from === s.to) {
      const ya = y + 4
      body.push(
        `<path class="dg-line" d="M${fmt(fx)} ${fmt(ya)}h24v14H${fmt(fx + ARROW_H)}" fill="none"${dash(s.dashed)}/>`
      )
      body.head(fx, ya + 14, -1)
      if (l.lines.length > 0) {
        body.text(fx + 32, y + TEXT_ST.size, l.lines, TEXT_ST, 'start', 'dg-text')
        const lw = textW(l.lines.at(-1) ?? '', TEXT_ST.size, TEXT_ST.weight)
        if (s.badge > 0)
          body.badge(
            fx + 32 + lw + BADGE_SP - BADGE_R,
            y + TEXT_ST.size + (l.lines.length - 1) * TEXT_ST.lead - 4,
            s.badge
          )
      }
      y = Math.max(ya + 14, y + l.lines.length * TEXT_ST.lead) + STEP_GAP
    } else {
      const tx = x[s.to] ?? 0
      const dir = tx < fx ? -1 : 1
      const ya = l.lines.length > 0 ? y + l.lines.length * TEXT_ST.lead + 6 : y + 4
      if (l.lines.length > 0) body.lbl(s, l, (fx + tx) / 2, y + TEXT_ST.size, TEXT_ST)
      body.push(
        `<line class="dg-line" x1="${fmt(fx)}" y1="${fmt(ya)}" x2="${fmt(tx - dir * ARROW_H)}" y2="${fmt(ya)}"${dash(s.dashed)}/>`
      )
      body.head(tx, ya, dir)
      y = ya + STEP_GAP + 4
    }
    body.push('</g>')
  })
  const end = y - STEP_GAP + 8
  const cv = new Canvas()
  parts.forEach((e, c) => {
    const n = names[c]
    if (!n) return
    const cx = x[c] ?? 0
    const w = bw[c] ?? BOX_MIN_W
    used[e.tone] = true
    cv.push(
      `<g class="${tcls(e.tone)}"><line class="dg-life" x1="${fmt(cx)}" y1="${fmt(bottom)}" x2="${fmt(cx)}" y2="${fmt(end)}"/><rect class="dg-box" x="${fmt(cx - w / 2)}" y="${fmt(MARGIN)}" width="${fmt(w)}" height="${fmt(bh)}" rx="6"/>`
    )
    cv.text(
      cx,
      MARGIN + (bh - n.lines.length * NAME_ST.lead) / 2 + NAME_ST.size,
      n.lines,
      NAME_ST,
      'middle',
      'dg-name'
    )
    if (e.badge > 0) cv.badge(cx + w / 2 - 2, MARGIN + 2, e.badge)
    cv.push('</g>')
  })
  cv.push(body.buf.join(''))
  return cv.svg(title, width, cv.legend(used, end + 6, width) + MARGIN)
}

function layoutFlow(
  sizes: readonly Pt[],
  pairs: readonly (readonly [number, number])[],
  elbls: readonly Pt[],
  grpOf: readonly number[],
  gCnt: number,
  rowGap: number,
  titles: readonly number[],
  td: boolean
): Geo {
  const n = sizes.length
  const outAdj: number[][] = Array.from({ length: n }, () => [])
  const indeg = zeros(n)
  pairs.forEach((p, e) => {
    outAdj[p[0]]?.push(e)
    indeg[p[1]] = (indeg[p[1]] ?? 0) + 1
  })
  const rev = Array.from({ length: pairs.length }, () => false)
  const st = zeros(n)
  const dfs = (v: number): void => {
    st[v] = 1
    for (const e of outAdj[v] ?? []) {
      const w = pairs[e]?.[1]
      if (w === undefined) continue
      if (st[w] === 1) rev[e] = true
      else if (st[w] === 0) dfs(w)
    }
    st[v] = 2
  }
  for (let v = 0; v < n; v++) if (st[v] === 0 && indeg[v] === 0) dfs(v)
  for (let v = 0; v < n; v++) if (st[v] === 0) dfs(v)
  const succ: number[][] = Array.from({ length: n }, () => [])
  const pred: number[][] = Array.from({ length: n }, () => [])
  const edgesR = pairs.map((p, e) => (rev[e] ? ([p[1], p[0]] as const) : p))
  edgesR.forEach(([a, b]) => {
    if (!succ[a]?.includes(b)) {
      succ[a]?.push(b)
      pred[b]?.push(a)
    }
  })
  const layer = zeros(n)
  const rIn = pred.map(p => p.length)
  const q: number[] = []
  for (let v = 0; v < n; v++) if (rIn[v] === 0) q.push(v)
  for (const v of q) {
    for (const w of succ[v] ?? []) {
      layer[w] = Math.max(layer[w] ?? 0, (layer[v] ?? 0) + 1)
      rIn[w] = (rIn[w] ?? 0) - 1
      if (rIn[w] === 0) q.push(w)
    }
  }
  const nL = Math.max(0, ...layer) + 1
  const layers: number[][] = Array.from({ length: nL }, () => [])
  for (let v = 0; v < n; v++) layers[layer[v] ?? 0]?.push(v)
  const row = zeros(n)
  for (const ly of layers)
    ly.forEach((v, i) => {
      row[v] = i
    })
  const colW = zeros(nL)
  let maxH = 0
  sizes.forEach((sz, v) => {
    const r = layer[v] ?? 0
    colW[r] = Math.max(colW[r] ?? 0, sz.x)
    maxH = Math.max(maxH, sz.y)
  })
  const gap = zeros(nL)
  edgesR.forEach(([a], e) => {
    const r0 = layer[a] ?? 0
    gap[r0] = Math.max(gap[r0] ?? 0, (elbls[e]?.x ?? 0) + 2 * LABEL_INSET)
  })
  if (td && gCnt > 0) {
    const minL = Array.from({ length: gCnt }, () => Number.POSITIVE_INFINITY)
    for (let v = 0; v < n; v++) {
      const gr = grpOf[v] ?? -1
      if (gr >= 0) minL[gr] = Math.min(minL[gr] ?? Number.POSITIVE_INFINITY, layer[v] ?? 0)
    }
    minL.forEach((ml, gi) => {
      if (ml > 0 && ml < nL)
        gap[ml - 1] = (gap[ml - 1] ?? 0) + Math.max(GRP_PY, titles[gi] ?? 0) + GRP_PY + 6
    })
  }
  const colX = zeros(nL)
  let cxAcc = 0
  for (let c = 0; c < nL; c++) {
    const cw = colW[c] || 24
    colW[c] = cw
    colX[c] = cxAcc + cw / 2
    cxAcc += cw + Math.max(56, gap[c] ?? 0)
  }
  const rowY = (r: number): number => r * (maxH + rowGap) + maxH / 2
  const nRects: Rect[] = sizes.map((sz, v) => {
    const cx = colX[layer[v] ?? 0] ?? 0
    const cy = rowY(row[v] ?? 0)
    return { x0: cx - sz.x / 2, y0: cy - sz.y / 2, x1: cx + sz.x / 2, y1: cy + sz.y / 2 }
  })
  const gRects: Rect[] = Array.from({ length: gCnt }, () => ({
    x0: Number.POSITIVE_INFINITY,
    y0: Number.POSITIVE_INFINITY,
    x1: Number.NEGATIVE_INFINITY,
    y1: Number.NEGATIVE_INFINITY,
  }))
  nRects.forEach((b, v) => {
    const gr = grpOf[v] ?? -1
    const r = gRects[gr]
    if (r)
      gRects[gr] = {
        x0: Math.min(r.x0, b.x0),
        y0: Math.min(r.y0, b.y0),
        x1: Math.max(r.x1, b.x1),
        y1: Math.max(r.y1, b.y1),
      }
  })
  gRects.forEach((r, i) => {
    const t = titles[i] ?? 0
    gRects[i] = td
      ? { x0: r.x0 - Math.max(GRP_PY, t), y0: r.y0 - GRP_PX, x1: r.x1 + GRP_PY, y1: r.y1 + GRP_PX }
      : { x0: r.x0 - GRP_PX, y0: r.y0 - t, x1: r.x1 + GRP_PX, y1: r.y1 + GRP_PY }
  })
  const paths: Pt[][] = []
  const lRects: Rect[] = []
  const seenPair = new Map<string, number>()
  edgesR.forEach(([a, b], e) => {
    const key = `${a}:${b}`
    const j = seenPair.get(key) ?? 0
    seenPair.set(key, j + 1)
    const off = j * PAIR_OFF
    const p: Pt = { x: (nRects[a]?.x1 ?? 0) + (rev[e] ? 3 : 2), y: rowY(row[a] ?? 0) + off }
    const qPt: Pt = { x: (nRects[b]?.x0 ?? 0) - (rev[e] ? 2 : 3), y: rowY(row[b] ?? 0) + off }
    paths.push(rev[e] ? [qPt, p] : [p, qPt])
    const sz = elbls[e] ?? ZERO_P
    if (sz.x === 0) {
      lRects.push(ZERO_R)
      return
    }
    const mx = (p.x + qPt.x) / 2
    const my = (p.y + qPt.y) / 2
    const x0 = Math.max(p.x + 8, Math.min(mx - sz.x / 2, qPt.x - 8 - sz.x))
    const cand: Rect = { x0, y0: my - LABEL_CLR - sz.y, x1: x0 + sz.x, y1: my - LABEL_CLR }
    const collides =
      nRects.some(r => hitR(cand, r)) ||
      lRects.some(r => !emptyR(r) && hitR(cand, r)) ||
      paths.some((pt, o) => o !== e && pt[0] && pt[1] && segHits(pt[0], pt[1], cand))
    lRects.push(
      collides ? { x0, y0: my + LABEL_CLR, x1: x0 + sz.x, y1: my + LABEL_CLR + sz.y } : cand
    )
  })
  return { nodes: nRects, paths, labels: lRects, groups: gRects }
}

function drawFlow(
  title: string,
  nodes: readonly Elem[],
  edges: readonly Edge[],
  groups: readonly Group[],
  td: boolean
): string {
  const names = nodes.map(e => measure(e, 150, NAME_ST))
  const sizes: Pt[] = names.map(n => {
    const w = Math.max(BOX_MIN_W, n.width + 2 * BOX_PX)
    const h = Math.max(36, n.lines.length * NAME_ST.lead + 2 * BOX_PY)
    return td ? { x: h, y: w } : { x: w, y: h }
  })
  const texts = edges.map(e => measure(e, 130, TEXT_ST))
  const pairs: [number, number][] = edges.map(e => [e.from, e.to])
  const elbls: Pt[] = edges.map((e, i) => {
    const t = texts[i]
    const sz: Pt =
      t && t.lines.length === 0 && e.badge > 0
        ? { x: 2 * BADGE_R, y: 2 * BADGE_R }
        : { x: t?.width ?? 0, y: (t?.lines.length ?? 0) * TEXT_ST.lead }
    return td ? { x: sz.y, y: sz.x } : sz
  })
  const grpOf = Array.from({ length: nodes.length }, () => -1)
  groups.forEach((g, gi) => {
    for (const m of g.members) grpOf[m] = gi
  })
  let geo = layoutFlow(sizes, pairs, elbls, grpOf, groups.length, 26, [], td)
  const gTitles: Wrapped[] = []
  if (groups.length > 0) {
    const ths = groups.map((g, i) => {
      const r = geo.groups[i] ?? ZERO_R
      const w = measure(g, Math.max(80, (td ? rh(r) : rw(r)) - 2 * GRP_TPAD), NOTE_ST)
      gTitles.push(w)
      return w.lines.length * NOTE_ST.lead + 2 * GRP_TPAD
    })
    geo = layoutFlow(
      sizes,
      pairs,
      elbls,
      grpOf,
      groups.length,
      td ? 26 : Math.max(26, Math.max(...ths) + GRP_PY + 8),
      ths,
      td
    )
  }
  if (td)
    geo = {
      nodes: geo.nodes.map(swapR),
      labels: geo.labels.map(swapR),
      groups: geo.groups.map(swapR),
      paths: geo.paths.map(p => p.map(pt => ({ x: pt.y, y: pt.x }))),
    }
  const pts = [
    ...[...geo.nodes, ...geo.groups, ...geo.labels].flatMap(r =>
      emptyR(r)
        ? []
        : [
            [r.x0, r.y0],
            [r.x1, r.y1],
          ]
    ),
    ...geo.paths.flatMap(p => p.map(q => [q.x, q.y])),
  ]
  const xs = pts.map(p => p[0] ?? 0)
  const ys = pts.map(p => p[1] ?? 0)
  const [minX, minY, maxX, maxY] =
    pts.length > 0
      ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
      : [0, 0, 0, 0]
  const dx = MARGIN - minX
  const dy = MARGIN - minY
  const at = (r: Rect): Rect => ({ x0: r.x0 + dx, y0: r.y0 + dy, x1: r.x1 + dx, y1: r.y1 + dy })
  const width = maxX - minX + 2 * MARGIN
  const used = [false, false, false, false]
  const cv = new Canvas()
  const grpTitleOpts = groups.map((gr, i) => ({ gr, t: gTitles[i], r: geo.groups[i] }))
  for (const { gr, t, r: rawR } of grpTitleOpts) {
    if (!t || !rawR) continue
    const r = at(rawR)
    used[gr.tone] = true
    const gy = r.y0 + GRP_TPAD + NOTE_ST.size
    cv.push(`<g class="${tcls(gr.tone)}">`)
    cv.rect('dg-group', r, 10)
    cv.text(r.x0 + GRP_TPAD, gy, t.lines, NOTE_ST, 'start', 'dg-group-name')
    if (gr.badge > 0 && t.lines.length > 0) {
      const bx =
        r.x0 +
        GRP_TPAD +
        textW(t.lines.at(-1) ?? '', NOTE_ST.size, NOTE_ST.weight) +
        BADGE_SP -
        BADGE_R
      cv.badge(bx, gy + (t.lines.length - 1) * NOTE_ST.lead - 4, gr.badge)
    }
    cv.push('</g>')
  }
  edges.forEach((e, i) => {
    used[e.tone] = true
    cv.push(`<g class="${tcls(e.tone)}">`)
    cv.arrow(
      (geo.paths[i] ?? []).map(pt => ({ x: pt.x + dx, y: pt.y + dy })),
      e.dashed
    )
    const lr = geo.labels[i] ?? ZERO_R
    if (!emptyR(lr)) {
      const r = at(lr)
      const text = texts[i]
      if (text && text.lines.length > 0)
        cv.lbl(e, text, (r.x0 + r.x1) / 2, r.y0 + TEXT_ST.size, TEXT_ST)
      else cv.badge((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, e.badge)
    }
    cv.push('</g>')
  })
  nodes.forEach((e, i) => {
    const name = names[i]
    if (!name) return
    const r = at(geo.nodes[i] ?? ZERO_R)
    used[e.tone] = true
    cv.push(`<g class="${tcls(e.tone)}">`)
    cv.rect('dg-box', r, 6)
    const cy = r.y0 + (rh(r) - name.lines.length * NAME_ST.lead) / 2 + NAME_ST.size
    cv.text((r.x0 + r.x1) / 2, cy, name.lines, NAME_ST, 'middle', 'dg-name')
    if (e.badge > 0) cv.badge(r.x1 - 2, r.y0 + 2, e.badge)
    cv.push('</g>')
  })
  return cv.svg(title, width, cv.legend(used, maxY + dy + 6, width) + MARGIN)
}

export function renderDiagramSvg(lang: string, source: string): string | null {
  const kindRaw = lang.trim().toLowerCase()
  if (kindRaw !== 'mermaid' && kindRaw !== 'flow' && kindRaw !== 'sequence') return null
  let title = ''
  const filtered: string[] = []
  for (const rawLine of source.replaceAll('\r\n', '\n').split('\n')) {
    const t = rawLine.trim()
    if (!t || t.startsWith('%%')) continue
    const low = t.toLowerCase()
    if (!title && !t.includes('->') && (low.startsWith('title:') || low.startsWith('title '))) {
      title = cleanLbl(t.slice(6).trim())
      continue
    }
    filtered.push(t)
  }
  let kind = kindRaw
  let td = false
  let mm = false
  let lines = filtered
  if (kind === 'mermaid') {
    mm = true
    const head = lines[0]?.toLowerCase()
    if (!head) return null
    if (/^(?:flowchart|graph)(?:\s|$)/.test(head)) {
      kind = 'flow'
      const d = head.split(/\s+/)[1]
      td = d === 'td' || d === 'tb'
      lines = lines.slice(1)
    } else if (/^sequencediagram(?:\s|$)/.test(head)) {
      kind = 'sequence'
      lines = lines.slice(1)
    } else return null
  }
  if (kind === 'sequence') {
    const p = parseSeq(lines, mm)
    return p ? drawSeq(title, p.parts, p.steps) : null
  }
  const p = parseFlow(lines, mm, td)
  return p ? drawFlow(title, p.nodes, p.edges, p.groups, p.td) : null
}
