import { readdirSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative } from 'node:path'
import { isBenchPath, loadBench } from './bench.ts'
import { classifyDiffFiles } from './critical.ts'
import { loadFindingsFile } from './findings.ts'
import { discoverGitRoot, loadGitDiff } from './git.ts'
import { highlightLine } from './highlight.ts'
import { loadMarkdownDoc, renderMarkdownDoc } from './markdown.ts'
import type {
  ACItem,
  BenchView,
  DiffFile,
  DiffView,
  DocView,
  Finding,
  FrameBundle,
  LavagnaBundle,
  LavagnaPayload,
  LavagnaRequest,
  VisualAsset,
  VisualItem,
} from './types.ts'
import { isVisualPath, loadVisualTargets } from './visual.ts'

const DOC_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt'])
const BENCH_EXTS = new Set(['.json', '.jsonl', '.ndjson', '.csv', '.tsv'])

const listBenchDir = (dir: string): string[] => {
  const entries = readdirSync(dir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const full = join(dir, entry.name)
    if (isBenchPath(full)) out.push(full)
  }
  out.sort((left, right) => left.localeCompare(right))
  if (out.length === 0) {
    throw new Error(`No benchmark files found in ${dir}`)
  }
  return out
}

const attachFindingCounts = (diff: DiffView, findings: readonly Finding[]): DiffView => {
  if (findings.length === 0) return diff
  const counts = new Map<string, number>()
  for (const finding of findings) {
    if (finding.path === undefined || finding.path === '') continue
    counts.set(finding.path, (counts.get(finding.path) ?? 0) + 1)
  }
  if (counts.size === 0) return diff
  const files: DiffFile[] = diff.files.map(file => {
    const count = counts.get(file.path)
    return count !== undefined && count > 0 ? { ...file, findingCount: count } : file
  })
  return { ...diff, files }
}

const buildTitle = (
  explicit: string | undefined,
  payload: Omit<LavagnaPayload, 'title'>
): string => {
  const trimmed = explicit?.trim() ?? ''
  if (trimmed.length > 0) return trimmed
  const parts: string[] = []
  if (payload.diff !== undefined) {
    parts.push(payload.repo === undefined || payload.repo === '' ? 'Diff' : payload.repo)
  }
  if (payload.docs !== undefined) {
    if (payload.docs.length === 1) {
      const [first] = payload.docs
      if (first !== undefined) parts.push(first.title)
    } else if (payload.docs.length > 1) {
      parts.push(`${payload.docs.length} documents`)
    }
  }
  if (payload.visuals !== undefined) {
    if (payload.visuals.length === 1) {
      const [first] = payload.visuals
      if (first !== undefined) parts.push(first.name)
    } else if (payload.visuals.length > 1) {
      parts.push(`${payload.visuals.length} visuals`)
    }
  }
  if (payload.bench !== undefined) {
    const benchTitle = payload.bench.title?.trim() ?? ''
    parts.push(benchTitle.length > 0 ? benchTitle : 'Benchmarks')
  }
  return parts.length > 0 ? parts.join(' · ') : 'Lavagna Review'
}

const displayPathFor = (cwd: string, absPath: string): string => {
  const rel = relative(cwd, absPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : basename(absPath)
}

const TECA_TMP_HINT =
  'Note: inside teca VM, /tmp is VM-local and not visible to host lavagna; write files inside the checkout or with the host write tool.'

const isTempPath = (filePath: string): boolean =>
  filePath.startsWith('/tmp/') ||
  filePath.startsWith('/private/tmp/') ||
  filePath.startsWith('/var/folders/')

const sandboxTempHint = (request: LavagnaRequest, filePath: string): string =>
  request.sandboxed === true && isTempPath(filePath) ? ` ${TECA_TMP_HINT}` : ''

export function loadLavagnaBundle(request: LavagnaRequest): LavagnaBundle {
  const { cwd, mode } = request
  const docTargets: string[] = []
  const visualTargets: string[] = []
  const benchTargets: string[] = []
  const trimmedBase = request.base?.trim()
  let base = trimmedBase === '' ? undefined : trimmedBase
  let wantDiff = request.forceDiff === true || (mode === 'review' && base !== undefined)
  let gitRootCached: string | undefined | null = null
  const getGitRoot = (): string | undefined => {
    if (gitRootCached === null) gitRootCached = discoverGitRoot(cwd)
    return gitRootCached
  }

  for (const rawTarget of request.targets ?? []) {
    const abs = isAbsolute(rawTarget) ? rawTarget : join(cwd, rawTarget)
    let info: ReturnType<typeof statSync> | undefined
    try {
      info = statSync(abs)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (
        code === 'ENOENT' &&
        mode === 'review' &&
        base === undefined &&
        !isAbsolute(rawTarget) &&
        !rawTarget.startsWith('-') &&
        getGitRoot() !== undefined
      ) {
        base = rawTarget
        wantDiff = true
        continue
      }
      const hint = code === 'ENOENT' ? sandboxTempHint(request, abs) : ''
      throw new Error(
        `Target "${rawTarget}" cannot be read: ${error instanceof Error ? error.message : String(error)}${hint}`,
        { cause: error }
      )
    }

    if (info.isDirectory()) {
      if (mode === 'bench') {
        benchTargets.push(...listBenchDir(abs))
      } else {
        visualTargets.push(abs)
      }
      continue
    }

    const ext = extname(abs).toLowerCase()
    if (mode === 'bench' || (mode === 'review' && BENCH_EXTS.has(ext))) {
      benchTargets.push(abs)
    } else if (mode === 'view' || isVisualPath(abs)) {
      visualTargets.push(abs)
    } else if (mode === 'spec' || DOC_EXTS.has(ext)) {
      docTargets.push(abs)
    } else {
      throw new Error(
        `Unsupported target "${rawTarget}" (supported: .md, .json, .jsonl, .csv, .tsv, images, .svg, .html, or directory)`
      )
    }
  }

  const hasInlineContent = request.content !== undefined && request.content.trim().length > 0
  if (
    docTargets.length === 0 &&
    visualTargets.length === 0 &&
    benchTargets.length === 0 &&
    !wantDiff
  ) {
    if (mode === 'spec') {
      if (!hasInlineContent) {
        throw new Error('lavagna spec requires a Markdown file path or inline content')
      }
    } else if (mode === 'view') {
      throw new Error('lavagna view requires one or more image, SVG, HTML, or directory paths')
    } else if (mode === 'bench') {
      if (!hasInlineContent) {
        throw new Error('lavagna bench requires a benchmark file or inline content')
      }
    } else {
      wantDiff = true
    }
  }

  const acs: ACItem[] = []
  let findings: Finding[] = []
  if (request.findingsPath !== undefined && request.findingsPath !== '') {
    const absFindings = isAbsolute(request.findingsPath)
      ? request.findingsPath
      : join(cwd, request.findingsPath)
    let loaded: ReturnType<typeof loadFindingsFile>
    try {
      loaded = loadFindingsFile(absFindings)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT') {
        const hint = sandboxTempHint(request, absFindings)
        if (hint !== '') {
          throw new Error(
            `Findings file "${request.findingsPath}" cannot be read: ${error instanceof Error ? error.message : String(error)}${hint}`,
            { cause: error }
          )
        }
      }
      throw error
    }
    acs.push(...loaded.acs)
    findings = [...loaded.findings]
  }
  if (request.acs !== undefined) {
    for (const text of request.acs) {
      const trimmed = text.trim()
      if (trimmed.length === 0) continue
      acs.push({ id: `AC-${acs.length + 1}`, text: trimmed })
    }
  }

  let repo: string | undefined
  let branch: string | undefined
  let range: string | undefined
  let diff: DiffView | undefined
  if (wantDiff) {
    const loadedDiff = loadGitDiff(cwd, base, highlightLine)
    ;({ repo, branch } = loadedDiff)
    ;({ range } = loadedDiff.diff)
    const classifiedFiles = classifyDiffFiles(loadedDiff.gitRoot ?? cwd, loadedDiff.diff.files)
    diff = attachFindingCounts({ ...loadedDiff.diff, files: classifiedFiles }, findings)
  }

  let docs: DocView[] | undefined
  if (docTargets.length > 0) {
    docs = docTargets.map((absPath, idx) =>
      loadMarkdownDoc(`doc-${idx + 1}`, absPath, displayPathFor(cwd, absPath))
    )
  } else if (mode === 'spec' && hasInlineContent && request.content !== undefined) {
    docs = [renderMarkdownDoc('doc-1', 'spec.md', request.content)]
  }

  let visuals: VisualItem[] | undefined
  let assets: ReadonlyMap<string, VisualAsset> = new Map()
  let frames: ReadonlyMap<string, FrameBundle> = new Map()
  if (visualTargets.length > 0) {
    const loadedVisuals = loadVisualTargets(visualTargets, cwd)
    ;({ visuals, assets, frames } = loadedVisuals)
  }

  let bench: BenchView | undefined
  if (benchTargets.length > 0) {
    bench = loadBench(benchTargets, cwd)
  } else if (mode === 'bench' && hasInlineContent && request.content !== undefined) {
    bench = loadBench([], cwd, request.content)
  }

  const basePayload: Omit<LavagnaPayload, 'title'> = {
    ...(request.title !== undefined && request.title.trim().length > 0
      ? { titleExplicit: true }
      : {}),
    ...(repo === undefined || repo === '' ? {} : { repo }),
    ...(branch === undefined || branch === '' ? {} : { branch }),
    ...(range === undefined || range === '' ? {} : { range }),
    ...(acs.length > 0 ? { acs } : {}),
    ...(findings.length > 0 ? { findings } : {}),
    ...(diff === undefined ? {} : { diff }),
    ...(docs !== undefined && docs.length > 0 ? { docs } : {}),
    ...(visuals !== undefined && visuals.length > 0 ? { visuals } : {}),
    ...(bench === undefined ? {} : { bench }),
  }

  const payload: LavagnaPayload = {
    title: buildTitle(request.title, basePayload),
    ...basePayload,
  }

  return { payload, frames, assets }
}
