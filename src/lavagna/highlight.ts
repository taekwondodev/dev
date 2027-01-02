import path from 'node:path'

interface Lexicon {
  readonly comments?: readonly string[]
  readonly blocks?: readonly (readonly [string, string])[]
  readonly quotes?: string
  readonly raw?: readonly (readonly [string, string])[]
  readonly keywords?: ReadonlySet<string>
  readonly literals?: ReadonlySet<string>
  readonly rawNoEscape?: boolean
  readonly singleNoEscape?: boolean
  readonly yamlQuotes?: boolean
  readonly caseFold?: boolean
  readonly rustChars?: boolean
  readonly special: Uint8Array
}

const ASCII_WORD = new Uint8Array(128)
for (let c = 97; c <= 122; c++) ASCII_WORD[c] = 1
for (let c = 65; c <= 90; c++) ASCII_WORD[c] = 1
for (let c = 48; c <= 57; c++) ASCII_WORD[c] = 1
ASCII_WORD[95] = 1
ASCII_WORD[36] = 1

function words(s: string): ReadonlySet<string> {
  return new Set(s.split(/\s+/).filter(Boolean))
}

function makeLexicon(def: Omit<Lexicon, 'special'>): Lexicon {
  const special = new Uint8Array(128)
  for (const p of def.comments ?? []) {
    const code = p.charCodeAt(0)
    if (code < 128) special[code] = 1
  }
  for (const d of def.blocks ?? []) {
    const code = d[0].charCodeAt(0)
    if (code < 128) special[code] = 1
  }
  for (const d of def.raw ?? []) {
    const code = d[0].charCodeAt(0)
    if (code < 128) special[code] = 1
  }
  const quotes = def.quotes ?? ''
  for (let i = 0; i < quotes.length; i++) {
    const code = quotes.charCodeAt(i)
    if (code < 128) special[code] = 1
  }
  if (def.rustChars) special[39] = 1
  for (let c = 48; c <= 57; c++) special[c] = 1
  return { ...def, special }
}

const C_BLOCK: readonly (readonly [string, string])[] = [['/*', '*/']]
const C_LITERAL = words('true false null')
const JS_KEYS =
  'async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield'

const JS_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  raw: [['`', '`']],
  keywords: words(JS_KEYS),
  literals: words('true false null undefined NaN Infinity'),
})

const TS_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  raw: [['`', '`']],
  keywords: words(
    `${JS_KEYS} abstract any as asserts boolean declare enum implements infer interface is keyof namespace never number private protected public readonly satisfies string symbol type unknown`
  ),
  literals: words('true false null undefined NaN Infinity'),
})

const GO_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  raw: [['`', '`']],
  keywords: words(
    'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var any bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr'
  ),
  literals: words('true false nil iota'),
  rawNoEscape: true,
})

const PY_LEX = makeLexicon({
  comments: ['#'],
  quotes: '"\'',
  raw: [
    ['"""', '"""'],
    ["'''", "'''"],
  ],
  keywords: words(
    'and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or pass raise return try while with yield self'
  ),
  literals: words('True False None'),
})

const RS_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"',
  keywords: words(
    'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64 String Vec Option Result Box'
  ),
  literals: words('true false None Some Ok Err'),
  rustChars: true,
})

const JAVA_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  raw: [['"""', '"""']],
  keywords: words(
    'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public record return short static super switch synchronized this throw throws try var void volatile while'
  ),
  literals: C_LITERAL,
})

const KT_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  raw: [['"""', '"""']],
  keywords: words(
    'as break class continue data do else enum for fun if import in interface is object override package private protected public return sealed super this throw try typealias val var when while suspend'
  ),
  literals: C_LITERAL,
})

const SWIFT_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"',
  raw: [['"""', '"""']],
  keywords: words(
    'actor as async await break case catch class continue default defer do else enum extension fileprivate for func guard if import in init inout internal is let private protocol public return self Self static struct switch throw throws try var where while'
  ),
  literals: words('true false nil'),
})

const C_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  keywords: words(
    'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while class namespace template typename public private protected virtual override new delete this using try catch throw nullptr constexpr bool'
  ),
  literals: words('true false NULL nullptr'),
})

const CS_LEX = makeLexicon({
  comments: ['//'],
  blocks: C_BLOCK,
  quotes: '"\'',
  keywords: words(
    'abstract as async await base bool break byte case catch char class const continue decimal default delegate do double else enum event explicit extern finally fixed float for foreach if implicit in int interface internal is lock long namespace new object operator out override params private protected public readonly record ref return sealed short static string struct switch this throw try typeof uint ulong using var virtual void volatile while'
  ),
  literals: C_LITERAL,
})

const RB_LEX = makeLexicon({
  comments: ['#'],
  quotes: '"\'',
  keywords: words(
    'alias and begin break case class def do else elsif end ensure for if in module next not or redo rescue retry return self super then unless until when while yield require attr_reader attr_accessor'
  ),
  literals: words('true false nil'),
})

const PHP_LEX = makeLexicon({
  comments: ['//', '#'],
  blocks: C_BLOCK,
  quotes: '"\'',
  keywords: words(
    'abstract and array as break case catch class const continue default do echo else elseif extends final finally fn for foreach function global if implements interface instanceof namespace new or private protected public readonly return static switch throw trait try use var while'
  ),
  literals: C_LITERAL,
})

const SH_LEX = makeLexicon({
  comments: ['#'],
  quotes: '"\'',
  keywords: words(
    'if then else elif fi case esac for while until do done in function return local export readonly set unset shift exit break continue source alias and or not end begin switch'
  ),
  literals: words('true false'),
  singleNoEscape: true,
})

const DOCKERFILE_LEX = makeLexicon({
  comments: ['#'],
  quotes: '"\'',
  keywords: words(
    'from run cmd label expose env add copy entrypoint volume user workdir arg onbuild stopsignal healthcheck shell'
  ),
  caseFold: true,
})

const SQL_LEX = makeLexicon({
  comments: ['--'],
  blocks: C_BLOCK,
  quotes: '\'"',
  keywords: words(
    'select from where and or not insert into values update set delete create table index view drop alter add primary key foreign references join left right inner outer on group by order having limit offset as distinct union all case when then else end begin commit rollback transaction exists in is like returning integer text varchar boolean'
  ),
  literals: words('null true false'),
  caseFold: true,
})

const CSS_LEX = makeLexicon({
  blocks: C_BLOCK,
  quotes: '"\'',
  literals: words('important inherit initial unset none auto'),
})

const MARKUP_LEX = makeLexicon({
  blocks: [['<!--', '-->']],
  quotes: '"',
  keywords: words(
    'doctype html head body div span main section article header footer nav button input form table thead tbody tr th td pre code script style link meta svg path rect circle text g'
  ),
  caseFold: true,
})

const JSON_LEX = makeLexicon({
  quotes: '"',
  literals: C_LITERAL,
})

const YAML_LEX = makeLexicon({
  comments: ['#'],
  quotes: '"\'',
  literals: words('true false null yes no on off'),
  yamlQuotes: true,
})

const TOML_LEX = makeLexicon({
  comments: ['#'],
  quotes: '"\'',
  raw: [
    ['"""', '"""'],
    ["'''", "'''"],
  ],
  literals: words('true false'),
})

const LEXICONS: ReadonlyMap<string, Lexicon> = new Map([
  ['.go', GO_LEX],
  ['.js', JS_LEX],
  ['.mjs', JS_LEX],
  ['.cjs', JS_LEX],
  ['.jsx', JS_LEX],
  ['.ts', TS_LEX],
  ['.mts', TS_LEX],
  ['.cts', TS_LEX],
  ['.tsx', TS_LEX],
  ['.py', PY_LEX],
  ['.rs', RS_LEX],
  ['.java', JAVA_LEX],
  ['.kt', KT_LEX],
  ['.swift', SWIFT_LEX],
  ['.c', C_LEX],
  ['.h', C_LEX],
  ['.cc', C_LEX],
  ['.cpp', C_LEX],
  ['.cxx', C_LEX],
  ['.hpp', C_LEX],
  ['.cs', CS_LEX],
  ['.rb', RB_LEX],
  ['.php', PHP_LEX],
  ['.sh', SH_LEX],
  ['.bash', SH_LEX],
  ['.zsh', SH_LEX],
  ['.fish', SH_LEX],
  ['makefile', SH_LEX],
  ['dockerfile', DOCKERFILE_LEX],
  ['.sql', SQL_LEX],
  ['.css', CSS_LEX],
  ['.html', MARKUP_LEX],
  ['.htm', MARKUP_LEX],
  ['.xml', MARKUP_LEX],
  ['.svg', MARKUP_LEX],
  ['.json', JSON_LEX],
  ['.yaml', YAML_LEX],
  ['.yml', YAML_LEX],
  ['.toml', TOML_LEX],
])

const LANG_ALIASES: ReadonlyMap<string, string> = new Map([
  ['golang', 'x.go'],
  ['javascript', 'x.js'],
  ['typescript', 'x.ts'],
  ['python', 'x.py'],
  ['rust', 'x.rs'],
  ['shell', 'x.sh'],
  ['console', 'x.sh'],
  ['dockerfile', 'Dockerfile'],
  ['docker', 'Dockerfile'],
  ['makefile', 'Makefile'],
  ['make', 'Makefile'],
  ['csharp', 'x.cs'],
  ['ruby', 'x.rb'],
  ['kotlin', 'x.kt'],
])

const UNICODE_WORD_RE = /[\p{L}\p{N}_$]/u

export function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function langToFile(lang: string): string {
  const lower = lang.trim().toLowerCase()
  if (lower === '') return ''
  const mapped = LANG_ALIASES.get(lower)
  if (mapped !== undefined) return mapped
  if (lower.startsWith('.')) return `x${lower}`
  return `x.${lower}`
}

function lexiconFor(langOrPath: string): Lexicon | undefined {
  const trimmed = langOrPath.trim()
  if (trimmed === '') return undefined
  const base = path.posix.basename(trimmed.replaceAll('\\', '/')).toLowerCase()
  if (base.startsWith('dockerfile.')) return DOCKERFILE_LEX
  const ext = path.posix.extname(base)
  if (ext !== '') {
    const byExt = LEXICONS.get(ext)
    if (byExt !== undefined) return byExt
  }
  const byBase = LEXICONS.get(base)
  if (byBase !== undefined) return byBase
  const synthetic = langToFile(trimmed)
  if (synthetic === '') return undefined
  const synBase = synthetic.toLowerCase()
  const synExt = path.posix.extname(synBase)
  return LEXICONS.get(synExt) ?? LEXICONS.get(synBase)
}

function wordCharWidth(text: string, index: number): number {
  const code = text.charCodeAt(index)
  if (code < 128) {
    return ASCII_WORD[code] === 1 ? 1 : 0
  }
  const cp = text.codePointAt(index)
  if (cp === undefined) return 0
  const width = cp > 0xffff ? 2 : 1
  const ch = text.slice(index, index + width)
  return UNICODE_WORD_RE.test(ch) ? width : 0
}

function lineEndOffset(text: string, from: number): number {
  const nl = text.indexOf('\n', from)
  return nl === -1 ? text.length : nl
}

function closingIndex(
  text: string,
  start: number,
  open: string,
  close: string,
  escape: boolean
): number {
  if (!escape) {
    const idx = text.indexOf(close, start + open.length)
    return idx === -1 ? text.length : idx + close.length
  }
  for (let i = start + open.length; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i++
      continue
    }
    if (text.startsWith(close, i)) return i + close.length
  }
  return text.length
}

function matchToken(
  lx: Lexicon,
  text: string,
  i: number
): { readonly cls: string; readonly end: number } | undefined {
  for (const p of lx.comments ?? []) {
    if (text.startsWith(p, i)) {
      return { cls: 'c', end: lineEndOffset(text, i) }
    }
  }
  for (const [open, close] of lx.blocks ?? []) {
    if (text.startsWith(open, i)) {
      return { cls: 'c', end: closingIndex(text, i, open, close, false) }
    }
  }
  for (const [open, close] of lx.raw ?? []) {
    if (text.startsWith(open, i)) {
      return { cls: 's', end: closingIndex(text, i, open, close, !lx.rawNoEscape) }
    }
  }
  const ch = text[i]
  if (ch === undefined) return undefined
  if (lx.rustChars && ch === "'") {
    if (
      i + 2 < text.length &&
      text[i + 1] !== '\\' &&
      text[i + 1] !== '\n' &&
      text[i + 2] === "'"
    ) {
      return { cls: 's', end: i + 3 }
    }
    if (
      i + 3 < text.length &&
      text[i + 1] === '\\' &&
      text[i + 2] !== '\n' &&
      text[i + 3] === "'"
    ) {
      return { cls: 's', end: i + 4 }
    }
  }
  if (lx.quotes?.includes(ch)) {
    if (lx.yamlQuotes && i > 0) {
      const prev = text[i - 1]
      if (prev === undefined || !' \t\n:,[{'.includes(prev)) return undefined
    }
    let end = i + 1
    const escape = !(lx.singleNoEscape && ch === "'")
    while (end < text.length && text[end] !== ch && text[end] !== '\n') {
      if (escape && text[end] === '\\' && end + 1 < text.length && text[end + 1] !== '\n') {
        end++
      }
      end++
    }
    if (end < text.length && text[end] === ch) end++
    return { cls: 's', end }
  }
  const code = ch.charCodeAt(0)
  if (code >= 48 && code <= 57) {
    let end = i + 1
    while (end < text.length) {
      const c = text.charCodeAt(end)
      if (c === 46 && end + 1 < text.length) {
        const next = text.charCodeAt(end + 1)
        if (next >= 48 && next <= 57) {
          end++
          continue
        }
      }
      const w = wordCharWidth(text, end)
      if (w === 0) break
      end += w
    }
    return { cls: 'n', end }
  }
  return undefined
}

function highlightWithLexicon(lx: Lexicon, text: string): string {
  const parts: string[] = []
  let plain = 0
  const emit = (cls: string, tok: string): void => {
    let cursor = 0
    while (cursor < tok.length) {
      const nl = tok.indexOf('\n', cursor)
      const part = nl === -1 ? tok.slice(cursor) : tok.slice(cursor, nl)
      if (part !== '') {
        if (cls === '') parts.push(escapeHtml(part))
        else parts.push(`<span class="hl-${cls}">${escapeHtml(part)}</span>`)
      }
      if (nl === -1) return
      parts.push('\n')
      cursor = nl + 1
    }
  }
  const flush = (end: number): void => {
    if (plain < end) emit('', text.slice(plain, end))
  }
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i)
    if (code < 128 && lx.special[code] === 1) {
      const tok = matchToken(lx, text, i)
      if (tok !== undefined && tok.end > i) {
        flush(i)
        emit(tok.cls, text.slice(i, tok.end))
        i = tok.end
        plain = tok.end
        continue
      }
    }
    const w0 = wordCharWidth(text, i)
    if (w0 === 0) {
      i += code >= 0xd800 && code <= 0xdbff && i + 1 < text.length ? 2 : 1
      continue
    }
    let end = i + w0
    while (end < text.length) {
      const w = wordCharWidth(text, end)
      if (w === 0) break
      end += w
    }
    const word = text.slice(i, end)
    const lookup = lx.caseFold ? word.toLowerCase() : word
    let cls = ''
    if (lx.keywords?.has(lookup)) cls = 'k'
    else if (lx.literals?.has(lookup)) cls = 'l'
    else if (text[end] === '(') cls = 'f'
    if (cls !== '') {
      flush(i)
      emit(cls, word)
      plain = end
    }
    i = end
  }
  flush(text.length)
  return parts.join('')
}

function highlightText(langOrPath: string, text: string): string {
  const lx = lexiconFor(langOrPath)
  if (lx === undefined) return escapeHtml(text)
  return highlightWithLexicon(lx, text)
}

export function createLineHighlighter(filePath: string): (line: string) => string {
  const lx = lexiconFor(filePath)
  if (lx === undefined) return escapeHtml
  return (line: string) => highlightWithLexicon(lx, line)
}

export function highlightLine(langOrPath: string, line: string): string {
  return highlightText(langOrPath, line)
}

export function highlightBlock(lang: string, code: string): string {
  return highlightText(lang, code)
}
