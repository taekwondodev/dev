import type * as WorkerThreads from 'node:worker_threads'
import type * as ReadabilityModule from '@mozilla/readability'
import * as Effect from 'effect/Effect'
import type * as Linkedom from 'linkedom'
import { runtimeEntryUrl } from './installation-root.ts'
import type { PageLink } from './web-documents.ts'

export interface Extracted {
  readonly title: string | undefined
  readonly text: string
  readonly links: readonly PageLink[]
}

const COLLECTED_LINKS = 500
const SNIFF_BYTES = 2048

const decoderFor = (label: string | undefined): TextDecoder => {
  if (label !== undefined)
    try {
      return new TextDecoder(label)
    } catch {}
  return new TextDecoder('utf-8')
}

export const decodeBody = (
  body: Uint8Array,
  charset: string | undefined,
  contentType: string | undefined
): string => {
  let label = charset
  if (label === undefined && (contentType === undefined || contentType.includes('html'))) {
    const head = new TextDecoder('latin1').decode(body.subarray(0, SNIFF_BYTES))
    const meta =
      head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i) ??
      head.match(/<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i)
    label = meta?.[1]?.toLowerCase()
  }
  return decoderFor(label)
    .decode(body)
    .replace(/^\uFEFF/, '')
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

const runEnd = (text: string, start: number): number => {
  const space = text.slice(start).search(/\s/)
  return space === -1 ? text.length : start + space
}

const destinationEnd = (text: string, start: number, end: number): number => {
  let open = 0
  for (let at = start; at < end; at += 1) {
    if (text[at] === '(') open += 1
    else if (text[at] === ')') {
      if (open === 0) return at
      open -= 1
    }
  }
  return end
}

const startsRun = (text: string, at: number): boolean => at === 0 || /\s/.test(text[at - 1] ?? '')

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
      this.collected.set(url, { text: text.replace(/\s+/g, ' ').trim(), url, shown: undefined })
    return url
  }
  shownIn(text: string): readonly PageLink[] {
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

export const extractText = (source: string, base: string): Extracted => {
  const text = source.trim()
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
  querySelectorAll(selector: string): Iterable<DomNode>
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

const languageOf = (element: DomNode): string => {
  const className = `${element.getAttribute('class') ?? ''} ${element.firstElementChild?.getAttribute('class') ?? ''}`
  const match = className.match(/(?:language|lang)-([\w+#-]+)/)
  return match?.[1] ?? ''
}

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
    return this.out
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  private trailingNewlines = 0
  private empty = true

  private append(text: string): void {
    if (text === '') return
    this.out.push(text)
    this.empty = false
    const match = text.match(/\n*$/)
    const trailing = match === null ? 0 : match[0].length
    this.trailingNewlines = trailing === text.length ? this.trailingNewlines + trailing : trailing
  }

  private ensureBlank(): void {
    if (this.empty || this.trailingNewlines >= 2) return
    this.append(this.trailingNewlines === 1 ? '\n' : '\n\n')
  }

  private inline(node: DomNode): string {
    if (node.nodeType === 3) return (node.textContent ?? '').replace(/\s+/g, ' ')
    if (node.nodeType !== 1) return ''
    const tag = node.tagName.toLowerCase()
    if (this.dropped.has(tag)) return ''
    const children = () => [...node.childNodes].map(child => this.inline(child)).join('')
    switch (tag) {
      case 'br':
        return '\n'
      case 'code':
      case 'kbd':
      case 'samp': {
        const code = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
        return code === '' ? '' : `\`${code.replaceAll('`', '\\`')}\``
      }
      case 'strong':
      case 'b': {
        const inner = children().trim()
        return inner === '' ? '' : `**${inner}**`
      }
      case 'em':
      case 'i': {
        const inner = children().trim()
        return inner === '' ? '' : `*${inner}*`
      }
      case 'a': {
        const inner = children().replace(/\s+/g, ' ').trim()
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
      default:
        return BLOCK_TAGS.has(tag) ? `\n${children()}\n` : children()
    }
  }

  private block(node: DomNode, listIndent: string): void {
    if (node.nodeType === 3) {
      const text = (node.textContent ?? '').replace(/\s+/g, ' ')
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
        const text = this.inline(node).replace(/\s+/g, ' ').trim()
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
        const items = [...node.children].filter(child => child.tagName.toLowerCase() === 'li')
        if (items.length === 0) return
        this.ensureBlank()
        items.forEach((item, index) => {
          const marker = tag === 'ol' ? `${index + 1}. ` : '- '
          const inner = new MarkdownWriter(this.base, this.collector, this.dropped)
            .render(item)
            .split('\n')
            .map((line, lineIndex) =>
              lineIndex === 0 ? line : `${' '.repeat(marker.length)}${line}`.trimEnd()
            )
            .join('\n')
          if (inner.trim() !== '') this.append(`${listIndent}${marker}${inner}\n`)
        })
        this.append('\n')
        return
      }
      case 'table': {
        const rows = [...node.querySelectorAll('tr')]
        if (rows.length === 0) return
        this.ensureBlank()
        rows.forEach((row, index) => {
          const cells = [...row.children].map(cell =>
            this.inline(cell)
              .replace(/\s+/g, ' ')
              .replaceAll('|', String.raw`\|`)
              .trim()
          )
          this.append(`| ${cells.join(' | ')} |\n`)
          if (index === 0) this.append(`| ${cells.map(() => '---').join(' | ')} |\n`)
        })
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
          const hasBlockChildren = [...node.children].some(
            child =>
              BLOCK_TAGS.has(child.tagName.toLowerCase()) ||
              /^h[1-6]$/.test(child.tagName.toLowerCase()) ||
              child.tagName.toLowerCase() === 'hr'
          )
          if (hasBlockChildren || tag === 'body' || tag === 'html') {
            for (const child of node.childNodes) this.block(child, listIndent)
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

const titleOf = (
  document: ReturnType<typeof Linkedom.parseHTML>['document']
): string | undefined => {
  const candidates = [
    document.querySelector('meta[property="og:title"]')?.getAttribute('content'),
    document.querySelector('title')?.textContent,
    document.querySelector('h1')?.textContent,
  ]
  for (const candidate of candidates) {
    const text = candidate?.replace(/\s+/g, ' ').trim()
    if (text) return text
  }
  return undefined
}

const MIN_SEMANTIC_CHARS = 200

export interface Dom {
  readonly parseHTML: typeof Linkedom.parseHTML
  readonly Readability: typeof ReadabilityModule.Readability
  readonly isProbablyReaderable: typeof ReadabilityModule.isProbablyReaderable
}

let cachedDom: Promise<Dom> | undefined

export const loadDom: Effect.Effect<Dom> = Effect.promise(() => {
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
})

export const extractHtml = (dom: Dom, html: string, base: string): Extracted => {
  const { document } = dom.parseHTML(html)
  if (document.querySelector('base[href]') === null) {
    const baseElement = document.createElement('base')
    baseElement.setAttribute('href', base)
    const head = document.querySelector('head') ?? document.documentElement
    head?.insertBefore(baseElement, head.firstChild)
  }
  const title = titleOf(document)
  const collector = new LinkCollector()
  for (const selector of ['main', '[role="main"]', 'article']) {
    const semantic = document.querySelector(selector) ?? undefined
    if (
      semantic !== undefined &&
      (semantic.textContent ?? '').trim().length >= MIN_SEMANTIC_CHARS
    ) {
      const text = new MarkdownWriter(base, collector, DROPPED_TAGS).render(asDomNode(semantic))
      if (text.length >= MIN_SEMANTIC_CHARS) return { title, text, links: collector.shownIn(text) }
    }
  }
  let readabilityMutated = false
  if (dom.isProbablyReaderable(document, { minContentLength: 60, minScore: 10 })) {
    readabilityMutated = true
    const article = new dom.Readability<DomNode>(document, {
      serializer: asDomNode,
      keepClasses: true,
    }).parse()
    if (article?.content) {
      const text = new MarkdownWriter(
        base,
        collector,
        new Set(['script', 'style', 'noscript', 'template', 'svg'])
      ).render(article.content)
      if (text.length > 0)
        return {
          title: article.title?.trim() || title,
          text,
          links: collector.shownIn(text),
        }
    }
  }
  const fallbackDocument = readabilityMutated ? dom.parseHTML(html).document : document
  const body = fallbackDocument.body ?? fallbackDocument.documentElement
  const text =
    body === null ? '' : new MarkdownWriter(base, collector, DROPPED_TAGS).render(asDomNode(body))
  return { title, text, links: collector.shownIn(text) }
}

const WORKER_EXTRACT_THRESHOLD = 64 * 1024
const WORKER_IDLE_MS = 30_000

interface WorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly extracted?: Extracted
  readonly error?: string
}

interface PendingExtract {
  readonly resolve: (value: Extracted) => void
  readonly reject: (error: Error) => void
}

interface ExtractWorkerState {
  readonly worker: WorkerThreads.Worker
  readonly pending: Map<number, PendingExtract>
}

let extractWorkerState: ExtractWorkerState | undefined
let extractWorkerIdle: ReturnType<typeof setTimeout> | undefined
let nextExtractId = 0

const clearWorkerIdle = (): void => {
  if (extractWorkerIdle !== undefined) {
    clearTimeout(extractWorkerIdle)
    extractWorkerIdle = undefined
  }
}

const scheduleWorkerIdle = (state: ExtractWorkerState): void => {
  if (extractWorkerState !== state) return
  clearWorkerIdle()
  if (state.pending.size > 0) return
  state.worker.unref()
  extractWorkerIdle = setTimeout(() => {
    extractWorkerIdle = undefined
    if (extractWorkerState !== state || state.pending.size > 0) return
    extractWorkerState = undefined
    void state.worker.terminate()
  }, WORKER_IDLE_MS)
  extractWorkerIdle.unref()
}

const dropWorker = (state: ExtractWorkerState, error: Error): void => {
  if (extractWorkerState === state) {
    extractWorkerState = undefined
    clearWorkerIdle()
  }
  for (const [id, waiter] of state.pending) {
    state.pending.delete(id)
    waiter.reject(error)
  }
}

const getExtractWorker = (): ExtractWorkerState => {
  if (extractWorkerState !== undefined) return extractWorkerState
  const threads: typeof WorkerThreads = process.getBuiltinModule('node:worker_threads')
  const worker = new threads.Worker(runtimeEntryUrl('web-extract-worker'))
  const state: ExtractWorkerState = { worker, pending: new Map() }
  worker.on('message', (reply: WorkerReply) => {
    const waiter = state.pending.get(reply.id)
    if (waiter === undefined) return
    state.pending.delete(reply.id)
    if (reply.ok && reply.extracted !== undefined) waiter.resolve(reply.extracted)
    else waiter.reject(new Error(reply.error ?? 'HTML extraction helper failed'))
    scheduleWorkerIdle(state)
  })
  worker.on('error', cause => {
    dropWorker(state, cause instanceof Error ? cause : new Error(String(cause)))
  })
  worker.on('exit', code => {
    if (state.pending.size > 0)
      dropWorker(state, new Error(`HTML extraction helper exited (${code})`))
    else if (extractWorkerState === state) {
      extractWorkerState = undefined
      clearWorkerIdle()
    }
  })
  worker.unref()
  extractWorkerState = state
  return state
}

const extractHtmlInWorker = (html: string, base: string): Effect.Effect<Extracted> =>
  Effect.callback<Extracted>(resume => {
    let id = 0
    let state: ExtractWorkerState
    try {
      state = getExtractWorker()
      clearWorkerIdle()
      state.worker.ref()
      nextExtractId += 1
      id = nextExtractId
      state.pending.set(id, {
        resolve: extracted => resume(Effect.succeed(extracted)),
        reject: () => resume(Effect.map(loadDom, dom => extractHtml(dom, html, base))),
      })
      state.worker.postMessage({ id, html, base }, [])
    } catch {
      resume(Effect.map(loadDom, dom => extractHtml(dom, html, base)))
      return
    }
    return Effect.sync(() => {
      state.pending.delete(id)
      scheduleWorkerIdle(state)
    })
  })

export const extractHtmlAsync = (html: string, base: string): Effect.Effect<Extracted> =>
  html.length >= WORKER_EXTRACT_THRESHOLD
    ? extractHtmlInWorker(html, base)
    : Effect.map(loadDom, dom => extractHtml(dom, html, base))

const THIN_TEXT_CHARS = 200
const NOSCRIPT = /<noscript[\s>][\s\S]*?(javascript|enable|browser)[\s\S]*?<\/noscript>/i
export const BLOCKED_STATUSES = new Set([401, 403, 429, 503])

export const needsRendering = (html: string, extractedText: string, status: number): boolean => {
  const thin = extractedText.trim().length < THIN_TEXT_CHARS
  if (BLOCKED_STATUSES.has(status)) return true
  if (!thin) return false
  return /<script[\s>]/i.test(html) || NOSCRIPT.test(html)
}
