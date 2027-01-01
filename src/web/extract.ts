import * as Effect from 'effect/Effect'
import type * as ReadabilityModule from '@mozilla/readability'
import type * as Linkedom from 'linkedom'
import type { PageLink } from './documents.ts'

export interface Extracted {
  readonly title: string | undefined
  readonly text: string
  readonly links: readonly PageLink[]
}

export interface Dom {
  readonly parseHTML: typeof Linkedom.parseHTML
  readonly Readability: typeof ReadabilityModule.Readability
  readonly isProbablyReaderable: typeof ReadabilityModule.isProbablyReaderable
}

let cachedDom: Promise<Dom> | undefined

export const hasLoadedDom = (): boolean => cachedDom !== undefined

export const loadDomPromise = (): Promise<Dom> => {
  if (cachedDom === undefined) {
    cachedDom = Promise.all([import('linkedom'), import('@mozilla/readability')]).then(
      ([{ parseHTML }, { Readability, isProbablyReaderable }]) => ({
        parseHTML,
        Readability,
        isProbablyReaderable,
      }),
      (cause: unknown) => {
        cachedDom = undefined
        throw cause
      }
    )
  }
  return cachedDom
}

const COLLECTED_LINKS = 500
const SNIFF_BYTES = 2048
const WHITESPACE_RUN = /\s+/g
const WHITESPACE_CHAR = /\s/
const utf8Decoder = new TextDecoder('utf-8')
const latin1Decoder = new TextDecoder('latin1')

const decoderFor = (label: string | undefined): TextDecoder => {
  if (label === undefined || label === 'utf-8' || label === 'utf8') return utf8Decoder
  if (label === 'latin1' || label === 'iso-8859-1') return latin1Decoder
  try {
    return new TextDecoder(label)
  } catch {
    return utf8Decoder
  }
}

export const decodeBody = (
  body: Uint8Array,
  charset: string | undefined,
  contentType: string | undefined
): string => {
  let label = charset
  if (label === undefined && (contentType === undefined || contentType.includes('html'))) {
    const head = latin1Decoder.decode(body.subarray(0, SNIFF_BYTES))
    const meta =
      head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i) ??
      head.match(/<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i)
    label = meta?.[1]?.toLowerCase()
  }
  const decoded = decoderFor(label).decode(body)
  return decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
}

const absolute = (href: string, base: string): string | undefined => {
  try {
    const url = new URL(href, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    url.hash = ''
    return url.href
  } catch {
    return undefined
  }
}

const MARKDOWN_LINK = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
const BARE_URL = /https?:\/\/[^\s<>()"']+/g
const URL_START = /https?:\/\//g
const SENTENCE_PUNCTUATION = /[.,;:!?]+$/
const CLOSERS_AND_PUNCTUATION = /[)\].,;:!?]+$/

const isWhitespaceAt = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index)
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13)
  return code >= 160 && WHITESPACE_CHAR.test(text[index] ?? '')
}

const runEnd = (text: string, start: number): number => {
  const len = text.length
  for (let at = start; at < len; at += 1) if (isWhitespaceAt(text, at)) return at
  return len
}

const destinationEnd = (text: string, start: number, end: number): number => {
  let open = 0
  for (let at = start; at < end; at += 1) {
    const code = text.charCodeAt(at)
    if (code === 40) open += 1
    else if (code === 41) {
      if (open === 0) return at
      open -= 1
    }
  }
  return end
}

const startsRun = (text: string, at: number): boolean => at === 0 || isWhitespaceAt(text, at - 1)

interface WrittenUrl {
  readonly candidates: readonly string[]
  readonly end: number
  readonly boundary: number
}

const writtenUrl = (text: string, start: number, run: number): WrittenUrl => {
  if (text.startsWith('](', start - 2)) {
    const end = destinationEnd(text, start, run)
    return { candidates: [text.slice(start, end)], end, boundary: end }
  }
  const written = text.slice(start, run)
  const opener = startsRun(text, start) ? '' : text[start - 1]
  if (opener === '<' && startsRun(text, start - 1) && written.includes('>')) {
    const close = written.indexOf('>')
    return { candidates: [written.slice(0, close)], end: start + close, boundary: start + close }
  }
  if (opener === '' || (opener === '(' && startsRun(text, start - 1)))
    return {
      candidates: [
        written,
        written.replace(SENTENCE_PUNCTUATION, ''),
        written.replace(CLOSERS_AND_PUNCTUATION, ''),
      ],
      end: run,
      boundary: run,
    }
  return { candidates: [], end: run, boundary: run }
}

interface CollectedLink {
  readonly text: string
  readonly url: string
  shown: PageLink['shown']
}

class LinkCollector {
  private readonly collected = new Map<string, CollectedLink>()
  add(text: string, href: string, base: string): string | undefined {
    const url = absolute(href, base)
    if (url === undefined) return undefined
    if (!this.collected.has(url) && this.collected.size < COLLECTED_LINKS)
      this.collected.set(url, {
        text: text.replace(WHITESPACE_RUN, ' ').trim(),
        url,
        shown: undefined,
      })
    return url
  }
  shownIn(text: string): readonly PageLink[] {
    if (this.collected.size === 0) return []
    let covered = 0
    let run = 0
    for (const { index } of text.matchAll(URL_START)) {
      if (index < covered) continue
      if (index >= run) run = runEnd(text, index)
      const { candidates, end, boundary } = writtenUrl(text, index, run)
      covered = end
      for (const url of candidates) {
        const link = this.collected.get(url)
        if (link !== undefined) link.shown ??= [index, boundary + 1]
      }
    }
    return [...this.collected.values()]
  }
}

export const extractMarkdown = (source: string, base: string): Extracted => {
  const text = source.trim()
  const collector = new LinkCollector()
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    if (match.index > 0 && text[match.index - 1] === '!') continue
    collector.add(match[1] ?? '', match[2] ?? '', base)
  }
  const heading = source.match(/^\s*#\s+(.+)$/m)?.[1]?.trim()
  return { title: heading, text, links: collector.shownIn(text) }
}

const MAX_PRETTY_JSON_BYTES = 512 * 1024

const isJsonContentType = (contentType: string | undefined): boolean =>
  contentType === 'application/json' ||
  (contentType !== undefined &&
    contentType.startsWith('application/') &&
    contentType.endsWith('+json'))

const formatJson = (source: string): string => {
  if (Buffer.byteLength(source, 'utf8') > MAX_PRETTY_JSON_BYTES) return source
  try {
    return JSON.stringify(JSON.parse(source), null, 2)
  } catch {
    return source
  }
}

export const extractText = (source: string, base: string, contentType?: string): Extracted => {
  const text = (isJsonContentType(contentType) ? formatJson(source) : source).trim()
  const collector = new LinkCollector()
  for (const match of text.matchAll(BARE_URL)) collector.add('', match[0], base)
  return { title: undefined, text, links: collector.shownIn(text) }
}

interface DomNode {
  readonly nodeType: number
  readonly textContent: string | null
  readonly tagName: string
  readonly childNodes: Iterable<DomNode>
  readonly children: Iterable<DomNode>
  readonly firstElementChild: DomNode | null
  getAttribute(name: string): string | null
}
const asDomNode = (node: unknown): DomNode => node as DomNode

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'dialog',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hgroup',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'ul',
  'tbody',
  'thead',
  'tfoot',
  'tr',
])
const BLOCK_OR_HEADING_OR_HR = new Set([...BLOCK_TAGS, 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'])
const DROPPED_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'video',
  'audio',
  'button',
  'input',
  'select',
  'textarea',
  'nav',
  'header',
  'footer',
  'aside',
])
const READABILITY_DROPPED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg'])

const languageOf = (element: DomNode): string => {
  const first = element.getAttribute('class')
  const child = element.firstElementChild?.getAttribute('class')
  if (first === null && (child === null || child === undefined)) return ''
  const className = `${first ?? ''} ${child ?? ''}`
  const match = className.match(/(?:language|lang)-([\w+#-]+)/)
  return match?.[1] ?? ''
}

const collectTableRows = (node: DomNode, rows: DomNode[]): void => {
  for (const child of node.children) {
    const tag = child.tagName.toLowerCase()
    if (tag === 'tr') rows.push(child)
    else if (tag !== 'td' && tag !== 'th' && tag !== 'caption' && tag !== 'colgroup')
      collectTableRows(child, rows)
  }
}

const normalizeRendered = (raw: string): string =>
  raw
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

class MarkdownWriter {
  private readonly out: string[] = []
  private readonly base: string
  private readonly collector: LinkCollector
  private readonly dropped: ReadonlySet<string>
  constructor(base: string, collector: LinkCollector, dropped: ReadonlySet<string>) {
    this.base = base
    this.collector = collector
    this.dropped = dropped
  }

  render(root: DomNode): string {
    for (const child of root.childNodes) this.block(child, '')
    return normalizeRendered(this.out.join(''))
  }

  private trailingNewlines = 0
  private empty = true

  private append(text: string): void {
    const len = text.length
    if (len === 0) return
    this.out.push(text)
    this.empty = false
    let trailing = 0
    while (trailing < len && text.charCodeAt(len - 1 - trailing) === 10) trailing += 1
    this.trailingNewlines = trailing === len ? this.trailingNewlines + trailing : trailing
  }

  private ensureBlank(): void {
    if (this.empty || this.trailingNewlines >= 2) return
    this.append(this.trailingNewlines === 1 ? '\n' : '\n\n')
  }

  private inlineChildren(node: DomNode): string {
    let out = ''
    for (const child of node.childNodes) {
      const piece = this.inline(child)
      if (piece !== '') out += piece
    }
    return out
  }

  private inline(node: DomNode): string {
    if (node.nodeType === 3) {
      const raw = node.textContent
      return raw === null || raw === '' ? '' : raw.replace(WHITESPACE_RUN, ' ')
    }
    if (node.nodeType !== 1) return ''
    const tag = node.tagName.toLowerCase()
    if (this.dropped.has(tag)) return ''
    switch (tag) {
      case 'br':
        return '\n'
      case 'code':
      case 'kbd':
      case 'samp': {
        const code = (node.textContent ?? '').replace(WHITESPACE_RUN, ' ').trim()
        return code === '' ? '' : `\`${code.replaceAll('`', '\\`')}\``
      }
      case 'strong':
      case 'b': {
        const inner = this.inlineChildren(node).trim()
        return inner === '' ? '' : `**${inner}**`
      }
      case 'em':
      case 'i': {
        const inner = this.inlineChildren(node).trim()
        return inner === '' ? '' : `*${inner}*`
      }
      case 'a': {
        const inner = this.inlineChildren(node).replace(WHITESPACE_RUN, ' ').trim()
        const href = node.getAttribute('href')
        if (href === null || href === '' || href.startsWith('#')) return inner
        const url = this.collector.add(inner, href, this.base)
        if (url === undefined) return inner
        return inner === '' ? `<${url}>` : `[${inner}](${url})`
      }
      case 'img': {
        const alt = (node.getAttribute('alt') ?? '').trim()
        const src = node.getAttribute('src')
        const url = src === null ? undefined : absolute(src, this.base)
        return url === undefined ? alt : `![${alt}](${url})`
      }
      default: {
        const inner = this.inlineChildren(node)
        return BLOCK_TAGS.has(tag) ? `\n${inner}\n` : inner
      }
    }
  }

  private block(node: DomNode, listIndent: string): void {
    if (node.nodeType === 3) {
      const raw = node.textContent
      if (raw === null || raw === '') return
      const text = raw.replace(WHITESPACE_RUN, ' ')
      if (text.trim() !== '') this.append(text)
      return
    }
    if (node.nodeType !== 1) return
    const tag = node.tagName.toLowerCase()
    if (this.dropped.has(tag)) return
    switch (tag) {
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const text = this.inline(node).replace(WHITESPACE_RUN, ' ').trim()
        if (text === '') return
        this.ensureBlank()
        this.append(`${'#'.repeat(Number(tag[1]))} ${text}\n\n`)
        return
      }
      case 'p': {
        const text = this.inline(node).trim()
        if (text === '') return
        this.ensureBlank()
        this.append(`${text}\n\n`)
        return
      }
      case 'pre': {
        const code = (node.textContent ?? '').replace(/\n$/, '')
        if (code.trim() === '') return
        this.ensureBlank()
        const fence = code.includes('```') ? '````' : '```'
        this.append(`${fence}${languageOf(node)}\n${code}\n${fence}\n\n`)
        return
      }
      case 'blockquote': {
        const inner = new MarkdownWriter(this.base, this.collector, this.dropped).render(node)
        if (inner === '') return
        this.ensureBlank()
        if (!inner.includes('\n')) {
          this.append(`> ${inner}\n\n`)
          return
        }
        this.append(
          `${inner
            .split('\n')
            .map(line => `> ${line}`.trimEnd())
            .join('\n')}\n\n`
        )
        return
      }
      case 'ul':
      case 'ol': {
        let index = 0
        let opened = false
        for (const child of node.children) {
          if (child.tagName.toLowerCase() !== 'li') continue
          if (!opened) {
            this.ensureBlank()
            opened = true
          }
          const marker = tag === 'ol' ? `${index + 1}. ` : '- '
          index += 1
          const rendered = new MarkdownWriter(this.base, this.collector, this.dropped).render(child)
          if (rendered === '') continue
          if (!rendered.includes('\n')) {
            this.append(`${listIndent}${marker}${rendered}\n`)
            continue
          }
          const pad = ' '.repeat(marker.length)
          const inner = rendered
            .split('\n')
            .map((line, lineIndex) => (lineIndex === 0 ? line : `${pad}${line}`.trimEnd()))
            .join('\n')
          this.append(`${listIndent}${marker}${inner}\n`)
        }
        if (opened) this.append('\n')
        return
      }
      case 'table': {
        const rows: DomNode[] = []
        collectTableRows(node, rows)
        if (rows.length === 0) return
        this.ensureBlank()
        for (let index = 0; index < rows.length; index += 1) {
          const row = rows[index]
          if (row === undefined) continue
          const cells: string[] = []
          for (const cell of row.children)
            cells.push(
              this.inline(cell)
                .replace(WHITESPACE_RUN, ' ')
                .replaceAll('|', String.raw`\|`)
                .trim()
            )
          this.append(`| ${cells.join(' | ')} |\n`)
          if (index === 0)
            this.append(
              `| ${cells.length === 0 ? '' : `---${' | ---'.repeat(cells.length - 1)}`} |\n`
            )
        }
        this.append('\n')
        return
      }
      case 'hr':
        this.ensureBlank()
        this.append('---\n\n')
        return
      case 'dt': {
        const text = this.inline(node).trim()
        if (text !== '') {
          this.ensureBlank()
          this.append(`**${text}**\n`)
        }
        return
      }
      case 'dd': {
        const text = this.inline(node).trim()
        if (text !== '') this.append(`: ${text}\n\n`)
        return
      }
      default: {
        if (
          BLOCK_TAGS.has(tag) ||
          tag === 'body' ||
          tag === 'html' ||
          tag === 'span' ||
          tag === 'div'
        ) {
          const children = node.childNodes
          let hasBlockChildren = tag === 'body' || tag === 'html'
          if (!hasBlockChildren) {
            for (const child of children) {
              if (child.nodeType === 1 && BLOCK_OR_HEADING_OR_HR.has(child.tagName.toLowerCase())) {
                hasBlockChildren = true
                break
              }
            }
          }
          if (hasBlockChildren) {
            for (const child of children) this.block(child, listIndent)
            return
          }
          const text = this.inline(node).trim()
          if (text === '') return
          this.ensureBlank()
          this.append(`${text}\n\n`)
          return
        }
        const text = this.inline(node)
        if (text.trim() !== '') this.append(text)
      }
    }
  }
}

const cleanCandidate = (value: string | null | undefined): string | undefined => {
  const text = value?.replace(WHITESPACE_RUN, ' ').trim()
  return text || undefined
}

const titleOf = (document: ReturnType<typeof Linkedom.parseHTML>['document']): string | undefined =>
  cleanCandidate(document.querySelector('meta[property="og:title"]')?.getAttribute('content')) ??
  cleanCandidate(document.querySelector('title')?.textContent) ??
  cleanCandidate(document.querySelector('h1')?.textContent)

const hasMinTrimmedChars = (
  root: DomNode,
  minChars: number,
  dropped: ReadonlySet<string>
): boolean => {
  let seenNonWs = false
  let count = 0
  let pendingWs = 0
  const walk = (node: DomNode): boolean => {
    if (node.nodeType === 3 || node.nodeType === 4) {
      const raw = node.textContent
      if (raw === null) return false
      const len = raw.length
      for (let i = 0; i < len; i += 1) {
        if (isWhitespaceAt(raw, i)) {
          if (seenNonWs) pendingWs += 1
        } else {
          seenNonWs = true
          count += pendingWs + 1
          pendingWs = 0
          if (count >= minChars) return true
        }
      }
      return false
    }
    if (node.nodeType !== 1) return false
    if (dropped.has(node.tagName.toLowerCase())) return false
    for (const child of node.childNodes) if (walk(child)) return true
    return false
  }
  return walk(root)
}

const MIN_SEMANTIC_CHARS = 200

const FULL_DOCUMENT = (html: string): string =>
  `<!doctype html><html><head></head><body>${html}</body></html>`

const parseDocument = (dom: Dom, html: string): ReturnType<Dom['parseHTML']>['document'] => {
  const { document } = dom.parseHTML(html)
  return document.documentElement?.localName === 'html' &&
    document.querySelector('html > body') !== null
    ? document
    : dom.parseHTML(FULL_DOCUMENT(html)).document
}

export const extractHtml = (dom: Dom, html: string, base: string): Extracted => {
  const document = parseDocument(dom, html)
  const title = titleOf(document)
  for (const selector of ['main', '[role="main"]', 'article']) {
    const semantic = document.querySelector(selector) ?? undefined
    if (
      semantic !== undefined &&
      hasMinTrimmedChars(asDomNode(semantic), MIN_SEMANTIC_CHARS, DROPPED_TAGS)
    ) {
      const semanticCollector = new LinkCollector()
      const text = new MarkdownWriter(base, semanticCollector, DROPPED_TAGS).render(
        asDomNode(semantic)
      )
      if (text.length >= MIN_SEMANTIC_CHARS)
        return { title, text, links: semanticCollector.shownIn(text) }
    }
  }
  const collector = new LinkCollector()
  if (document.querySelector('base[href]') === null) {
    const baseElement = document.createElement('base')
    baseElement.setAttribute('href', base)
    document.head.insertBefore(baseElement, document.head.firstChild)
  }
  let readabilityMutated = false
  if (dom.isProbablyReaderable(document, { minContentLength: 60, minScore: 10 })) {
    readabilityMutated = true
    const article = new dom.Readability<DomNode>(document, {
      serializer: asDomNode,
      keepClasses: true,
    }).parse()
    if (article?.content) {
      const text = new MarkdownWriter(base, collector, READABILITY_DROPPED_TAGS).render(
        article.content
      )
      if (text.length > 0)
        return {
          title: article.title?.trim() || title,
          text,
          links: collector.shownIn(text),
        }
    }
  }
  const fallbackDocument = readabilityMutated ? parseDocument(dom, html) : document
  const body = fallbackDocument.body ?? fallbackDocument.documentElement
  const text =
    body === null ? '' : new MarkdownWriter(base, collector, DROPPED_TAGS).render(asDomNode(body))
  return { title, text, links: collector.shownIn(text) }
}

const THIN_TEXT_CHARS = 200
const NOSCRIPT = /<noscript[\s>][\s\S]*?(javascript|enable|browser)[\s\S]*?<\/noscript>/i
export const BLOCKED_STATUSES = new Set([401, 403, 503])

export const needsRendering = (html: string, extractedText: string, status: number): boolean => {
  if (status === 429) return false
  if (BLOCKED_STATUSES.has(status)) return true
  if (extractedText.trim().length >= THIN_TEXT_CHARS) return false
  return /<script[\s>]/i.test(html) || NOSCRIPT.test(html)
}

export const loadDom: Effect.Effect<Dom> = Effect.promise(loadDomPromise)

export const extractHtmlAsync = (html: string, base: string): Effect.Effect<Extracted> =>
  Effect.map(loadDom, dom => extractHtml(dom, html, base))
