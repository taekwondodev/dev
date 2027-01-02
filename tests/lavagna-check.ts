import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { renderDiagramSvg } from '../src/lavagna/diagram.ts'
import { highlightBlock } from '../src/lavagna/highlight.ts'
import { loadLavagnaBundle } from '../src/lavagna/load.ts'
import { startLavagnaServer } from '../src/lavagna/server.ts'

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const httpStatusWithHost = (port: number, path: string, hostHeader: string): Promise<number> =>
  new Promise((resolveStatus, rejectStatus) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Host: hostHeader },
      },
      res => {
        res.resume()
        res.once('end', () => resolveStatus(res.statusCode ?? 0))
      }
    )
    req.once('error', rejectStatus)
    req.end()
  })

const runGit = (cwd: string, args: readonly string[]): void => {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
}

const run = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), 'dev-lavagna-check-'))
  try {
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    runGit(repo, ['init', '-b', 'main'])
    writeFileSync(join(repo, 'main.ts'), 'export const value = 1\n')
    runGit(repo, ['add', 'main.ts'])
    runGit(repo, ['commit', '-m', 'init'])
    writeFileSync(join(repo, 'main.ts'), 'export const value = 2\nexport const added = true\n')

    const fix = join(root, 'fixtures')
    mkdirSync(fix, { recursive: true })
    const specPath = join(fix, 'spec.md')
    writeFileSync(
      specPath,
      [
        '# Architecture RFC',
        '',
        'Safe [link](https://example.com) and unsafe [xss](javascript:alert(1)).',
        '',
        '```mermaid',
        'flowchart LR',
        '  A[Lead] --> B[Lavagna!]',
        '```',
        '',
        '## Renderer {id="renderer"}',
        '- [b2] Native WKWebView {recommended}',
        '  126 fps over Kitty shm',
        '- [b1] Headless Chrome CDP',
        '  Higher RAM footprint',
        '',
      ].join('\n')
    )

    const benchPath = join(fix, 'eval.json')
    writeFileSync(
      benchPath,
      JSON.stringify({
        title: 'Eval 495',
        runs: ['base', 'b2'],
        baseline: 'base',
        winner: 'b2',
        metrics: [
          { id: 'fps', label: 'Scroll FPS', unit: 'fps', better: 'higher', values: [29, 126.6] },
          { id: 'rss', label: 'Peak RSS', unit: 'MB', better: 'lower', values: [1098, 436] },
        ],
        cases: [{ id: 'c1', label: 'Click proto', status: ['pass', 'pass'] }],
      })
    )

    const csvPath = join(fix, 'ablation.csv')
    writeFileSync(csvPath, 'run,cold_ms,pass_rate\nbase,480,0.8\nb2,287,1.0\n')

    const goBenchPath = join(fix, 'bench.txt')
    writeFileSync(
      goBenchPath,
      'BenchmarkScroll-10   100000   7890 ns/op   128 B/op   2 allocs/op\n'
    )

    const visualDir = join(fix, 'visuals')
    const forkA = join(visualDir, 'fork-a')
    const forkB = join(visualDir, 'fork-b')
    mkdirSync(forkA, { recursive: true })
    mkdirSync(forkB, { recursive: true })
    writeFileSync(join(forkA, 'opt1.png'), PNG_BYTES)
    writeFileSync(
      join(forkA, 'opt2.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'
    )
    writeFileSync(
      join(forkB, 'proto.html'),
      '<!doctype html><html><body><button>Hi</button></body></html>'
    )

    const findingsPath = join(fix, 'findings.json')
    writeFileSync(
      findingsPath,
      JSON.stringify({
        acs: ['Cold start < 400ms'],
        findings: [{ id: 'F-1', severity: 'high', path: 'main.ts', line: 1, title: 'Check value' }],
      })
    )

    const mixed = loadLavagnaBundle({
      mode: 'review',
      cwd: repo,
      forceDiff: true,
      targets: [specPath, benchPath, forkA, forkB],
      findingsPath,
      acs: ['Zero resident daemons'],
    })
    assert.ok(mixed.payload.diff !== undefined)
    assert.equal(mixed.payload.diff.files.length, 1)
    assert.equal(mixed.payload.diff.files[0]?.findingCount, 1)
    assert.equal(mixed.payload.acs?.length, 2)
    assert.equal(mixed.payload.findings?.length, 1)
    assert.equal(mixed.payload.docs?.length, 1)
    const doc = mixed.payload.docs?.[0]
    assert.ok(doc !== undefined)
    assert.ok(doc.html.includes('diagram-svg'), 'Mermaid SVG should render inline')
    assert.ok(!doc.html.includes('javascript:'), 'javascript: URLs must be stripped')
    assert.equal(doc.decisions?.length, 1)
    assert.equal(doc.decisions?.[0]?.id, 'renderer')
    assert.equal(doc.decisions?.[0]?.options.length, 2)
    assert.equal(mixed.payload.bench?.metrics.length, 2)
    assert.equal(mixed.payload.bench?.winner, 'b2')
    assert.equal(mixed.payload.visuals?.length, 3)
    assert.equal(mixed.frames.size, 1)

    const cycleSvg = renderDiagramSvg(
      'mermaid',
      [
        'flowchart LR',
        '  A[Host lavagna] --> B[Encoder frame]',
        '  B --> C[Coda illimitata !1]',
        '  C --> D[Policy di drop ?2]',
        '  D --> E[Coalescing per revisione +]',
        '  E --> F[Renderer pane]',
        '  F --> G[Terminale]',
        '  F --> H[Ack al producer +]',
        '  H --> B',
      ].join('\n')
    )
    assert.ok(cycleSvg !== null, 'cycle flowchart should render SVG')
    for (const toneCls of ['dg-problem', 'dg-risk', 'dg-change', 'dg-neutral']) {
      assert.ok(cycleSvg.includes(toneCls), `cycle SVG must include ${toneCls}`)
    }
    assert.ok(
      cycleSvg.includes('dg-swatch-box'),
      'legend must render box swatches matching node rectangles'
    )
    assert.ok(
      /class="dg-line" d="[^"]*Q/.test(cycleSvg),
      'back-edge must use rounded quadratic Bezier corners (Q)'
    )

    const nodeRects: { x0: number; y0: number; x1: number; y1: number }[] = []
    for (const m of cycleSvg.matchAll(
      /<rect class="dg-box" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/g
    )) {
      const x0 = Number(m[1])
      const y0 = Number(m[2])
      nodeRects.push({ x0, y0, x1: x0 + Number(m[3]), y1: y0 + Number(m[4]) })
    }
    assert.equal(nodeRects.length, 8, 'cycle diagram should have 8 node boxes')
    const backEdgePaths = [...cycleSvg.matchAll(/class="dg-line" d="([^"]+)"/g)]
      .map(m => m[1] ?? '')
      .filter(d => d.includes('Q'))
    assert.ok(backEdgePaths.length >= 1, 'should find at least one rounded multi-segment edge')
    for (const d of backEdgePaths) {
      const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
      const verts: [number, number][] = []
      const tokens = d.match(/[MLQ]|-?\d+(?:\.\d+)?/g) ?? []
      let idx = 0
      while (idx < tokens.length) {
        const op = tokens[idx]
        if (op === 'M' || op === 'L') {
          verts.push([Number(tokens[idx + 1]), Number(tokens[idx + 2])])
          idx += 3
        } else if (op === 'Q') {
          verts.push(
            [Number(tokens[idx + 1]), Number(tokens[idx + 2])],
            [Number(tokens[idx + 3]), Number(tokens[idx + 4])]
          )
          idx += 5
        } else {
          idx += 1
        }
      }
      assert.ok(nums.length >= 4 && verts.length >= 3)
      for (let i = 0; i < verts.length - 1; i++) {
        const [x1, y1] = verts[i] ?? [0, 0]
        const [x2, y2] = verts[i + 1] ?? [0, 0]
        for (const r of nodeRects) {
          const hits =
            Math.min(x1, x2) < r.x1 - 1 &&
            Math.max(x1, x2) > r.x0 + 1 &&
            Math.min(y1, y2) < r.y1 - 1 &&
            Math.max(y1, y2) > r.y0 + 1
          if (Math.abs(y1 - y2) < 0.5) {
            assert.ok(!hits, `horizontal edge segment (${x1},${y1})->(${x2},${y2}) crossed box`)
          } else if (Math.abs(x1 - x2) < 0.5) {
            assert.ok(!hits, `vertical edge segment (${x1},${y1})->(${x2},${y2}) crossed box`)
          }
        }
      }
    }

    const flowSvg = renderDiagramSvg(
      'mermaid',
      [
        'flowchart LR',
        '  A[Host renderer] --> B[Coda frame !1]',
        '  B --> C[Policy di scarto ?1]',
        '  C -->|coalesce| D[Coalescer +]',
        '  C -->|drop oldest| E[Drop vecchi frame ?2]',
        '  D --> F[Writer TTY]',
        '  E --> F',
        '  F --> G[Ack al host +]',
        '  F --> H[Terminale lento !2]',
        '  G -.->|credito| A',
      ].join('\n')
    )
    assert.ok(flowSvg !== null, 'Flusso proposto flowchart should render SVG')
    assert.ok(!flowSvg.includes('dg-badge'), 'numeric dg-badge elements must not be rendered')
    for (const toneCls of ['dg-problem', 'dg-risk', 'dg-change', 'dg-neutral']) {
      assert.ok(flowSvg.includes(toneCls), `Flusso proposto SVG must include ${toneCls}`)
    }
    assert.ok(flowSvg.includes('dg-label-bg'), 'edge labels must render dg-label-bg background')

    const flowNodes: { label: string; x0: number; y0: number; x1: number; y1: number }[] = []
    for (const m of flowSvg.matchAll(
      /<rect class="dg-box" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" rx="6"\/>.*?<text class="dg-name"[^>]*>([^<]+)<\/text>/g
    )) {
      const x0 = Number(m[1])
      const y0 = Number(m[2])
      flowNodes.push({
        label: m[5] ?? '',
        x0,
        y0,
        x1: x0 + Number(m[3]),
        y1: y0 + Number(m[4]),
      })
    }
    assert.equal(flowNodes.length, 8, 'Flusso proposto diagram should have 8 node boxes')

    const dropLblMatch = flowSvg.match(
      /<rect class="dg-label-bg" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"[^>]*\/><text class="dg-text"[^>]*>drop oldest<\/text>/
    )
    assert.ok(dropLblMatch !== null, '"drop oldest" label with dg-label-bg should exist')
    const dropBox = {
      x0: Number(dropLblMatch[1]),
      y0: Number(dropLblMatch[2]),
      x1: Number(dropLblMatch[1]) + Number(dropLblMatch[3]),
      y1: Number(dropLblMatch[2]) + Number(dropLblMatch[4]),
    }
    for (const name of ['Policy di scarto', 'Drop vecchi frame']) {
      const nBox = flowNodes.find(b => b.label === name)
      assert.ok(nBox !== undefined, `node "${name}" should be found`)
      const overlaps =
        dropBox.x0 < nBox.x1 && dropBox.x1 > nBox.x0 && dropBox.y0 < nBox.y1 && dropBox.y1 > nBox.y0
      assert.ok(!overlaps, `"drop oldest" label overlaps "${name}"`)
    }

    const flowRoundedPaths = [...flowSvg.matchAll(/class="dg-line" d="([^"]+)"/g)]
      .map(m => m[1] ?? '')
      .filter(d => d.includes('Q'))
    assert.ok(flowRoundedPaths.length >= 1, 'Flusso proposto must have rounded paths')
    for (const d of flowRoundedPaths) {
      const verts: [number, number][] = []
      const tokens = d.match(/[MLQ]|-?\d+(?:\.\d+)?/g) ?? []
      let idx = 0
      while (idx < tokens.length) {
        const op = tokens[idx]
        if (op === 'M' || op === 'L') {
          verts.push([Number(tokens[idx + 1]), Number(tokens[idx + 2])])
          idx += 3
        } else if (op === 'Q') {
          verts.push(
            [Number(tokens[idx + 1]), Number(tokens[idx + 2])],
            [Number(tokens[idx + 3]), Number(tokens[idx + 4])]
          )
          idx += 5
        } else {
          idx += 1
        }
      }
      for (let i = 0; i < verts.length - 1; i++) {
        const [x1, y1] = verts[i] ?? [0, 0]
        const [x2, y2] = verts[i + 1] ?? [0, 0]
        for (const r of flowNodes) {
          const hits =
            Math.min(x1, x2) < r.x1 - 1 &&
            Math.max(x1, x2) > r.x0 + 1 &&
            Math.min(y1, y2) < r.y1 - 1 &&
            Math.max(y1, y2) > r.y0 + 1
          if (Math.abs(y1 - y2) < 0.5) {
            assert.ok(
              !hits,
              `horizontal segment (${x1},${y1})->(${x2},${y2}) crossed box "${r.label}"`
            )
          } else if (Math.abs(x1 - x2) < 0.5) {
            assert.ok(
              !hits,
              `vertical segment (${x1},${y1})->(${x2},${y2}) crossed box "${r.label}"`
            )
          }
        }
      }
    }

    const csvBundle = loadLavagnaBundle({ mode: 'bench', cwd: repo, targets: [csvPath] })
    assert.equal(csvBundle.payload.bench?.source, 'csv')
    assert.equal(csvBundle.payload.bench?.runs.length, 2)

    const goBundle = loadLavagnaBundle({ mode: 'bench', cwd: repo, targets: [goBenchPath] })
    assert.equal(goBundle.payload.bench?.source, 'go-bench')
    assert.ok((goBundle.payload.bench?.metrics.length ?? 0) >= 1)

    const symlinkImg = join(repo, 'escape.png')
    symlinkSync(join(forkA, 'opt1.png'), symlinkImg)
    assert.throws(
      () => loadLavagnaBundle({ mode: 'view', cwd: repo, targets: [symlinkImg] }),
      /symlink/i
    )

    const autoDiff = loadLavagnaBundle({
      mode: 'review',
      cwd: repo,
      base: 'HEAD',
      targets: [specPath],
    })
    assert.ok(autoDiff.payload.diff !== undefined, 'non-empty base should enable diff')
    assert.equal(autoDiff.payload.docs?.length, 1)

    const blankBase = loadLavagnaBundle({
      mode: 'review',
      cwd: repo,
      base: '   ',
      targets: [specPath],
    })
    assert.equal(blankBase.payload.diff, undefined, 'whitespace-only base must not enable diff')
    assert.equal(blankBase.payload.docs?.length, 1)

    for (const nonReviewMode of ['view', 'spec', 'bench'] as const) {
      assert.throws(
        () => loadLavagnaBundle({ mode: nonReviewMode, cwd: repo, targets: ['../missing.png'] }),
        /ENOENT/i,
        `${nonReviewMode} mode must report ENOENT for ../missing.png instead of falling back to git diff`
      )
    }

    const nonGitDir = join(root, 'not-a-repo')
    mkdirSync(nonGitDir, { recursive: true })
    assert.throws(
      () => loadLavagnaBundle({ mode: 'review', cwd: nonGitDir, targets: ['missing.md'] }),
      /ENOENT/i,
      'non-git review mode must report ENOENT for missing.md'
    )

    assert.throws(
      () =>
        loadLavagnaBundle({
          mode: 'spec',
          cwd: repo,
          sandboxed: true,
          targets: ['/tmp/nonexistent-lavagna-spec.md'],
        }),
      /teca VM, \/tmp is VM-local/
    )
    assert.throws(
      () =>
        loadLavagnaBundle({
          mode: 'review',
          cwd: repo,
          sandboxed: true,
          targets: ['/tmp/nonexistent-lavagna-shot.png'],
        }),
      /teca VM, \/tmp is VM-local/
    )
    assert.throws(
      () =>
        loadLavagnaBundle({
          mode: 'review',
          cwd: repo,
          sandboxed: true,
          findingsPath: '/private/tmp/nonexistent-lavagna-findings.json',
        }),
      /teca VM, \/tmp is VM-local/
    )
    assert.throws(
      () =>
        loadLavagnaBundle({
          mode: 'spec',
          cwd: repo,
          targets: ['/tmp/nonexistent-yolo-spec.md'],
        }),
      err => err instanceof Error && /ENOENT/i.test(err.message) && !/teca VM/.test(err.message)
    )

    const savedGitDir = process.env.GIT_DIR
    const savedGitWorkTree = process.env.GIT_WORK_TREE
    const savedGitConfigParams = process.env.GIT_CONFIG_PARAMETERS
    const savedGitConfigCount = process.env.GIT_CONFIG_COUNT
    try {
      process.env.GIT_DIR = join(root, 'bogus-git-dir')
      process.env.GIT_WORK_TREE = join(root, 'bogus-work-tree')
      process.env.GIT_CONFIG_PARAMETERS = "'"
      process.env.GIT_CONFIG_COUNT = 'bogus'
      const isolatedBundle = loadLavagnaBundle({ mode: 'review', cwd: repo })
      assert.ok(isolatedBundle.payload.diff !== undefined)
      assert.ok(isolatedBundle.payload.diff.files.some(f => f.path === 'main.ts'))
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = savedGitDir
      if (savedGitWorkTree === undefined) delete process.env.GIT_WORK_TREE
      else process.env.GIT_WORK_TREE = savedGitWorkTree
      if (savedGitConfigParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS
      else process.env.GIT_CONFIG_PARAMETERS = savedGitConfigParams
      if (savedGitConfigCount === undefined) delete process.env.GIT_CONFIG_COUNT
      else process.env.GIT_CONFIG_COUNT = savedGitConfigCount
    }

    runGit(repo, ['config', 'diff.mnemonicPrefix', 'true'])
    runGit(repo, ['config', 'diff.noprefix', 'true'])
    const prefixBundle = loadLavagnaBundle({ mode: 'review', cwd: repo })
    assert.ok(
      prefixBundle.payload.diff?.files.some(f => f.path === 'main.ts'),
      'DiffFile.path must stay main.ts even with diff.mnemonicPrefix/noprefix enabled'
    )
    runGit(repo, ['config', '--unset', 'diff.mnemonicPrefix'])
    runGit(repo, ['config', '--unset', 'diff.noprefix'])

    const nonAsciiName = 'café.txt'
    writeFileSync(join(repo, nonAsciiName), 'hello café\n')
    const nonAsciiBundle = loadLavagnaBundle({ mode: 'review', cwd: repo })
    assert.ok(
      nonAsciiBundle.payload.diff?.files.some(f => f.path === nonAsciiName),
      `Expected untracked file "${nonAsciiName}" without octal quoting`
    )
    rmSync(join(repo, nonAsciiName), { force: true })

    const rulesDir = join(repo, 'docs', 'agents')
    mkdirSync(rulesDir, { recursive: true })
    writeFileSync(
      join(rulesDir, 'review-rules.json'),
      JSON.stringify({ critical_paths: ['main.ts'] })
    )
    const subDir = join(repo, 'packages', 'sub')
    mkdirSync(subDir, { recursive: true })
    const subdirBundle = loadLavagnaBundle({ mode: 'review', cwd: subDir })
    const mainFile = subdirBundle.payload.diff?.files.find(f => f.path === 'main.ts')
    assert.ok(mainFile !== undefined, 'main.ts should appear in diff from subdir cwd')
    assert.equal(
      mainFile.critical,
      true,
      'main.ts should be marked critical via root review-rules.json'
    )
    assert.ok(
      mainFile.risks?.some(r => r.tag === 'critical-path' && r.why === 'main.ts'),
      'Expected critical-path risk from root review-rules.json'
    )

    const wtBase = join(root, 'worktrees', 'repo-id', 'ws-123')
    mkdirSync(join(root, 'worktrees', 'repo-id'), { recursive: true })
    runGit(repo, ['worktree', 'add', '--detach', wtBase, 'main'])
    writeFileSync(join(wtBase, 'wt-a.ts'), 'export const a = 1\n')
    runGit(wtBase, ['add', 'wt-a.ts'])
    runGit(wtBase, ['commit', '-m', 'wt commit 1'])
    writeFileSync(join(wtBase, 'wt-b.ts'), 'export const b = 2\n')
    runGit(wtBase, ['add', 'wt-b.ts'])
    runGit(wtBase, ['commit', '-m', 'wt commit 2'])
    const wtBundle = loadLavagnaBundle({ mode: 'review', cwd: wtBase })
    assert.equal(wtBundle.payload.repo, 'repo', 'detached worktree must report real repo name')
    assert.equal(wtBundle.payload.diff?.range, 'main...HEAD')
    assert.ok(wtBundle.payload.diff?.files.some(f => f.path === 'wt-a.ts'))
    assert.ok(wtBundle.payload.diff?.files.some(f => f.path === 'wt-b.ts'))
    runGit(repo, ['worktree', 'remove', '--force', wtBase])

    assert.throws(
      () => loadLavagnaBundle({ mode: 'review', cwd: repo, base: '--exec=evil' }),
      /invalid git ref/i
    )

    const diffRepo = join(root, 'diff-repo')
    mkdirSync(diffRepo, { recursive: true })
    runGit(diffRepo, ['init', '-b', 'main'])
    writeFileSync(
      join(diffRepo, 'old.ts'),
      'export const alpha = 1\nexport const beta = 2\nexport const gamma = 3\n'
    )
    writeFileSync(join(diffRepo, 'gone.ts'), 'export const gone = true\n')
    writeFileSync(join(diffRepo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    runGit(diffRepo, ['add', '-A'])
    runGit(diffRepo, ['commit', '-m', 'init'])
    runGit(diffRepo, ['mv', 'old.ts', 'renamed.ts'])
    runGit(diffRepo, ['rm', 'gone.ts'])
    writeFileSync(join(diffRepo, 'bin.dat'), Buffer.from([0x00, 0x04, 0x05, 0x06]))
    runGit(diffRepo, ['add', '-A'])
    const diffKindsBundle = loadLavagnaBundle({ mode: 'review', cwd: diffRepo })
    const diffFiles = diffKindsBundle.payload.diff?.files ?? []
    const renamedFile = diffFiles.find(f => f.path === 'renamed.ts')
    assert.ok(renamedFile !== undefined, 'expected renamed.ts in diff')
    assert.equal(renamedFile.status, 'R')
    assert.equal(renamedFile.oldPath, 'old.ts')
    const deletedFile = diffFiles.find(f => f.path === 'gone.ts')
    assert.ok(deletedFile !== undefined, 'expected gone.ts in diff')
    assert.equal(deletedFile.status, 'D')
    const binaryFile = diffFiles.find(f => f.path === 'bin.dat')
    assert.ok(binaryFile !== undefined, 'expected bin.dat in diff')
    assert.equal(binaryFile.binary, true)

    const htmlBundleDir = join(fix, 'html-bundle')
    mkdirSync(join(htmlBundleDir, 'assets'), { recursive: true })
    writeFileSync(
      join(htmlBundleDir, 'index.html'),
      '<!doctype html><html><body><script src="assets/app.js"></script></body></html>'
    )
    writeFileSync(join(htmlBundleDir, 'assets', 'app.js'), 'window.LAVAGNA_BUNDLE_OK = true;\n')
    const htmlDirBundle = loadLavagnaBundle({ mode: 'view', cwd: repo, targets: [htmlBundleDir] })
    const htmlDirVisual = htmlDirBundle.payload.visuals?.[0]
    assert.ok(htmlDirVisual?.frameUrl !== undefined)
    const htmlDirFrame = [...htmlDirBundle.frames.values()][0]
    assert.ok(htmlDirFrame !== undefined)
    assert.ok(htmlDirFrame.files.has('index.html'))
    assert.ok(htmlDirFrame.files.has('assets/app.js'))

    const htmlBundleSrv = await startLavagnaServer(htmlDirBundle)
    try {
      const { origin: bundleOrigin } = new URL(htmlBundleSrv.url)
      const bundleIndexRes = await fetch(`${bundleOrigin}${htmlDirVisual.frameUrl}`)
      assert.equal(bundleIndexRes.status, 200)
      assert.ok(
        (bundleIndexRes.headers.get('content-security-policy') ?? '').includes(
          'sandbox allow-scripts'
        )
      )
      const bundleJsRes = await fetch(`${bundleOrigin}/f/${htmlDirFrame.key}/assets/app.js`)
      assert.equal(bundleJsRes.status, 200)
      assert.ok(
        (bundleJsRes.headers.get('content-security-policy') ?? '').includes("connect-src 'none'")
      )
      assert.ok((await bundleJsRes.text()).includes('LAVAGNA_BUNDLE_OK'))
      const bundleTravRes = await fetch(
        `${bundleOrigin}/f/${htmlDirFrame.key}/..%2f..%2fpackage.json`
      )
      assert.equal(bundleTravRes.status, 404)
    } finally {
      await htmlBundleSrv.close()
    }

    const symlinkBundleDir = join(fix, 'symlink-bundle')
    mkdirSync(symlinkBundleDir, { recursive: true })
    writeFileSync(join(symlinkBundleDir, 'index.html'), '<!doctype html><html></html>')
    symlinkSync(join(htmlBundleDir, 'assets', 'app.js'), join(symlinkBundleDir, 'escape.js'))
    assert.throws(
      () => loadLavagnaBundle({ mode: 'view', cwd: repo, targets: [symlinkBundleDir] }),
      /symlink/i
    )

    const cropRoot = join(root, 'nested', 'missing', 'session-crops')
    const srv = await startLavagnaServer(mixed, { cropRootDir: cropRoot })
    try {
      const parsedSrvUrl = new URL(srv.url)
      const { origin } = parsedSrvUrl
      const srvPort = Number(parsedSrvUrl.port)

      const wrongHostStatus = await httpStatusWithHost(
        srvPort,
        parsedSrvUrl.pathname,
        'evil.example:80'
      )
      assert.equal(wrongHostStatus, 403)
      const wrongCapRes = await fetch(`${origin}/s/${'0'.repeat(64)}/`)
      assert.equal(wrongCapRes.status, 403)
      const nonSessionRes = await fetch(`${origin}/other`)
      assert.equal(nonSessionRes.status, 403)

      const shellRes = await fetch(srv.url)
      assert.equal(shellRes.status, 200)
      const shellCsp = shellRes.headers.get('content-security-policy') ?? ''
      assert.ok(shellCsp.includes("frame-ancestors 'none'"))
      assert.equal(shellRes.headers.get('x-content-type-options'), 'nosniff')

      const cssRes = await fetch(`${srv.url}assets/workbench.css`)
      assert.equal(cssRes.status, 200)

      const travRes = await fetch(`${srv.url}assets/..%2f..%2fpackage.json`)
      assert.ok(travRes.status === 400 || travRes.status === 403 || travRes.status === 404)

      const badFramePct = await fetch(`${origin}/f/x/%ZZ`)
      assert.equal(badFramePct.status, 400)
      const badAssetPct = await fetch(`${srv.url}assets/%ZZ`)
      assert.equal(badAssetPct.status, 400)
      const stillAlive = await fetch(srv.url)
      assert.equal(stillAlive.status, 200)

      const htmlVisual = mixed.payload.visuals?.find(v => v.kind === 'html')
      assert.ok(htmlVisual?.frameUrl !== undefined)
      const frameRes = await fetch(`${origin}${htmlVisual.frameUrl}`)
      assert.equal(frameRes.status, 200)
      const frameCsp = frameRes.headers.get('content-security-policy') ?? ''
      assert.ok(frameCsp.includes('sandbox allow-scripts'))
      assert.ok(frameCsp.includes("connect-src 'none'"))

      const dataRes = await fetch(`${srv.url}data`)
      assert.equal(dataRes.status, 200)
      const dataJson = (await dataRes.json()) as { readonly token: string }
      assert.equal(dataJson.token, srv.token)

      const badOrigin = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: 'http://evil.example',
          'Lavagna-Token': srv.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ verdict: 'approve' }),
      })
      assert.equal(badOrigin.status, 403)

      const badToken = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': 'wrong',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ verdict: 'approve' }),
      })
      assert.equal(badToken.status, 403)

      const badCropType = await fetch(`${srv.url}crop`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'text/plain',
        },
        body: PNG_BYTES,
      })
      assert.equal(badCropType.status, 415)

      const forgedCropRes = await fetch(`${srv.url}crop`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'image/png',
        },
        body: Buffer.from('not-a-png-header'),
      })
      assert.equal(forgedCropRes.status, 415)

      const badSubmitType = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ verdict: 'approve' }),
      })
      assert.equal(badSubmitType.status, 415)

      const malformedSubmit = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'application/json',
        },
        body: '{not-json',
      })
      assert.equal(malformedSubmit.status, 400)

      const unknownKeySubmit = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ verdict: 'approve', unexpected: true }),
      })
      assert.equal(unknownKeySubmit.status, 400)

      const badVerdictSubmit = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ verdict: 'shipit' }),
      })
      assert.equal(badVerdictSubmit.status, 400)

      const cropRes = await fetch(`${srv.url}crop`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'image/png',
        },
        body: PNG_BYTES,
      })
      assert.equal(cropRes.status, 201)
      const cropBody = (await cropRes.json()) as { readonly id: string }

      const unusedCropRes = await fetch(`${srv.url}crop`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'image/png',
        },
        body: PNG_BYTES,
      })
      assert.equal(unusedCropRes.status, 201)
      const unusedCropBody = (await unusedCropRes.json()) as { readonly id: string }

      const waitPromise = srv.waitResult()
      const submitRes = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verdict: 'changes',
          diff: [{ path: 'main.ts', side: 'new', lines: '2', tag: 'fix', comment: 'Rename flag' }],
          visual: [
            { target: 'opt1.png', x: 10, y: 10, tag: 'fix', comment: 'Align', crop: cropBody.id },
          ],
          bench: [{ metric: 'fps', run: 'b2', tag: 'fix', comment: 'Great' }],
          choices: { renderer: 'b2' },
        }),
      })
      assert.equal(submitRes.status, 200)

      const result = await waitPromise
      assert.equal(result.lavagna, 'review')
      assert.equal(result.verdict, 'changes')
      assert.equal(result.diff?.[0]?.tag, undefined, 'default "fix" tag must be omitted')
      assert.equal(result.bench?.[0]?.tag, undefined, 'default "fix" tag must be omitted')
      assert.equal(result.choices?.renderer, 'b2')
      const cropPath = result.visual?.[0]?.crop
      assert.ok(cropPath !== undefined && cropPath.startsWith(cropRoot) && existsSync(cropPath))
      assert.equal(
        existsSync(join(dirname(cropPath), `${unusedCropBody.id}.png`)),
        false,
        'unreferenced crop file must be deleted on /submit'
      )

      const dupSubmit = await fetch(`${srv.url}submit`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ verdict: 'approve' }),
      })
      assert.equal(dupSubmit.status, 409)

      const postDoneCrop = await fetch(`${srv.url}crop`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
          'Content-Type': 'image/png',
        },
        body: PNG_BYTES,
      })
      assert.equal(postDoneCrop.status, 409)

      const postDoneCancel = await fetch(`${srv.url}cancel`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Lavagna-Token': srv.token,
        },
      })
      assert.equal(postDoneCancel.status, 409)

      const diffLines =
        mixed.payload.diff?.files.flatMap(f => f.hunks?.flatMap(h => h.lines) ?? []) ?? []
      assert.ok(diffLines.length > 0, 'expected diff lines in mixed bundle')
      assert.ok(
        diffLines.every(l => l.raw !== undefined && !('html' in l)),
        'loadLavagnaBundle must emit raw on DiffLine without bloated html'
      )

      const xssSample = 'const s = "<script>alert(1)</script><img src=x onerror=\'y\'>&";'
      const hlServer = highlightBlock('ts', xssSample)
      assert.ok(hlServer.includes('<span class="hl-k">const</span>'))
      assert.ok(!hlServer.includes('<script>'))
      assert.ok(!hlServer.includes('<img'))
      assert.ok(hlServer.includes('&lt;script&gt;'))
      assert.ok(hlServer.includes('&lt;img'))
      assert.ok(hlServer.includes('&amp;'))
      assert.ok(hlServer.includes('&quot;'))
      assert.ok(hlServer.includes('&#39;'))

      const workbenchSrc = readFileSync(
        new URL('../src/lavagna/assets/workbench.js', import.meta.url),
        'utf8'
      )
      const escStart = workbenchSrc.indexOf('  function escHTML(s) {')
      const escEnd = workbenchSrc.indexOf('  function el(', escStart)
      const hlStart = workbenchSrc.indexOf('  const _wset = (s) =>', 0)
      const hlEnd = workbenchSrc.indexOf('  function renderDiffLineHTML(', hlStart)
      assert.ok(escStart !== -1 && escEnd > escStart && hlStart !== -1 && hlEnd > hlStart)
      const clientCtx = runInNewContext(
        `${workbenchSrc.slice(escStart, escEnd)}\n${workbenchSrc.slice(hlStart, hlEnd)}\n;({ escHTML, _DIFF_LEX, diffLexiconFor, highlightRawLine })`,
        {}
      ) as {
        readonly escHTML: (s: string) => string
        readonly _DIFF_LEX: Record<string, unknown>
        readonly diffLexiconFor: (filePath: string) => unknown
        readonly highlightRawLine: (text: string, lx: unknown) => string
      }
      const clientLex = clientCtx.diffLexiconFor('app.ts')
      assert.ok(clientLex !== null)
      const hlClient = clientCtx.highlightRawLine(xssSample, clientLex)
      assert.ok(hlClient.includes('<span class="hl-k">const</span>'))
      assert.ok(!hlClient.includes('<script>'))
      assert.ok(!hlClient.includes('<img'))
      assert.ok(hlClient.includes('&lt;script&gt;'))
      assert.ok(hlClient.includes('&lt;img'))
      assert.ok(hlClient.includes('&amp;'))
      assert.ok(hlClient.includes('&quot;'))
      assert.ok(hlClient.includes('&#39;'))
      assert.equal(clientCtx.diffLexiconFor('constructor'), null)
      assert.equal(clientCtx.diffLexiconFor('__proto__'), null)

      const pngVisual = mixed.payload.visuals?.find(v => v.kind === 'image')
      assert.ok(pngVisual !== undefined)
      const pngAsset = mixed.assets.get(pngVisual.id)
      assert.ok(pngAsset !== undefined)
      assert.equal(pngAsset.data, undefined, 'visual asset must be disk-backed')
      const visualRes = await fetch(`${srv.url}${pngVisual.url}`)
      assert.equal(visualRes.status, 200)
      assert.equal(visualRes.headers.get('cache-control'), 'private, max-age=300')
      const visualCsp = visualRes.headers.get('content-security-policy') ?? ''
      assert.ok(visualCsp.includes("sandbox; default-src 'none'"))
      assert.deepEqual(Buffer.from(await visualRes.arrayBuffer()), PNG_BYTES)

      const forgedPng = join(root, 'forged.png')
      writeFileSync(forgedPng, 'not actually a png header at all')
      assert.throws(
        () => loadLavagnaBundle({ mode: 'view', cwd: repo, targets: [forgedPng] }),
        /not a valid PNG/i
      )

      const swapTarget = join(root, 'swap-target.png')
      writeFileSync(swapTarget, PNG_BYTES)
      rmSync(pngAsset.path)
      symlinkSync(swapTarget, pngAsset.path)
      const swappedRes = await fetch(`${srv.url}${pngVisual.url}`)
      assert.equal(
        swappedRes.status,
        404,
        'request-time symlink swap must be rejected by O_NOFOLLOW'
      )
    } finally {
      await srv.close()
    }

    const cancelCropRoot = join(root, 'cancel-crops')
    const srvCancel = await startLavagnaServer(mixed, { cropRootDir: cancelCropRoot })
    try {
      const { origin: cancelOrigin } = new URL(srvCancel.url)
      const up = await fetch(`${srvCancel.url}crop`, {
        method: 'POST',
        headers: {
          Origin: cancelOrigin,
          'Lavagna-Token': srvCancel.token,
          'Content-Type': 'image/png',
        },
        body: PNG_BYTES,
      })
      assert.equal(up.status, 201)
      const cancelDirs = readdirSync(cancelCropRoot)
      assert.equal(cancelDirs.length, 1)
      const cancelCropDir = join(cancelCropRoot, cancelDirs[0]!)
      assert.equal(existsSync(cancelCropDir), true)
      const cancelWait = srvCancel.waitResult()
      const cancelRes = await fetch(`${srvCancel.url}cancel`, {
        method: 'POST',
        headers: { Origin: cancelOrigin, 'Lavagna-Token': srvCancel.token },
      })
      assert.equal(cancelRes.status, 200)
      assert.deepEqual(await cancelWait, { lavagna: 'cancel' })
      assert.equal(existsSync(cancelCropDir), false, '/cancel must remove crop directory')
    } finally {
      await srvCancel.close()
    }

    const abortCropRoot = join(root, 'abort-crops')
    const srvAbort = await startLavagnaServer(mixed, { cropRootDir: abortCropRoot })
    try {
      const { origin: abortOrigin } = new URL(srvAbort.url)
      const up = await fetch(`${srvAbort.url}crop`, {
        method: 'POST',
        headers: {
          Origin: abortOrigin,
          'Lavagna-Token': srvAbort.token,
          'Content-Type': 'image/png',
        },
        body: PNG_BYTES,
      })
      assert.equal(up.status, 201)
      const abortDirs = readdirSync(abortCropRoot)
      assert.equal(abortDirs.length, 1)
      const abortCropDir = join(abortCropRoot, abortDirs[0]!)
      const ac = new AbortController()
      const abortWait = srvAbort.waitResult(ac.signal)
      ac.abort()
      assert.deepEqual(await abortWait, { lavagna: 'cancel' })
      assert.equal(existsSync(abortCropDir), false, 'aborting waitResult must remove crop dir')
    } finally {
      await srvAbort.close()
    }

    const limitCropRoot = join(root, 'limit-crops')
    const srvLimit = await startLavagnaServer(mixed, { cropRootDir: limitCropRoot })
    try {
      const { origin: limitOrigin } = new URL(srvLimit.url)
      for (let i = 0; i < 16; i += 1) {
        const up = await fetch(`${srvLimit.url}crop`, {
          method: 'POST',
          headers: {
            Origin: limitOrigin,
            'Lavagna-Token': srvLimit.token,
            'Content-Type': 'image/png',
          },
          body: PNG_BYTES,
        })
        assert.equal(up.status, 201, `expected crop ${i + 1} to succeed`)
      }
      const seventeenth = await fetch(`${srvLimit.url}crop`, {
        method: 'POST',
        headers: {
          Origin: limitOrigin,
          'Lavagna-Token': srvLimit.token,
          'Content-Type': 'image/png',
        },
        body: PNG_BYTES,
      })
      assert.equal(seventeenth.status, 413)
      const limitDirs = readdirSync(limitCropRoot)
      assert.equal(limitDirs.length, 1)
      const limitCropDir = join(limitCropRoot, limitDirs[0]!)
      const limitWait = srvLimit.waitResult()
      const submitZeroCrops = await fetch(`${srvLimit.url}submit`, {
        method: 'POST',
        headers: {
          Origin: limitOrigin,
          'Lavagna-Token': srvLimit.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ verdict: 'approve' }),
      })
      assert.equal(submitZeroCrops.status, 200)
      assert.deepEqual(await limitWait, { lavagna: 'review', verdict: 'approve' })
      assert.equal(existsSync(limitCropDir), false, '0-used-crop submit must remove crop dir')
    } finally {
      await srvLimit.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await run()
process.stdout.write('lavagna-check passed\n')
