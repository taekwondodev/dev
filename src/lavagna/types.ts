export const MAX_DIFF_BYTES = 8 * 1024 * 1024
export const MAX_FILE_BYTES = 512 * 1024
export const MAX_UNTRACKED = 40
export const MAX_DOC_BYTES = 2 * 1024 * 1024
export const MAX_FINDINGS_BYTES = 2 * 1024 * 1024
export const MAX_BENCH_BYTES = 2 * 1024 * 1024
export const MAX_BENCH_FILES = 32
export const MAX_BENCH_TOTAL_BYTES = 8 * 1024 * 1024

export type LavagnaMode = 'review' | 'spec' | 'view' | 'bench'

export interface LavagnaRequest {
  readonly mode: LavagnaMode
  readonly targets?: readonly string[]
  readonly base?: string
  readonly forceDiff?: boolean
  readonly acs?: readonly string[]
  readonly findingsPath?: string
  readonly title?: string
  readonly cwd: string
  readonly content?: string
  readonly cropRootDir?: string
  readonly sandboxed?: boolean
}

export interface VisualAsset {
  readonly path: string
  readonly contentType: string
  readonly data?: Buffer
}

export interface FrameBundle {
  readonly key: string
  readonly entry: string
  readonly files: ReadonlyMap<string, VisualAsset>
}

export interface LavagnaBundle {
  readonly payload: LavagnaPayload
  readonly frames: ReadonlyMap<string, FrameBundle>
  readonly assets: ReadonlyMap<string, VisualAsset>
  readonly cleanup?: () => void
}

export interface Risk {
  readonly tag: string
  readonly why: string
}

export interface ACItem {
  readonly id: string
  readonly text: string
  readonly status?: string
}

export interface Finding {
  readonly id: string
  readonly severity: string
  readonly category?: string
  readonly path?: string
  readonly line?: number
  readonly title: string
  readonly detail?: string
  readonly rule?: string
}

export interface DiffLine {
  readonly kind: 'ctx' | 'add' | 'del'
  readonly oldLine?: number
  readonly newLine?: number
  readonly html?: string
  readonly raw?: string
}

export interface DiffHunk {
  readonly header: string
  readonly oldStart: number
  readonly newStart: number
  readonly lines: readonly DiffLine[]
}

export interface DiffFile {
  readonly path: string
  readonly oldPath?: string
  readonly status: 'M' | 'A' | 'D' | 'R'
  readonly adds: number
  readonly dels: number
  readonly binary?: boolean
  readonly truncated?: boolean
  readonly critical?: boolean
  readonly risks?: readonly Risk[]
  readonly findingCount?: number
  readonly hunks?: readonly DiffHunk[]
}

export interface DiffView {
  readonly range: string
  readonly files: readonly DiffFile[]
  readonly truncated?: boolean
}

export interface TOCEntry {
  readonly id: string
  readonly level: number
  readonly text: string
  readonly line: number
}

export interface DocChoiceOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly recommended?: boolean
}

export interface DocChoice {
  readonly id: string
  readonly title: string
  readonly line: number
  readonly options: readonly DocChoiceOption[]
}

export interface DocView {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly html: string
  readonly toc?: readonly TOCEntry[]
  readonly decisions?: readonly DocChoice[]
  readonly lines: number
}

export interface VisualItem {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: 'image' | 'svg' | 'html'
  readonly url: string
  readonly frameUrl?: string
  readonly group?: string
}

export interface BenchRun {
  readonly id: string
  readonly label: string
  readonly note?: string
}

export interface BenchMetric {
  readonly id: string
  readonly label: string
  readonly unit?: string
  readonly better?: 'higher' | 'lower' | ''
  readonly target?: number
  readonly targetLabel?: string
  readonly values: Readonly<Record<string, number>>
}

export interface BenchCase {
  readonly id: string
  readonly label: string
  readonly status?: Readonly<Record<string, string>>
  readonly note?: Readonly<Record<string, string>>
}

export interface BenchView {
  readonly title?: string
  readonly summary?: string
  readonly runs: readonly BenchRun[]
  readonly baseline?: string
  readonly compare?: string
  readonly winner?: string
  readonly metrics: readonly BenchMetric[]
  readonly cases?: readonly BenchCase[]
  readonly source?: 'json' | 'csv' | 'jsonl' | 'go-bench'
}

export interface LavagnaPayload {
  readonly title: string
  readonly titleExplicit?: boolean
  readonly repo?: string
  readonly branch?: string
  readonly range?: string
  readonly acs?: readonly ACItem[]
  readonly findings?: readonly Finding[]
  readonly diff?: DiffView
  readonly docs?: readonly DocView[]
  readonly visuals?: readonly VisualItem[]
  readonly bench?: BenchView
}

export interface DiffComment {
  readonly path: string
  readonly side?: 'new' | 'old'
  readonly lines: string
  readonly tag?: string
  readonly comment: string
}

export interface DocComment {
  readonly file: string
  readonly lines?: string
  readonly quote?: string
  readonly tag?: string
  readonly comment: string
}

export interface BenchComment {
  readonly metric?: string
  readonly run?: string
  readonly case?: string
  readonly tag?: string
  readonly comment: string
}

export interface VisualPin {
  readonly target: string
  readonly x: number
  readonly y: number
  readonly w?: number
  readonly h?: number
  readonly selector?: string
  readonly tag?: string
  readonly comment: string
  readonly crop?: string
}

export interface FindingDecision {
  readonly decision: 'fix' | 'waive' | 'defer' | 'dismiss'
  readonly note?: string
}

export interface LavagnaResult {
  readonly lavagna: 'review' | 'cancel' | 'timeout'
  readonly verdict?: 'approve' | 'changes' | 'comment'
  readonly note?: string
  readonly diff?: readonly DiffComment[]
  readonly doc?: readonly DocComment[]
  readonly choices?: Readonly<Record<string, string>>
  readonly visual?: readonly VisualPin[]
  readonly bench?: readonly BenchComment[]
  readonly pick?: string
  readonly picks?: Readonly<Record<string, string>>
  readonly findings?: Readonly<Record<string, FindingDecision>>
  readonly acs?: Readonly<Record<string, string>>
}
