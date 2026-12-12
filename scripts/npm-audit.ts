import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText } from '../src/core/error-text.ts'
import { run } from './checkout.ts'
import { withoutFinalPeriod } from './report.ts'

const severities = ['critical', 'high', 'moderate', 'low', 'info'] as const
export type Severity = (typeof severities)[number]

const severityRank = (severity: Severity): number => severities.indexOf(severity)

const AuditReport = Schema.fromJsonString(
  Schema.Struct({
    vulnerabilities: Schema.Record(
      Schema.String,
      Schema.Struct({ severity: Schema.Literals(severities) })
    ),
  })
)

const AuditFailure = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ error: Schema.Struct({ summary: Schema.NonEmptyString }) }),
    Schema.Struct({ message: Schema.String }),
  ])
)

export type AuditSummary =
  | {
      readonly kind: 'report'
      readonly bySeverity: readonly {
        readonly severity: Severity
        readonly packages: readonly string[]
      }[]
    }
  | { readonly kind: 'unavailable'; readonly reason: string }

export interface AuditFinding {
  readonly package: string
  readonly severity: Severity
}

export interface AuditSeverityChange {
  readonly package: string
  readonly from: Severity
  readonly to: Severity
}

export type AuditDelta =
  | {
      readonly kind: 'delta'
      readonly added: readonly AuditFinding[]
      readonly worsened: readonly AuditSeverityChange[]
      readonly resolved: readonly AuditFinding[]
      readonly unchangedCount: number
    }
  | { readonly kind: 'unavailable'; readonly reason: string }

const flattenAudit = (
  audit: Extract<AuditSummary, { readonly kind: 'report' }>
): Map<string, Severity> => {
  const map = new Map<string, Severity>()
  for (const { severity, packages } of audit.bySeverity)
    for (const name of packages) map.set(name, severity)
  return map
}

export const diffAudit = (baseline: AuditSummary, candidate: AuditSummary): AuditDelta => {
  if (candidate.kind === 'unavailable') return { kind: 'unavailable', reason: candidate.reason }
  if (baseline.kind === 'unavailable')
    return { kind: 'unavailable', reason: `baseline ${baseline.reason}` }
  const before = flattenAudit(baseline)
  const after = flattenAudit(candidate)
  const added: AuditFinding[] = []
  const worsened: AuditSeverityChange[] = []
  const resolved: AuditFinding[] = []
  let unchangedCount = 0
  for (const [pkg, severity] of after) {
    const previous = before.get(pkg)
    if (previous === undefined) added.push({ package: pkg, severity })
    else if (severityRank(severity) < severityRank(previous))
      worsened.push({ package: pkg, from: previous, to: severity })
    else unchangedCount += 1
  }
  for (const [pkg, severity] of before) {
    if (!after.has(pkg)) resolved.push({ package: pkg, severity })
  }
  const byRankThenName = (a: AuditFinding, b: AuditFinding) =>
    severityRank(a.severity) - severityRank(b.severity) || a.package.localeCompare(b.package)
  added.sort(byRankThenName)
  resolved.sort(byRankThenName)
  worsened.sort(
    (a, b) => severityRank(a.to) - severityRank(b.to) || a.package.localeCompare(b.package)
  )
  return { kind: 'delta', added, worsened, resolved, unchangedCount }
}

export const auditRow = (audit: AuditSummary): string => {
  if (audit.kind === 'unavailable') return `unavailable: ${audit.reason}`
  if (audit.bySeverity.length === 0) return 'no known vulnerabilities'
  return audit.bySeverity
    .map(({ severity, packages }) => `${packages.length} ${severity}: ${packages.join(', ')}`)
    .join('; ')
}

export const auditDeltaRow = (delta: AuditDelta): string => {
  if (delta.kind === 'unavailable') return `unavailable: ${delta.reason}`
  const parts: string[] = []
  if (delta.added.length > 0)
    parts.push(
      `new: ${delta.added.map(finding => `${finding.package} (${finding.severity})`).join(', ')}`
    )
  if (delta.worsened.length > 0)
    parts.push(
      `worsened: ${delta.worsened.map(change => `${change.package} (${change.from}->${change.to})`).join(', ')}`
    )
  if (delta.resolved.length > 0)
    parts.push(`resolved: ${delta.resolved.map(finding => finding.package).join(', ')}`)
  if (parts.length === 0)
    return delta.unchangedCount === 0
      ? 'no known vulnerabilities'
      : `no new vulnerabilities (${delta.unchangedCount} unchanged)`
  if (delta.unchangedCount > 0) parts.push(`${delta.unchangedCount} unchanged`)
  return parts.join('; ')
}

const oneLine = (text: string): string => withoutFinalPeriod(text.replace(/\s*\n\s*/g, ' '))

export const auditAt = (directory: string, scope: 'production' | 'all') =>
  run('npm', ['audit', '--json', ...(scope === 'production' ? ['--omit=dev'] : [])], {
    cwd: directory,
    exitCodes: [0, 1],
  }).pipe(
    Effect.flatMap(({ stdout }) =>
      Schema.decodeEffect(AuditReport)(stdout).pipe(
        Effect.map((report): AuditSummary => ({
          kind: 'report',
          bySeverity: severities.flatMap(severity => {
            const packages = Object.entries(report.vulnerabilities)
              .filter(([, vulnerability]) => vulnerability.severity === severity)
              .map(([name]) => name)
              .toSorted()
            return packages.length > 0 ? [{ severity, packages }] : []
          }),
        })),
        Effect.catch(decodeError =>
          Schema.decodeEffect(AuditFailure)(stdout).pipe(
            Effect.map(npmError =>
              'error' in npmError ? npmError.error.summary : npmError.message
            ),
            Effect.orElseSucceed(() => errorText(decodeError)),
            Effect.map((reason): AuditSummary => ({ kind: 'unavailable', reason: oneLine(reason) }))
          )
        )
      )
    ),
    Effect.catch(error =>
      Effect.succeed<AuditSummary>({ kind: 'unavailable', reason: oneLine(errorText(error)) })
    )
  )
