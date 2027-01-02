import { closeSync, openSync, readSync } from 'node:fs'
import { type ACItem, type Finding, MAX_FINDINGS_BYTES } from './types.ts'

export interface LoadedFindings {
  readonly acs: ACItem[]
  readonly findings: Finding[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readString = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const readNumber = (record: Record<string, unknown>, key: string): number | undefined => {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const normalizeFinding = (raw: unknown, defaultSeverity: string): Finding | undefined => {
  if (!isRecord(raw)) return undefined
  const id = readString(raw, 'id') ?? ''
  const severity = readString(raw, 'severity') ?? defaultSeverity
  const category = readString(raw, 'category')
  const path = readString(raw, 'path')
  const line = readNumber(raw, 'line')
  let title = readString(raw, 'title') ?? ''
  let detail = readString(raw, 'detail')
  const rule = readString(raw, 'rule')
  if (title === '' && detail !== undefined) {
    title = detail
    detail = undefined
  }
  const finding: {
    id: string
    severity: string
    category?: string
    path?: string
    line?: number
    title: string
    detail?: string
    rule?: string
  } = { id, severity, title }
  if (category !== undefined) finding.category = category
  if (path !== undefined) finding.path = path
  if (line !== undefined) finding.line = line
  if (detail !== undefined) finding.detail = detail
  if (rule !== undefined) finding.rule = rule
  return finding
}

const normalizeAC = (raw: unknown, index: number): ACItem | undefined => {
  if (typeof raw === 'string') {
    const text = raw.trim()
    return text === '' ? undefined : { id: `AC-${index + 1}`, text }
  }
  if (!isRecord(raw)) return undefined
  const text = (readString(raw, 'text') ?? '').trim()
  if (text === '') return undefined
  const id = (readString(raw, 'id') ?? '').trim() || `AC-${index + 1}`
  const status = readString(raw, 'status')
  return status === undefined ? { id, text } : { id, text, status }
}

const readBoundedFile = (filePath: string): Buffer => {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(MAX_FINDINGS_BYTES + 1)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null)
      if (n <= 0) break
      offset += n
    }
    if (offset > MAX_FINDINGS_BYTES) {
      throw new Error(`findings file exceeds ${MAX_FINDINGS_BYTES} bytes`)
    }
    return buf.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

export function loadFindingsFile(filePath: string): LoadedFindings {
  if (filePath === '') return { acs: [], findings: [] }
  const content = readBoundedFile(filePath).toString('utf8').trim()
  if (content === '') return { acs: [], findings: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`findings json: ${message}`, { cause })
  }

  const acs: ACItem[] = []
  const findings: Finding[] = []

  if (Array.isArray(parsed)) {
    for (const raw of parsed) {
      const item = normalizeFinding(raw, '')
      if (item !== undefined) findings.push(item)
    }
  } else if (isRecord(parsed)) {
    const rawACs: unknown[] = []
    if (Array.isArray(parsed.acs)) rawACs.push(...(parsed.acs as readonly unknown[]))
    if (Array.isArray(parsed.acceptance_criteria)) {
      rawACs.push(...(parsed.acceptance_criteria as readonly unknown[]))
    }
    for (let i = 0; i < rawACs.length; i += 1) {
      const ac = normalizeAC(rawACs[i], i)
      if (ac !== undefined) acs.push(ac)
    }
    if (Array.isArray(parsed.findings)) {
      for (const raw of parsed.findings) {
        const item = normalizeFinding(raw, '')
        if (item !== undefined) findings.push(item)
      }
    }
    if (Array.isArray(parsed.consider)) {
      for (const raw of parsed.consider) {
        const item = normalizeFinding(raw, 'consider')
        if (item !== undefined) findings.push(item)
      }
    }
    if (Array.isArray(parsed.smell)) {
      for (const raw of parsed.smell) {
        const item = normalizeFinding(raw, 'smell')
        if (item !== undefined) findings.push(item)
      }
    }
    if (Array.isArray(parsed.rule_proposals)) {
      for (const raw of parsed.rule_proposals) {
        const item = normalizeFinding(raw, 'rule-proposal')
        if (item !== undefined) findings.push(item)
      }
    }
  }

  const normalizedFindings: Finding[] = []
  for (let index = 0; index < findings.length; index += 1) {
    const finding = findings[index]
    if (finding === undefined) continue
    normalizedFindings.push({
      ...finding,
      id: finding.id === '' ? `F-${index + 1}` : finding.id,
      severity: finding.severity === '' ? 'act_on' : finding.severity,
    })
  }

  return { acs, findings: normalizedFindings }
}
