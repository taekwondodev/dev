import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import {
  MAX_BENCH_BYTES,
  MAX_BENCH_FILES,
  MAX_BENCH_TOTAL_BYTES,
  type BenchCase,
  type BenchMetric,
  type BenchRun,
  type BenchView,
} from './types.ts'

interface BenchFile {
  readonly name: string
  readonly stem: string
  readonly ext: string
  readonly text: string
}

interface MutableBench {
  title: string
  summary: string
  baseline: string
  compare: string
  winner: string
  runs: BenchRun[]
  metrics: MutableMetric[]
  cases: MutableCase[]
  source: 'json' | 'csv' | 'jsonl' | 'go-bench'
}

interface MutableMetric {
  id: string
  label: string
  unit: string
  better: 'higher' | 'lower' | ''
  target?: number
  targetLabel?: string
  values: Record<string, number>
}

interface MutableCase {
  id: string
  label: string
  status?: Record<string, string>
  note?: Record<string, string>
}

interface Accumulator {
  sum: number
  count: number
  unit: string
}

const wordSet = (s: string): ReadonlySet<string> => new Set(s.split(' '))
const BENCH_EXTS = wordSet('.json .jsonl .ndjson .csv .tsv')
const GO_BENCH_LINE_RE = /^Benchmark(\S+?)(?:-(\d+))?\s+\d+\s+(.+)$/
const SEQ_VERSION_RE = /^v?\d+\.\d+/
const PAREN_UNIT_RE = /^(.+?)\s*\(([^()]+)\)\s*$/

const BASELINE_NAMES = wordSet('baseline base control old before')
const LOWER_UNITS = wordSet('ns/op b/op allocs/op ms us µs μs ns s sec mb kb gb b $ usd')
const HIGHER_UNITS = wordSet('fps rps qps')
const LOWER_TOKENS = wordSet(
  'latency duration time stddev mem memory alloc allocs tokens cost price error errors fail retry retries loss p50 p95 p99'
)
const HIGHER_TOKENS = wordSet('pass accuracy acc fps throughput rps qps success')
const HYPERFINE_COLS = wordSet('mean stddev median user system min max')
const UNIT_SUFFIXES = [
  '_ms:ms',
  '_us:us',
  '_ns:ns',
  '_mb:MB',
  '_kb:KB',
  '_gb:GB',
  '_usd:USD',
  '_sec:s',
  '_s:s',
  '_pct:%',
] as const

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asTrimmedString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function firstString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const s = asTrimmedString(obj[k])
    if (s !== '') return s
  }
  return ''
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code
  }
  return undefined
}

function readBounded(filePath: string, maxBytes: number): Buffer {
  const stat = lstatSync(filePath)
  if (stat.isSymbolicLink()) throw new Error(`symlinks are not allowed: "${filePath}"`)
  if (!stat.isFile()) throw new Error(`bench target "${filePath}" is not a regular file`)
  const fd = openSync(filePath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > maxBytes) throw new Error(`bench file "${filePath}" exceeds ${maxBytes} bytes`)
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return Buffer.concat(chunks)
  } finally {
    closeSync(fd)
  }
}

function parseGoBenchPairs(rest: string): { val: number; unit: string }[] {
  const fields = rest.trim().split(/\s+/).filter(Boolean)
  const out: { val: number; unit: string }[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const num = Number(fields[i])
    const unit = fields[i + 1]
    if (!Number.isFinite(num) || unit === undefined) break
    out.push({ val: num, unit })
  }
  return out
}

function looksLikeGoBench(text: string): boolean {
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const m = GO_BENCH_LINE_RE.exec(raw.trim())
    if (m && parseGoBenchPairs(m[3] ?? '').length > 0) return true
  }
  return false
}

export function isBenchPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  if (BENCH_EXTS.has(ext)) return true
  if (ext !== '.txt') return false
  try {
    const stat = lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return false
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.allocUnsafe(Math.min(65536, stat.size))
      const n = readSync(fd, buf, 0, buf.length, 0)
      return looksLikeGoBench(buf.subarray(0, n).toString('utf8'))
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT' || code === 'EACCES') return false
    throw err
  }
}

function normalizeBetter(raw: string): 'higher' | 'lower' | '' {
  const low = raw.trim().toLowerCase()
  if (low === 'higher' || low === 'up' || low === 'max') return 'higher'
  if (low === 'lower' || low === 'down' || low === 'min') return 'lower'
  return ''
}

function inferBetter(name: string, unit: string): 'higher' | 'lower' | '' {
  const u = unit.trim().toLowerCase()
  if (LOWER_UNITS.has(u)) return 'lower'
  if (HIGHER_UNITS.has(u)) return 'higher'
  const norm = name.trim().toLowerCase().replaceAll(/[- .]/g, '_')
  if (norm.includes('error_rate') || norm.includes('fail_rate')) return 'lower'
  if (norm.includes('pass_rate') || norm.includes('success_rate') || norm.includes('win_rate'))
    return 'higher'
  for (const tok of norm.split('_')) {
    if (LOWER_TOKENS.has(tok)) return 'lower'
    if (HIGHER_TOKENS.has(tok)) return 'higher'
  }
  return ''
}

function parseMetricHeader(raw: string): { id: string; label: string; unit: string } {
  const trimmed = raw.trim()
  const pm = PAREN_UNIT_RE.exec(trimmed)
  if (pm) {
    const label = (pm[1] ?? '').trim()
    const unit = (pm[2] ?? '').trim()
    const id = label.toLowerCase().replaceAll(/[ -]/g, '_')
    return { id, label, unit }
  }
  const low = trimmed.toLowerCase()
  for (const entry of UNIT_SUFFIXES) {
    const [suffix = '', unit = ''] = entry.split(':')
    if (low.endsWith(suffix)) return { id: trimmed, label: trimmed, unit }
  }
  return { id: trimmed, label: trimmed, unit: '' }
}

function parseNumberString(raw: string): { val: number; unit: string } | undefined {
  let s = raw.trim()
  if (s === '' || s === '-') return undefined
  const low = s.toLowerCase()
  if (low === 'null' || low === 'na' || low === 'n/a') return undefined
  let unit = ''
  if (s.startsWith('$')) {
    unit = '$'
    s = s.slice(1).trim()
  } else if (s.endsWith('%')) {
    unit = '%'
    s = s.slice(0, -1).trim()
  }
  const num = Number(s)
  if (!Number.isFinite(num)) return undefined
  return { val: num, unit }
}

function parseAnyNumber(v: unknown): { val: number; unit: string } | undefined {
  const f = asFiniteNumber(v)
  if (f !== undefined) return { val: f, unit: '' }
  if (typeof v === 'string') return parseNumberString(v)
  return undefined
}

const PASS_VALS = wordSet('true pass passed ok yes 1')
const FAIL_VALS = wordSet('false fail failed no 0')
const ERR_VALS = wordSet('error err timeout timed_out')
const SKIP_VALS = wordSet('skip skipped na n/a')

function parseCaseStatus(
  v: unknown
): { status: string; passed: boolean; counted: boolean } | undefined {
  if (typeof v === 'boolean') return { status: v ? 'pass' : 'fail', passed: v, counted: true }
  if (typeof v === 'number') {
    if (v === 1) return { status: 'pass', passed: true, counted: true }
    return v === 0 ? { status: 'fail', passed: false, counted: true } : undefined
  }
  if (typeof v === 'string') {
    const low = v.trim().toLowerCase()
    if (PASS_VALS.has(low)) return { status: 'pass', passed: true, counted: true }
    if (FAIL_VALS.has(low)) return { status: 'fail', passed: false, counted: true }
    if (ERR_VALS.has(low)) return { status: low, passed: false, counted: true }
    if (SKIP_VALS.has(low)) return { status: low, passed: false, counted: false }
  }
  return undefined
}

function rawCaseStatus(v: unknown): string {
  if (typeof v === 'boolean') return v ? 'pass' : 'fail'
  return asTrimmedString(v)
}

function isHyperfineCsv(cols: readonly string[]): boolean {
  const seen = new Set(cols.map(c => c.toLowerCase()))
  if (!seen.has('command')) return false
  for (const k of HYPERFINE_COLS) {
    if (!seen.has(k)) return false
  }
  return true
}

function slugUnit(u: string): string {
  return u
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
}

function parseCsvRows(text: string, sep: string): string[][] {
  const src = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? ''
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
    } else if (ch === sep) {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      field = ''
      if (row.some(c => c.trim() !== '')) rows.push(row)
      row = []
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    if (row.some(c => c.trim() !== '')) rows.push(row)
  }
  return rows
}

function buildFromCols(
  cols: readonly string[],
  rows: readonly Record<string, unknown>[],
  source: 'json' | 'csv' | 'jsonl'
): MutableBench {
  const findCol = (exclude: string, ...names: string[]): string => {
    for (const want of names) {
      for (const c of cols) {
        if (c !== exclude && c.toLowerCase() === want) return c
      }
    }
    return ''
  }
  const runKey =
    findCol(
      '',
      'variant',
      'run',
      'model',
      'config',
      'command',
      'name',
      'id',
      'version',
      'tag',
      'branch'
    ) ||
    (cols[0] ?? '')
  const caseKey = findCol(
    runKey,
    'task',
    'case',
    'case_id',
    'task_id',
    'benchmark',
    'eval',
    'test',
    'id'
  )
  let passKey = ''
  const passCand = findCol(runKey, 'pass', 'passed', 'ok', 'success', 'status')
  if (passCand !== '') {
    let sawStatus = false
    let sawNonStatus = false
    for (const row of rows) {
      const v = row[passCand]
      if (v === undefined || v === null) continue
      if (typeof v === 'string' && v.trim() === '') continue
      if (parseCaseStatus(v) !== undefined) sawStatus = true
      else if (parseAnyNumber(v) !== undefined) {
        sawNonStatus = true
        break
      }
    }
    if (sawStatus && !sawNonStatus) passKey = passCand
  }
  const noteKey = findCol(runKey, 'note', 'notes', 'failure_note', 'reason', 'comment')
  const hyperfine = source === 'csv' && isHyperfineCsv(cols)
  const metricCols = cols.filter(
    c => c !== runKey && c !== caseKey && c !== passKey && c !== noteKey
  )

  const bv: MutableBench = {
    title: '',
    summary: '',
    baseline: '',
    compare: '',
    winner: '',
    runs: [],
    metrics: [],
    cases: [],
    source,
  }
  const runSeen = new Set<string>()
  const caseIdx = new Map<string, number>()
  const passAcc = new Map<string, Accumulator>()
  const metricAcc = new Map<string, Map<string, Accumulator>>()

  for (const row of rows) {
    const rawRun = row[runKey]
    if (rawRun === undefined || rawRun === null) continue
    const runId = String(rawRun).trim()
    if (runId === '') continue
    if (!runSeen.has(runId)) {
      runSeen.add(runId)
      bv.runs.push({ id: runId, label: runId })
    }
    let bc: MutableCase | undefined
    if (caseKey !== '' && row[caseKey] !== undefined && row[caseKey] !== null) {
      const cid = String(row[caseKey]).trim()
      if (cid !== '') {
        let idx = caseIdx.get(cid)
        if (idx === undefined) {
          idx = bv.cases.length
          caseIdx.set(cid, idx)
          bv.cases.push({ id: cid, label: cid })
        }
        bc = bv.cases[idx]
      }
    }
    if (passKey !== '') {
      const rawPass = row[passKey]
      const parsed = parseCaseStatus(rawPass)
      if (parsed) {
        if (parsed.counted) {
          const acc = passAcc.get(runId) ?? { sum: 0, count: 0, unit: '%' }
          acc.count++
          if (parsed.passed) acc.sum++
          passAcc.set(runId, acc)
        }
        if (bc) {
          bc.status ??= {}
          bc.status[runId] = parsed.status
        }
      } else if (typeof rawPass === 'string' && bc && rawPass.trim() !== '') {
        bc.status ??= {}
        bc.status[runId] = rawPass.trim()
      }
    }
    if (noteKey !== '' && bc && row[noteKey] !== undefined && row[noteKey] !== null) {
      const note = String(row[noteKey]).trim()
      if (note !== '') {
        bc.note ??= {}
        bc.note[runId] = note
      }
    }
    for (const c of metricCols) {
      const parsed = parseAnyNumber(row[c])
      if (!parsed) continue
      let rm = metricAcc.get(c)
      if (!rm) {
        rm = new Map<string, Accumulator>()
        metricAcc.set(c, rm)
      }
      const acc = rm.get(runId) ?? { sum: 0, count: 0, unit: parsed.unit }
      acc.sum += parsed.val
      acc.count++
      rm.set(runId, acc)
    }
  }

  if (passAcc.size > 0) {
    const values: Record<string, number> = {}
    for (const [r, a] of passAcc) values[r] = (100 * a.sum) / a.count
    bv.metrics.push({ id: 'pass_rate', label: 'pass_rate', unit: '%', better: 'higher', values })
  }
  for (const c of metricCols) {
    const rm = metricAcc.get(c)
    if (!rm || rm.size === 0) continue
    const { id, label } = parseMetricHeader(c)
    let { unit } = parseMetricHeader(c)
    if (unit === '') {
      for (const r of bv.runs) {
        const a = rm.get(r.id)
        if (a && a.unit !== '') {
          ;({ unit } = a)
          break
        }
      }
    }
    let better = inferBetter(`${id} ${label}`, unit)
    if (hyperfine && HYPERFINE_COLS.has(c.toLowerCase())) {
      unit = 's'
      better = 'lower'
    }
    const values: Record<string, number> = {}
    for (const [r, a] of rm) values[r] = a.sum / a.count
    bv.metrics.push({ id, label, unit, better, values })
  }
  return bv
}

function buildFromObjects(items: readonly unknown[], source: 'json' | 'jsonl'): MutableBench {
  const rows: Record<string, unknown>[] = []
  const cols: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!isRecord(item)) throw new Error(`${source} record ${i + 1} must be an object`)
    for (const k of Object.keys(item)) {
      if (!seen.has(k)) {
        seen.add(k)
        cols.push(k)
      }
    }
    rows.push(item)
  }
  return buildFromCols(cols, rows, source)
}

function parseJsonMetric(
  key: string,
  raw: unknown,
  runs: readonly BenchRun[],
  inlineVals: ReadonlyMap<string, ReadonlyMap<string, number>>
): MutableMetric {
  if (!isRecord(raw)) throw new Error(`bench json metric "${key}" must be an object`)
  const id = firstString(raw, 'id', 'name', 'label') || key
  if (id === '') throw new Error('bench json metric missing id, name, or label')
  const label = firstString(raw, 'label', 'name') || id
  const unit = asTrimmedString(raw.unit)
  let better: 'higher' | 'lower' | ''
  if (Object.hasOwn(raw, 'better')) better = normalizeBetter(asTrimmedString(raw.better))
  else if (Object.hasOwn(raw, 'dir')) better = normalizeBetter(asTrimmedString(raw.dir))
  else if (Object.hasOwn(raw, 'direction')) better = normalizeBetter(asTrimmedString(raw.direction))
  else better = inferBetter(`${id} ${label}`, unit)
  const target = asFiniteNumber(raw.target)
  const targetLabel = firstString(raw, 'targetLabel', 'target_label')
  const values: Record<string, number> = {}
  const rv = raw.values
  if (Array.isArray(rv)) {
    for (let i = 0; i < rv.length; i++) {
      const n = asFiniteNumber(rv[i])
      const run = runs[i]
      if (n !== undefined && run) values[run.id] = n
    }
  } else if (isRecord(rv)) {
    for (const [k, v] of Object.entries(rv)) {
      const n = asFiniteNumber(v)
      if (n !== undefined) values[k] = n
    }
  } else {
    for (const r of runs) {
      const rm = inlineVals.get(r.id)
      if (!rm) continue
      const byId = rm.get(id)
      if (byId === undefined) {
        const byKey = rm.get(key)
        if (byKey !== undefined) values[r.id] = byKey
      } else values[r.id] = byId
    }
  }
  return {
    id,
    label,
    unit,
    better,
    ...(target === undefined ? {} : { target }),
    ...(targetLabel ? { targetLabel } : {}),
    values,
  }
}

function parseBenchJson(text: string): MutableBench {
  const trimmed = text.trim()
  if (trimmed === '') throw new Error('empty JSON benchmark input')
  const parsed: unknown = JSON.parse(trimmed)
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new Error('empty JSON benchmark array')
    return buildFromObjects(parsed, 'json')
  }
  if (!isRecord(parsed)) throw new Error('bench json must be an object or array')
  const bv: MutableBench = {
    title: asTrimmedString(parsed.title),
    summary: asTrimmedString(parsed.summary),
    baseline: asTrimmedString(parsed.baseline),
    compare: asTrimmedString(parsed.compare),
    winner: asTrimmedString(parsed.winner),
    runs: [],
    metrics: [],
    cases: [],
    source: 'json',
  }
  const inlineVals = new Map<string, Map<string, number>>()
  if (Array.isArray(parsed.runs)) {
    const seenRunIds = new Set<string>()
    for (const item of parsed.runs) {
      if (typeof item === 'string') {
        const s = item.trim()
        if (s === '') throw new Error('bench json run id must not be empty')
        if (seenRunIds.has(s)) throw new Error(`duplicate bench json run id "${s}"`)
        seenRunIds.add(s)
        bv.runs.push({ id: s, label: s })
        continue
      }
      if (!isRecord(item)) throw new Error('bench json run must be a string or object')
      const id = firstString(item, 'id', 'label', 'name')
      if (id === '') throw new Error('bench json run object missing id or label')
      if (seenRunIds.has(id)) throw new Error(`duplicate bench json run id "${id}"`)
      seenRunIds.add(id)
      const label = firstString(item, 'label', 'id', 'name')
      const note = firstString(item, 'note')
      bv.runs.push({ id, label, ...(note ? { note } : {}) })
      for (const [k, v] of Object.entries(item)) {
        if (k === 'id' || k === 'label' || k === 'name' || k === 'note') continue
        const num = asFiniteNumber(v)
        if (num !== undefined) {
          let rm = inlineVals.get(id)
          if (!rm) {
            rm = new Map<string, number>()
            inlineVals.set(id, rm)
          }
          rm.set(k, num)
        }
      }
    }
  }
  if (Array.isArray(parsed.metrics)) {
    for (const item of parsed.metrics)
      bv.metrics.push(parseJsonMetric('', item, bv.runs, inlineVals))
  } else if (isRecord(parsed.metrics)) {
    for (const [k, v] of Object.entries(parsed.metrics))
      bv.metrics.push(parseJsonMetric(k, v, bv.runs, inlineVals))
  }
  if (Array.isArray(parsed.cases)) {
    for (const cobj of parsed.cases) {
      if (!isRecord(cobj)) continue
      const id = firstString(cobj, 'id', 'name', 'label')
      const bc: MutableCase = { id, label: firstString(cobj, 'label', 'name', 'id') }
      const rs = Object.hasOwn(cobj, 'status') ? cobj.status : cobj.results
      if (Array.isArray(rs)) {
        bc.status = {}
        for (let i = 0; i < rs.length; i++) {
          const s = rawCaseStatus(rs[i])
          const run = bv.runs[i]
          if (s !== '' && run) bc.status[run.id] = s
        }
      } else if (isRecord(rs)) {
        bc.status = {}
        for (const [k, rv] of Object.entries(rs)) {
          const s = rawCaseStatus(rv)
          if (s !== '') bc.status[k] = s
        }
      }
      if (typeof cobj.note === 'string' && cobj.note.trim() !== '') {
        bc.note = { '': cobj.note.trim() }
      } else if (isRecord(cobj.note)) {
        bc.note = {}
        for (const [k, nv] of Object.entries(cobj.note)) {
          if (typeof nv === 'string') bc.note[k] = nv
        }
      }
      bv.cases.push(bc)
    }
  }
  return bv
}

function parseBenchJsonl(text: string): MutableBench {
  const items: unknown[] = []
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const line = raw.trim()
    if (line !== '') items.push(JSON.parse(line) as unknown)
  }
  if (items.length === 0) throw new Error('jsonl input has no records')
  return buildFromObjects(items, 'jsonl')
}

function parseBenchCsv(text: string, sep: string): MutableBench {
  const recs = parseCsvRows(text, sep)
  const headerRow = recs[0]
  if (recs.length < 2 || !headerRow || headerRow.length < 2) {
    throw new Error('csv/tsv benchmark data requires a header and at least one data row')
  }
  const headers = headerRow.map(h => h.trim())
  const rows: Record<string, unknown>[] = []
  for (let r = 1; r < recs.length; r++) {
    const rec = recs[r] ?? []
    const row: Record<string, unknown> = {}
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c]
      if (h !== undefined && c < rec.length) row[h] = rec[c]
    }
    rows.push(row)
  }
  return buildFromCols(headers, rows, 'csv')
}

function parseGoBench(files: readonly BenchFile[]): MutableBench {
  interface ParsedFile {
    runId: string
    names: string[]
    nameUnits: Map<string, string[]>
    values: Map<string, Map<string, { sum: number; count: number }>>
  }
  const parsed: ParsedFile[] = []
  const usedRuns = new Set<string>()
  for (const f of files) {
    const base = f.stem || f.name
    let runId = base
    for (let n = 2; usedRuns.has(runId); n++) runId = `${base}-${n}`
    usedRuns.add(runId)
    const pf: ParsedFile = { runId, names: [], nameUnits: new Map(), values: new Map() }
    const nameSeen = new Set<string>()
    for (const raw of f.text.replaceAll('\r\n', '\n').split('\n')) {
      const m = GO_BENCH_LINE_RE.exec(raw.trim())
      if (!m) continue
      const pairs = parseGoBenchPairs(m[3] ?? '')
      if (pairs.length === 0) continue
      const name = m[1]
      if (!name) continue
      if (!nameSeen.has(name)) {
        nameSeen.add(name)
        pf.names.push(name)
      }
      let byUnit = pf.values.get(name)
      if (!byUnit) {
        byUnit = new Map()
        pf.values.set(name, byUnit)
      }
      let units = pf.nameUnits.get(name)
      if (!units) {
        units = []
        pf.nameUnits.set(name, units)
      }
      for (const p of pairs) {
        let s = byUnit.get(p.unit)
        if (!s) {
          s = { sum: 0, count: 0 }
          byUnit.set(p.unit, s)
          units.push(p.unit)
        }
        s.sum += p.val
        s.count++
      }
    }
    if (pf.names.length === 0) throw new Error(`no go benchmark lines found in "${f.name}"`)
    parsed.push(pf)
  }

  const bv: MutableBench = {
    title: '',
    summary: '',
    baseline: '',
    compare: '',
    winner: '',
    runs: [],
    metrics: [],
    cases: [],
    source: 'go-bench',
  }
  const metricIdx = new Map<string, number>()
  if (parsed.length > 1) {
    for (const pf of parsed) {
      bv.runs.push({ id: pf.runId, label: pf.runId })
      for (const name of pf.names) {
        for (const unit of pf.nameUnits.get(name) ?? []) {
          const s = pf.values.get(name)?.get(unit)
          if (!s) continue
          const key = `${name} ${unit}`
          let idx = metricIdx.get(key)
          if (idx === undefined) {
            idx = bv.metrics.length
            metricIdx.set(key, idx)
            bv.metrics.push({
              id: key,
              label: name,
              unit,
              better: inferBetter(name, unit),
              values: {},
            })
          }
          const target = bv.metrics[idx]
          if (target) target.values[pf.runId] = s.sum / s.count
        }
      }
    }
    return bv
  }

  const pf = parsed[0]
  if (!pf) return bv
  const subs: string[] = []
  const subSeen = new Set<string>()
  for (const name of pf.names) {
    const slash = name.indexOf('/')
    if (slash !== -1) {
      const sub = name.slice(slash + 1)
      if (sub !== '' && !subSeen.has(sub)) {
        subSeen.add(sub)
        subs.push(sub)
      }
    }
  }
  if (subs.length >= 2) {
    for (const sub of subs) bv.runs.push({ id: sub, label: sub })
    for (const name of pf.names) {
      const slash = name.indexOf('/')
      if (slash === -1) continue
      const pre = name.slice(0, slash)
      const sub = name.slice(slash + 1)
      if (sub === '') continue
      for (const unit of pf.nameUnits.get(name) ?? []) {
        const s = pf.values.get(name)?.get(unit)
        if (!s) continue
        const key = `${pre} ${unit}`
        let idx = metricIdx.get(key)
        if (idx === undefined) {
          idx = bv.metrics.length
          metricIdx.set(key, idx)
          bv.metrics.push({ id: key, label: pre, unit, better: inferBetter(pre, unit), values: {} })
        }
        const target = bv.metrics[idx]
        if (target) target.values[sub] = s.sum / s.count
      }
    }
    return bv
  }
  for (const name of pf.names) {
    bv.runs.push({ id: name, label: name })
    for (const unit of pf.nameUnits.get(name) ?? []) {
      const s = pf.values.get(name)?.get(unit)
      if (!s) continue
      let idx = metricIdx.get(unit)
      if (idx === undefined) {
        idx = bv.metrics.length
        metricIdx.set(unit, idx)
        bv.metrics.push({ id: unit, label: unit, unit, better: inferBetter('', unit), values: {} })
      }
      const target = bv.metrics[idx]
      if (target) target.values[name] = s.sum / s.count
    }
  }
  return bv
}

function finalizeBench(bv: MutableBench): BenchView {
  if (bv.runs.length === 0 || bv.metrics.length === 0) {
    throw new Error('benchmark data must contain at least one run and one metric')
  }
  const runIds = new Set(bv.runs.map(r => r.id))
  let { baseline, compare } = bv
  const { winner } = bv
  const firstRun = bv.runs[0]
  const lastRun = bv.runs.at(-1)
  if (!firstRun || !lastRun) {
    throw new Error('benchmark data must contain at least one run and one metric')
  }
  if (!runIds.has(baseline)) {
    baseline = ''
    for (const r of bv.runs) {
      if (BASELINE_NAMES.has(r.id.toLowerCase()) || BASELINE_NAMES.has(r.label.toLowerCase())) {
        baseline = r.id
        break
      }
    }
    if (baseline === '') {
      const prevRun = bv.runs.at(-2)
      const allSeq =
        bv.runs.length >= 2 &&
        bv.runs.every(r => SEQ_VERSION_RE.test(r.id) || SEQ_VERSION_RE.test(r.label))
      baseline = allSeq && prevRun ? prevRun.id : firstRun.id
    }
  }
  if (!runIds.has(compare)) {
    if (winner !== '' && runIds.has(winner)) compare = winner
    else if (lastRun.id === baseline)
      compare = bv.runs.find(r => r.id !== baseline)?.id ?? firstRun.id
    else compare = lastRun.id
  }
  const usedMetrics = new Set<string>()
  const metrics: BenchMetric[] = bv.metrics.map((m, i) => {
    const base = m.id.trim() || m.label.trim() || `metric-${i + 1}`
    let id = base
    if (usedMetrics.has(id)) {
      const su = slugUnit(m.unit)
      if (su !== '' && !usedMetrics.has(`${base}_${su}`)) id = `${base}_${su}`
      else {
        for (let n = 2; usedMetrics.has(id); n++) id = `${base}_${n}`
      }
    }
    usedMetrics.add(id)
    return {
      id,
      label: m.label || id,
      ...(m.unit ? { unit: m.unit } : {}),
      ...(m.better ? { better: m.better } : {}),
      ...(m.target === undefined ? {} : { target: m.target }),
      ...(m.targetLabel === undefined ? {} : { targetLabel: m.targetLabel }),
      values: m.values,
    }
  })
  const usedCases = new Set<string>()
  const cases: BenchCase[] = bv.cases.map((c, i) => {
    const base = c.id.trim() || `case-${i + 1}`
    let id = base
    for (let n = 2; usedCases.has(id); n++) id = `${base}_${n}`
    usedCases.add(id)
    return {
      id,
      label: c.label || id,
      ...(c.status ? { status: c.status } : {}),
      ...(c.note ? { note: c.note } : {}),
    }
  })
  return {
    ...(bv.title ? { title: bv.title } : {}),
    ...(bv.summary ? { summary: bv.summary } : {}),
    runs: bv.runs,
    baseline,
    compare,
    ...(winner ? { winner } : {}),
    metrics,
    ...(cases.length > 0 ? { cases } : {}),
    source: bv.source,
  }
}

function parseAutoFormat(file: BenchFile): MutableBench {
  const trimmed = file.text.trim()
  const nl = trimmed.indexOf('\n')
  const firstLine = nl === -1 ? trimmed : trimmed.slice(0, nl)
  if (looksLikeGoBench(file.text)) return parseGoBench([file])
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const bv = parseBenchJson(trimmed)
      if (bv.runs.length > 0 && bv.metrics.length > 0) return bv
    } catch {
      if (trimmed.startsWith('{')) return parseBenchJsonl(trimmed)
      throw new Error(`invalid JSON benchmark data in "${file.name}"`)
    }
    if (trimmed.startsWith('{')) return parseBenchJsonl(trimmed)
  }
  if (trimmed !== '' && firstLine.includes('\t')) return parseBenchCsv(trimmed, '\t')
  if (trimmed !== '' && firstLine.includes(',')) return parseBenchCsv(trimmed, ',')
  throw new Error(
    `unrecognized benchmark format in "${file.name}" (supported: JSON, JSONL, CSV, TSV, go test -bench)`
  )
}

export function loadBench(
  targets: readonly string[],
  cwd: string,
  inlineContent?: string
): BenchView {
  if (inlineContent !== undefined) {
    if (Buffer.byteLength(inlineContent, 'utf8') > MAX_BENCH_BYTES) {
      throw new Error(`benchmark input exceeds ${MAX_BENCH_BYTES} bytes`)
    }
    if (inlineContent.trim() === '') throw new Error('benchmark input is empty')
    return finalizeBench(
      parseAutoFormat({ name: 'stdin', stem: 'stdin', ext: '', text: inlineContent })
    )
  }
  if (targets.length === 0) throw new Error('no benchmark inputs provided')
  if (targets.length > MAX_BENCH_FILES) {
    throw new Error(`too many benchmark files (${targets.length}, max ${MAX_BENCH_FILES})`)
  }
  const files: BenchFile[] = []
  let totalBytes = 0
  for (const t of targets) {
    const resolved = path.resolve(cwd, t)
    const buf = readBounded(resolved, MAX_BENCH_BYTES)
    totalBytes += buf.length
    if (totalBytes > MAX_BENCH_TOTAL_BYTES) {
      throw new Error(`benchmark inputs exceed ${MAX_BENCH_TOTAL_BYTES} total bytes`)
    }
    const base = path.basename(resolved)
    const ext = path.extname(base).toLowerCase()
    files.push({
      name: base,
      stem: path.basename(base, path.extname(base)),
      ext,
      text: buf.toString('utf8'),
    })
  }
  if (files.length > 1) {
    for (const f of files) {
      if (!looksLikeGoBench(f.text)) {
        throw new Error(
          `multiple benchmark files are only supported for go test -bench text output ("${f.name}" is not go-bench)`
        )
      }
    }
    return finalizeBench(parseGoBench(files))
  }
  const file = files[0]
  if (!file) throw new Error('no benchmark inputs provided')
  if (file.ext === '.json') return finalizeBench(parseBenchJson(file.text))
  if (file.ext === '.jsonl' || file.ext === '.ndjson')
    return finalizeBench(parseBenchJsonl(file.text))
  if (file.ext === '.csv') return finalizeBench(parseBenchCsv(file.text, ','))
  if (file.ext === '.tsv') return finalizeBench(parseBenchCsv(file.text, '\t'))
  return finalizeBench(parseAutoFormat(file))
}
