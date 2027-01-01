import { readdirSync } from 'node:fs'

export interface TecaDoctorCheck {
  readonly name: string
  readonly status: 'ok' | 'warn' | 'fail'
  readonly summary: string
  readonly hint?: string
}

export interface TecaDoctorReport {
  readonly checks: readonly TecaDoctorCheck[]
  readonly passed: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isDoctorStatus = (value: unknown): value is TecaDoctorCheck['status'] =>
  value === 'ok' || value === 'warn' || value === 'fail'

export const parseTecaDoctorJson = (raw: string): TecaDoctorReport | undefined => {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed) || typeof parsed.passed !== 'boolean' || !Array.isArray(parsed.checks))
      return undefined
    const checks: TecaDoctorCheck[] = []
    for (const entry of parsed.checks) {
      if (
        !isRecord(entry) ||
        typeof entry.name !== 'string' ||
        !isDoctorStatus(entry.status) ||
        typeof entry.summary !== 'string'
      )
        return undefined
      const hint =
        typeof entry.hint === 'string' && entry.hint.trim() !== '' ? entry.hint.trim() : undefined
      checks.push({
        name: entry.name,
        status: entry.status,
        summary: entry.summary,
        ...(hint === undefined ? {} : { hint }),
      })
    }
    return { checks, passed: parsed.passed }
  } catch {
    return undefined
  }
}

export const hasAppleProjectMarkers = (cwd: string): boolean => {
  try {
    const entries = readdirSync(cwd)
    return entries.some(
      entry =>
        entry === 'Package.swift' || entry.endsWith('.xcodeproj') || entry.endsWith('.xcworkspace')
    )
  } catch (cause) {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
    if (code === 'ENOENT' || code === 'EACCES') return false
    return false
  }
}
