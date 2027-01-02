import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { renderDiagramSvg } from './diagram.ts'
import { escapeHtml, highlightBlock } from './highlight.ts'
import {
  MAX_DOC_BYTES,
  type DocChoice,
  type DocChoiceOption,
  type DocView,
  type TOCEntry,
} from './types.ts'

const HEADING_RE = /^(#{1,6})\s+(.*)$/
const HEADING_ID_RE = /\s*\{#?id="([a-z0-9][a-z0-9_-]{0,39})"\}\s*$/
const OPTION_ITEM_RE = /^[-*]\s+\[([a-zA-Z0-9][a-zA-Z0-9_-]{0,39})\]\s+(.*)$/
const ORDERED_ITEM_RE = /^(\s*)\d+[.)]\s+(.*)$/
const UNORDERED_ITEM_RE = /^(\s*)[-+*]\s+(.*)$/
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/
const ARIA_LABEL_RE = /aria-label="([^"]*)"/

function readBoundedFile(filePath: string, maxBytes: number): Buffer {
  const stat = lstatSync(filePath)
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink: ${filePath}`)
  }
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`)
  }
  if (stat.size > maxBytes) {
    throw new Error(`${filePath} exceeds ${maxBytes} bytes`)
  }
  const fd = openSync(filePath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > maxBytes) {
        throw new Error(`${filePath} exceeds ${maxBytes} bytes`)
      }
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return Buffer.concat(chunks)
  } finally {
    closeSync(fd)
  }
}

export function loadMarkdownDoc(id: string, filePath: string, displayPath: string): DocView {
  const raw = readBoundedFile(filePath, MAX_DOC_BYTES).toString('utf8')
  return renderMarkdownDoc(id, displayPath, raw)
}

function isHR(line: string): boolean {
  const s = line.trim()
  if (s.length < 3) return false
  const ch = s[0]
  if (ch !== '-' && ch !== '*' && ch !== '_') return false
  let count = 0
  for (const c of s) {
    if (c === ch) count++
    else if (c !== ' ' && c !== '\t') return false
  }
  return count >= 3
}

function parseFenceOpen(trimmed: string): { ch: string; len: number; info: string } | undefined {
  if (trimmed.length < 3) return undefined
  const ch = trimmed[0]
  if (ch !== '`' && ch !== '~') return undefined
  let n = 0
  while (n < trimmed.length && trimmed[n] === ch) n++
  if (n < 3) return undefined
  const info = trimmed.slice(n).trim()
  if (ch === '`' && info.includes('`')) return undefined
  return { ch, len: n, info }
}

function isFenceClose(trimmed: string, ch: string, minLen: number): boolean {
  if (trimmed.length < minLen || trimmed[0] !== ch) return false
  for (const c of trimmed) {
    if (c !== ch) return false
  }
  return true
}

function isTableRow(line: string): boolean {
  let t = line.trim()
  if (t.startsWith('|')) t = t.slice(1)
  if (t.endsWith('|')) t = t.slice(0, -1)
  return t.includes('|')
}

function splitTableRow(line: string): string[] {
  let t = line.trim()
  if (t.startsWith('|')) t = t.slice(1)
  if (t.endsWith('|')) t = t.slice(0, -1)
  return t.split('|').map(c => c.trim())
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line)
  if (cells.length < 2) return false
  return cells.every(c => TABLE_SEP_CELL_RE.test(c))
}

function parseTableAligns(line: string): string[] {
  return splitTableRow(line).map(c => {
    const left = c.startsWith(':')
    const right = c.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function isSafeHref(href: string): boolean {
  const lower = href.trim().toLowerCase()
  if (lower === '') return false
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('#') ||
    lower.startsWith('/')
  ) {
    return true
  }
  return !lower.includes(':')
}

function renderInline(s: string): string {
  const out: string[] = []
  let plain = 0
  const flush = (end: number): void => {
    if (plain < end) out.push(escapeHtml(s.slice(plain, end)))
  }
  let noBacktick = false
  let noDblStar = false
  let noTilde = false
  let noStar = false
  let noParen = false
  let nextCloseBracket = -1
  for (let i = 0; i < s.length;) {
    const ch = s[i]
    if (ch === '`' && !noBacktick) {
      const end = s.indexOf('`', i + 1)
      if (end !== -1) {
        flush(i)
        out.push(`<code>${escapeHtml(s.slice(i + 1, end))}</code>`)
        i = end + 1
        plain = i
        continue
      }
      noBacktick = true
    } else if (ch === '[' && !noParen && nextCloseBracket !== -2) {
      if (nextCloseBracket <= i) {
        const close = s.indexOf(']', i + 1)
        nextCloseBracket = close === -1 ? -2 : close
      }
      if (nextCloseBracket > i) {
        const after = nextCloseBracket + 1
        if (s[after] === '(') {
          const closeParen = s.indexOf(')', after + 1)
          if (closeParen !== -1) {
            flush(i)
            const label = s.slice(i + 1, nextCloseBracket)
            const href = s.slice(after + 1, closeParen).trim()
            if (isSafeHref(href)) {
              out.push(
                `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${renderInline(label)}</a>`
              )
            } else {
              out.push(renderInline(label))
            }
            i = closeParen + 1
            plain = i
            continue
          }
          noParen = true
        }
      }
    } else if (ch === '*') {
      if (s[i + 1] === '*') {
        if (!noDblStar) {
          const end = s.indexOf('**', i + 2)
          if (end > i + 2) {
            flush(i)
            out.push(`<strong>${renderInline(s.slice(i + 2, end))}</strong>`)
            i = end + 2
            plain = i
            continue
          }
          if (end === -1) noDblStar = true
        }
      } else if (!noStar && s[i + 1] !== undefined && s[i + 1] !== ' ') {
        const end = s.indexOf('*', i + 1)
        if (end > i + 1) {
          flush(i)
          out.push(`<em>${renderInline(s.slice(i + 1, end))}</em>`)
          i = end + 1
          plain = i
          continue
        }
        if (end === -1) noStar = true
      }
    } else if (ch === '~' && !noTilde && s[i + 1] === '~') {
      const end = s.indexOf('~~', i + 2)
      if (end > i + 2) {
        flush(i)
        out.push(`<del>${renderInline(s.slice(i + 2, end))}</del>`)
        i = end + 2
        plain = i
        continue
      }
      if (end === -1) noTilde = true
    }
    i++
  }
  flush(s.length)
  return out.join('')
}

function renderFence(
  out: string[],
  info: string,
  body: readonly string[],
  startLine: number,
  endLine: number
): void {
  const trimmedInfo = info.trim()
  const spaceIdx = trimmedInfo.indexOf(' ')
  const lang = spaceIdx === -1 ? trimmedInfo : trimmedInfo.slice(0, spaceIdx)
  const rest = spaceIdx === -1 ? '' : trimmedInfo.slice(spaceIdx + 1).trim()
  const langLower = lang.toLowerCase()
  const code = body.join('\n')
  if (langLower === 'mermaid' || langLower === 'flow' || langLower === 'sequence') {
    const svg = renderDiagramSvg(
      langLower,
      rest !== '' && !/^title\s*:/i.test(code.trim()) ? `title: ${rest}\n${code}` : code
    )
    if (svg !== null) {
      const ariaMatch = ARIA_LABEL_RE.exec(svg)
      const caption = ariaMatch?.[1] || ''
      out.push(
        `<figure class="md-block diagram" data-line-start="${startLine}" data-line-end="${endLine}">`
      )
      if (caption !== '') out.push(`<figcaption class="diagram-caption">${caption}</figcaption>`)
      out.push(
        `<div class="hscroll-frame diagram-frame"><div class="hscroll-view diagram-scroll">${svg}</div></div></figure>\n`
      )
      return
    }
  }
  out.push(
    `<div class="md-block md-code" data-line-start="${startLine}" data-line-end="${endLine}">`
  )
  if (lang !== '') out.push(`<div class="md-code-lang">${escapeHtml(lang)}</div>`)
  out.push(
    `<div class="hscroll-frame md-code-frame"><pre class="hscroll-view"><code>${highlightBlock(lang, code)}</code></pre></div></div>\n`
  )
}

function renderBlockquote(
  out: string[],
  qLines: readonly string[],
  startLine: number,
  endLine: number
): void {
  if (qLines.length === 0) return
  const m = ALERT_RE.exec((qLines[0] ?? '').trim())
  if (m) {
    const kind = (m[1] ?? 'NOTE').toLowerCase()
    const body = m[2] ? [m[2], ...qLines.slice(1)] : qLines.slice(1)
    out.push(
      `<aside class="md-block md-callout callout-${kind}" data-line-start="${startLine}" data-line-end="${endLine}"><div class="callout-title">${escapeHtml(m[1] ?? 'NOTE')}</div><p>${renderInline(body.join(' ').trim())}</p></aside>\n`
    )
    return
  }
  out.push(
    `<blockquote class="md-block" data-line-start="${startLine}" data-line-end="${endLine}"><p>${renderInline(qLines.join(' ').trim())}</p></blockquote>\n`
  )
}

function renderTable(
  out: string[],
  header: readonly string[],
  aligns: readonly string[],
  rows: readonly (readonly string[])[],
  startLine: number,
  endLine: number
): void {
  out.push(
    `<div class="md-block md-table" data-line-start="${startLine}" data-line-end="${endLine}"><div class="hscroll-frame md-table-frame"><div class="hscroll-view md-table-scroll"><table><thead><tr>`
  )
  for (let i = 0; i < header.length; i++) {
    const align = aligns[i]
    const cls = align && align !== 'left' ? ` class="align-${align}"` : ''
    out.push(`<th${cls}>${renderInline(header[i] ?? '')}</th>`)
  }
  out.push('</tr></thead><tbody>')
  for (const row of rows) {
    out.push('<tr>')
    for (let i = 0; i < header.length; i++) {
      const align = aligns[i]
      const cls = align && align !== 'left' ? ` class="align-${align}"` : ''
      out.push(`<td${cls}>${renderInline(row[i] ?? '')}</td>`)
    }
    out.push('</tr>')
  }
  out.push('</tbody></table></div></div></div>\n')
}

function parseDecisionOptions(
  lines: readonly string[],
  start: number
): { opts: DocChoiceOption[]; nextIdx: number } {
  const opts: DocChoiceOption[] = []
  const seen = new Set<string>()
  let i = start
  while (i < lines.length) {
    const t = (lines[i] ?? '').trim()
    const m = OPTION_ITEM_RE.exec(t)
    if (!m) break
    const optId = m[1] ?? ''
    if (optId === 'x' || optId === 'X' || seen.has(optId)) return { opts: [], nextIdx: start }
    seen.add(optId)
    let rest = (m[2] ?? '').trim()
    let recommended = false
    for (const marker of ['{recommended}', '(Recommended)', '(recommended)']) {
      if (rest.includes(marker)) {
        recommended = true
        rest = rest.replaceAll(marker, '').trim()
      }
    }
    const dashIdx = rest.indexOf(' — ')
    const label = dashIdx === -1 ? rest : rest.slice(0, dashIdx).trim()
    let detail = dashIdx === -1 ? '' : rest.slice(dashIdx + 3).trim()
    i++
    const extra: string[] = []
    while (i < lines.length) {
      const cont = lines[i] ?? ''
      if ((cont.startsWith('  ') || cont.startsWith('\t')) && cont.trim() !== '') {
        extra.push(cont.trim())
        i++
      } else {
        break
      }
    }
    if (extra.length > 0) {
      const joined = extra.join(' ')
      detail = detail === '' ? joined : `${detail} ${joined}`
    }
    const opt: DocChoiceOption = {
      id: optId,
      label,
      ...(detail ? { detail } : {}),
      ...(recommended ? { recommended: true } : {}),
    }
    opts.push(opt)
  }
  return { opts, nextIdx: i }
}

function renderDecisionBlock(
  out: string[],
  dec: DocChoice,
  startLine: number,
  endLine: number
): void {
  out.push(
    `<div class="md-block md-decision" data-decision-id="${escapeHtml(dec.id)}" data-line-start="${startLine}" data-line-end="${endLine}"><div class="md-decision-head">Decision · click an option to choose it</div><div class="md-decision-options">`
  )
  for (const opt of dec.options) {
    const cls = opt.recommended ? 'md-opt-btn recommended' : 'md-opt-btn'
    out.push(
      `<button type="button" class="${cls}" data-decision="${escapeHtml(dec.id)}" data-option="${escapeHtml(opt.id)}"><span class="md-opt-id">${escapeHtml(opt.id)}</span><span class="md-opt-content"><span class="md-opt-label">${renderInline(opt.label)}`
    )
    if (opt.recommended) out.push(' <span class="md-opt-rec">recommended</span>')
    out.push('</span>')
    if (opt.detail) out.push(`<span class="md-opt-detail">${renderInline(opt.detail)}</span>`)
    out.push('</span></button>')
  }
  out.push('</div></div>\n')
}

function renderList(out: string[], lines: readonly string[], start: number): number {
  const stack: { tag: string; indent: number }[] = []
  const closeTo = (indent: number): void => {
    while (stack.length > 0 && (stack.at(-1)?.indent ?? 0) > indent) {
      const top = stack.pop()
      if (top) out.push(`</${top.tag}>\n`)
    }
  }
  let i = start
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const um = UNORDERED_ITEM_RE.exec(line)
    const om = um ? null : ORDERED_ITEM_RE.exec(line)
    const match = um ?? om
    if (!match) break
    const indent = (match[1] ?? '').replaceAll('\t', '  ').length
    const tag = um ? 'ul' : 'ol'
    let body = match[2] ?? ''
    const top = stack.at(-1)
    if (!top || indent > top.indent) {
      out.push(`<${tag}>\n`)
      stack.push({ tag, indent })
    } else {
      closeTo(indent)
      const current = stack.at(-1)
      if (!current || current.tag !== tag) {
        if (current) {
          stack.pop()
          out.push(`</${current.tag}>\n`)
        }
        out.push(`<${tag}>\n`)
        stack.push({ tag, indent })
      }
    }
    const lineNo = i + 1
    let prefix = ''
    if (body.startsWith('[ ] ')) {
      prefix = '<span class="md-chk" aria-hidden="true">☐</span> '
      body = body.slice(4)
    } else if (body.startsWith('[x] ') || body.startsWith('[X] ')) {
      prefix = '<span class="md-chk done" aria-hidden="true">☑</span> '
      body = body.slice(4)
    }
    out.push(
      `<li class="md-block" data-line-start="${lineNo}" data-line-end="${lineNo}">${prefix}${renderInline(body.trim())}</li>\n`
    )
    i++
  }
  while (stack.length > 0) {
    const top = stack.pop()
    if (top) out.push(`</${top.tag}>\n`)
  }
  return i
}

export function renderMarkdownDoc(id: string, displayPath: string, raw: string): DocView {
  const src = raw.replaceAll('\r\n', '\n')
  const lines = src.split('\n')
  const out: string[] = []
  const toc: TOCEntry[] = []
  const decisions: DocChoice[] = []
  const slugs = new Map<string, number>()
  const decIds = new Map<string, number>()
  let title = ''
  let lastHeadId = ''
  let lastHeadTitle = ''

  const makeUniqueSlug = (base: string): string => {
    const count = slugs.get(base) ?? 0
    if (count > 0) {
      slugs.set(base, count + 1)
      return `${base}-${count + 1}`
    }
    slugs.set(base, 1)
    return base
  }

  const makeSlug = (text: string): string => {
    const slug = text
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
    return makeUniqueSlug(slug === '' ? 'section' : slug)
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (trimmed === '') {
      i++
      continue
    }
    const fence = parseFenceOpen(trimmed)
    if (fence) {
      const startLine = i + 1
      i++
      const body: string[] = []
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (isFenceClose(cur.trim(), fence.ch, fence.len)) {
          i++
          break
        }
        body.push(cur)
        i++
      }
      renderFence(out, fence.info, body, startLine, i)
      continue
    }
    const hm = HEADING_RE.exec(line)
    if (hm) {
      const level = (hm[1] ?? '#').length
      let rawText = (hm[2] ?? '').replace(/[# \t]+$/, '').trim()
      const idm = HEADING_ID_RE.exec(rawText)
      let slug: string
      if (idm) {
        const explicitId = idm[1] ?? ''
        rawText = rawText.slice(0, idm.index).trim()
        slug = makeUniqueSlug(explicitId)
      } else {
        slug = makeSlug(rawText)
      }
      const domId = `md-h-${slug}`
      if (title === '' && level <= 2) title = rawText
      lastHeadId = slug
      lastHeadTitle = rawText
      const lineNo = i + 1
      toc.push({ id: domId, level, text: rawText, line: lineNo })
      out.push(
        `<h${level} id="${escapeHtml(domId)}" class="md-block" data-line-start="${lineNo}" data-line-end="${lineNo}">${renderInline(rawText)}</h${level}>\n`
      )
      i++
      continue
    }
    if (isHR(line)) {
      out.push('<hr>\n')
      i++
      continue
    }
    if (trimmed.startsWith('>')) {
      const startLine = i + 1
      const qLines: string[] = []
      while (i < lines.length) {
        const t = (lines[i] ?? '').trim()
        if (!t.startsWith('>')) break
        const q = t.slice(1)
        qLines.push(q.startsWith(' ') ? q.slice(1) : q)
        i++
      }
      renderBlockquote(out, qLines, startLine, i)
      continue
    }
    const nextLine = lines[i + 1]
    if (nextLine !== undefined && isTableRow(line) && isTableSeparator(nextLine)) {
      const startLine = i + 1
      const headerCells = splitTableRow(line)
      const aligns = parseTableAligns(nextLine)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && isTableRow(lines[i] ?? '')) {
        rows.push(splitTableRow(lines[i] ?? ''))
        i++
      }
      renderTable(out, headerCells, aligns, rows, startLine, i)
      continue
    }
    if (OPTION_ITEM_RE.test(trimmed)) {
      const startIdx = i
      const { opts, nextIdx } = parseDecisionOptions(lines, i)
      if (opts.length >= 2 && opts.length <= 6) {
        let decId = lastHeadId || `decision-${decisions.length + 1}`
        const existing = decIds.get(decId) ?? 0
        if (existing > 0) {
          let n = existing
          for (;;) {
            n++
            const cand = `${decId}-${n}`
            if (!decIds.has(cand)) {
              decIds.set(decId, n)
              decId = cand
              break
            }
          }
        }
        decIds.set(decId, 1)
        const dec: DocChoice = {
          id: decId,
          title: lastHeadTitle,
          line: startIdx + 1,
          options: opts,
        }
        decisions.push(dec)
        renderDecisionBlock(out, dec, startIdx + 1, nextIdx)
        i = nextIdx
        continue
      }
    }
    if (UNORDERED_ITEM_RE.test(line) || ORDERED_ITEM_RE.test(line)) {
      i = renderList(out, lines, i)
      continue
    }
    const startLine = i + 1
    const pLines: string[] = []
    while (i < lines.length) {
      const l = lines[i] ?? ''
      const t = l.trim()
      if (
        t === '' ||
        HEADING_RE.test(l) ||
        isHR(l) ||
        t.startsWith('>') ||
        UNORDERED_ITEM_RE.test(l) ||
        ORDERED_ITEM_RE.test(l) ||
        parseFenceOpen(t) !== undefined
      ) {
        break
      }
      const lookahead = lines[i + 1]
      if (lookahead !== undefined && isTableRow(l) && isTableSeparator(lookahead)) break
      pLines.push(t)
      i++
    }
    if (pLines.length > 0) {
      out.push(
        `<p class="md-block" data-line-start="${startLine}" data-line-end="${i}">${renderInline(pLines.join(' '))}</p>\n`
      )
    }
  }
  if (title === '') title = path.posix.basename(displayPath.replaceAll('\\', '/'))
  return {
    id,
    path: displayPath,
    title,
    html: out.join(''),
    ...(toc.length > 0 ? { toc } : {}),
    ...(decisions.length > 0 ? { decisions } : {}),
    lines: lines.length,
  }
}
