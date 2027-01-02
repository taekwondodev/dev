import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Pi from '@earendil-works/pi-coding-agent'
import {
  CODEMODE_OUTPUT_TOKENS,
  EDIT_BATCH_GUIDANCE,
  codemodeOutputLimitExtension,
  createCodemodeExtension,
  withEmptyOutputWarning,
  withFailureCallSummary,
  withRecoveryHint,
} from '../../src/launcher/codemode-output-limit.ts'
import { CODEMODE_EXTENSION } from '../../src/core/integrated-tools.ts'
import { createDevReadToolDefinition } from '../../src/core/read-tool.ts'
import { childBrief } from '../../src/work/pi-child.ts'
import { loadInstalledPi, makeClaims } from '../workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()
const { pi, importFromPi } = await loadInstalledPi()

await claim('CODEMODE_OUTPUT_TOKENS stays 16,000', () => {
  assert.equal(CODEMODE_OUTPUT_TOKENS, 16_000)
})

const { sliceHead, sliceTail } = await importFromPi<{
  sliceHead: (text: string, units: number) => string
  sliceTail: (text: string, units: number) => string
}>('dist/core/tools/truncate.js')
const { createReadToolDefinition } =
  await importFromPi<Pick<typeof pi, 'createReadToolDefinition'>>('dist/index.js')
const numbered = (count: number, width: number) =>
  Array.from({ length: count }, (_, index) => `line ${index + 1} ${'x'.repeat(width)}`).join('\n')

const directory = mkdtempSync(join(tmpdir(), 'codemode-hint-'))
try {
  const readTool = createDevReadToolDefinition({ createReadToolDefinition }, directory)
  const readCtx = { cwd: directory } as unknown as Parameters<typeof readTool.execute>[4]
  let saved = 0

  const piCut = (full: string, tokens: number, path: string) => {
    const budget = tokens * 4
    const head = sliceHead(full, budget / 2)
    const tail = sliceTail(full, budget / 2)
    return {
      head,
      tail,
      text: `Warning: truncated output (original token count: ${Math.ceil(full.length / 4)})\nTotal output lines: ${full.split('\n').length}\n\n${head}…${Math.ceil((full.length - budget) / 4)} tokens truncated…${tail}\n\n[Full output: ${path} (read with offset/limit)]`,
    }
  }
  const HINT =
    /^The missing text is in (?:line (\d+)|lines (\d+)-(\d+)) of (\d+)\. The full output is saved in (\S+); to see (?:that line|those lines) without running the script again, read that file with offset (\d+) and limit (\d+)\.$/m

  const recover = async (full: string, tokens: number) => {
    const path = join(directory, `saved-${saved++}.txt`)
    writeFileSync(path, full)
    const cut = piCut(full, tokens, path)
    const result = withRecoveryHint(cut.text, path)
    const match = HINT.exec(result)
    if (match === null) {
      assert.equal(result, cut.text)
      return undefined
    }
    const first = Number(match[1] ?? match[2])
    const last = Number(match[1] ?? match[3])
    assert.equal(Number(match[4]), full.split('\n').length)
    assert.equal(match[5], path)
    assert.equal(Number(match[6]), first)
    assert.equal(Number(match[7]), last - first + 1)
    assert.equal(result.replace(`${match[0]}\n\n`, ''), cut.text.replace('\n\n', '\n'))
    const lineAt = (position: number) => full.slice(0, position).split('\n').length
    const lastMissing = lineAt(full.length - cut.tail.length - 1)
    assert.equal(first, lineAt(cut.head.length))
    assert.ok(last === lastMissing || last === lastMissing + 1, `${last} is not ${lastMissing}`)
    const read = await readTool.execute(
      'hint',
      {
        path,
        offset: first,
        limit: last - first + 1,
      },
      undefined,
      undefined,
      readCtx
    )
    const text = read.content.flatMap(item => (item.type === 'text' ? [item.text] : [])).join('')
    const withoutHeader = text.replace(/^\[[^\]]+\]\n/, '')
    const withoutFooter = withoutHeader.replace(
      /\n\n\[(?:Showing lines|\d+ more lines)[^\]]*\]$/,
      ''
    )
    const shown = withoutFooter
      .split('\n')
      .map(line => line.replace(/^\d+\| /, ''))
      .join('\n')
    return { first, last, text, shown }
  }

  await claim(
    'a cut result names the lines holding the text real Pi truncation left out, at most one line past it, and the Pi read tool with the named offset and limit returns them',
    async () => {
      const cases: readonly (readonly [string, number, readonly [number, number]])[] = [
        ['abc\nDEFG\nijkl', 2, [2, 3]],
        ['abc\nDEFG\n\nijkl', 2, [2, 4]],
        ['ab…cd', 1, [1, 1]],
        ['abc\n\nijkl', 2, [2, 3]],
        ['\n\nabc\ndef', 1, [3, 4]],
        ['\nabc\ndef', 0, [1, 3]],
        [`a${'😀'.repeat(40)}\nmiddle\n${'😀'.repeat(40)}bcd`, 20, [1, 3]],
        [numbered(300, 30), 100, [6, 295]],
        [numbered(300, 30), 1000, [52, 250]],
        [`…3 tokens truncated… printed\n${numbered(40, 10)}`, 30, [3, 38]],
        [`prefix…kept\n${numbered(40, 10)}`, 30, [4, 38]],
        [`……kept\n${numbered(40, 10)}`, 30, [4, 38]],
        ['one single long line '.repeat(200), 100, [1, 1]],
      ]
      for (const [full, tokens, range] of cases) {
        const recovered = await recover(full, tokens)
        assert.ok(recovered !== undefined, `no line for ${JSON.stringify(full.slice(0, 60))}`)
        assert.deepEqual([recovered.first, recovered.last], range)
        assert.equal(
          recovered.shown,
          full
            .split('\n')
            .slice(recovered.first - 1, recovered.last)
            .join('\n')
        )
      }
      const paged = await recover(numbered(6000, 40), 25_000)
      assert.ok(paged !== undefined)
      const next = Number(/Use offset=(\d+) to continue/.exec(paged.text)?.[1])
      assert.ok(next > paged.first && next <= paged.last, paged.text.slice(-200))
    }
  )

  const assertOverLimit = async (
    name: string,
    full: string,
    tokens: number,
    lineNumber: number,
    totalLines: number
  ) => {
    const path = join(directory, name)
    writeFileSync(path, full)
    const directRead = await readTool.execute(
      name,
      { path, offset: lineNumber, limit: 1 },
      undefined,
      undefined,
      readCtx
    )
    const directText = directRead.content
      .flatMap(item => (item.type === 'text' ? [item.text] : []))
      .join('')
    assert.match(directText, /56 KB|exceeds/i, `Dev read tool cannot return ${name}`)
    const cut = piCut(full, tokens, path)
    const result = withRecoveryHint(cut.text, path)
    assert.ok(
      result.includes(
        `Line ${lineNumber} of ${totalLines} exceeds read's 56 KB limit. The full output is saved in ${path}; if you have bash, slice or filter that file there, otherwise rerun with filtering or multi-line formatting.`
      ),
      result
    )
    assert.doesNotMatch(result, /read that file with offset \d+ and limit 1/)
  }

  await claim(
    'a single line exceeding read 56 KB limit (ASCII, multiline, or multi-byte UTF-8) gets a slice/filter recovery hint instead of offset/limit read',
    async () => {
      await assertOverLimit(
        'huge-single-line.txt',
        JSON.stringify({ payload: 'x'.repeat(68 * 1024) }),
        16_000,
        1,
        1
      )
      await assertOverLimit(
        'huge-middle-line.txt',
        `header\n${'x'.repeat(68 * 1024)}\nfooter`,
        16_000,
        2,
        3
      )
      await assertOverLimit('huge-utf8-line.txt', '中'.repeat(20_000), 4_000, 1, 1)

      const underLimit = 'x'.repeat(55 * 1024)
      const underRecovered = await recover(underLimit, 12_000)
      assert.ok(
        underRecovered !== undefined,
        '55 KB ASCII single line stays readable with offset 1 limit 1'
      )
      assert.deepEqual([underRecovered.first, underRecovered.last], [1, 1])
      assert.equal(underRecovered.shown, underLimit)
    }
  )

  await claim(
    'a result that is not a Pi cut with that saved file, or whose cut marker runs into the same text printed by the script, is returned unchanged',
    async () => {
      const full = Array.from({ length: 50 }, (_, index) => `row ${index}`).join('\n')
      const path = join(directory, 'unchanged.txt')
      const { text } = piCut(full, 30, path)
      assert.match(withRecoveryHint(text, path), HINT)
      const ellipsisPath = join(directory, 'saved…output.txt')
      const ellipsisCut = piCut(full, 30, ellipsisPath)
      assert.match(withRecoveryHint(ellipsisCut.text, ellipsisPath), HINT)
      for (const [candidate, savedPath] of [
        [text, join(directory, 'other.txt')],
        [text.replace('Warning: truncated', 'Note: truncated'), path],
        [text.slice(0, text.lastIndexOf('\n\n[Full output')), path],
        [`Script completed\n${text}`, path],
        [text.replace(/…\d+ tokens truncated…/, 'foo'), path],
        [text.replace(/…\d+ tokens truncated…/, '…999 tokens truncated…'), path],
        [text.replace(/original token count: \d+/, 'original token count: 1'), path],
      ] as const)
        assert.equal(withRecoveryHint(candidate, savedPath), candidate)
      assert.equal(await recover(`a…1 tokens truncated…${'b'.repeat(12)}\nrow\nrow`, 10), undefined)
    }
  )
} finally {
  rmSync(directory, { recursive: true, force: true })
}

await claim(
  'createCodemodeExtension enables codemode-only mode, replaces the default Pi max_output_tokens example, and forwards the models flag',
  async () => {
    const received: Parameters<typeof pi.createCodemodeExtension>[0][] = []
    const stubApi = {
      createCodemodeExtension: (options?: Parameters<typeof pi.createCodemodeExtension>[0]) => {
        received.push(options)
        return pi.createCodemodeExtension(options)
      },
    }
    const register = async (options?: { readonly models?: boolean }) => {
      const registered: Pi.ToolDefinition[] = []
      await createCodemodeExtension(
        stubApi,
        options
      )({
        registerTool: (tool: Pi.ToolDefinition) => {
          registered.push(tool)
        },
        on: () => undefined,
      } as unknown as Pi.ExtensionAPI)
      const tool = registered.find(candidate => candidate.name === 'codemode')
      assert.ok(tool !== undefined, 'codemode tool was not registered')
      return tool
    }
    const leadCodemode = await register()
    const childCodemode = await register({ models: false })
    assert.deepEqual(received, [
      {
        mode: 'only',
        defaultMaxOutputTokens: CODEMODE_OUTPUT_TOKENS,
        descriptionSuffix: EDIT_BATCH_GUIDANCE,
      },
      {
        mode: 'only',
        defaultMaxOutputTokens: CODEMODE_OUTPUT_TOKENS,
        descriptionSuffix: EDIT_BATCH_GUIDANCE,
        models: false,
      },
    ])
    for (const tool of [leadCodemode, childCodemode]) {
      assert.ok(
        tool.description.includes(
          `// @options: {"max_output_tokens": ${CODEMODE_OUTPUT_TOKENS}, "timeout_ms": 60000}`
        ),
        tool.description
      )
      assert.doesNotMatch(tool.description, /"max_output_tokens": 10000/)
      assert.ok(tool.description.includes(EDIT_BATCH_GUIDANCE), tool.description)
    }
    assert.match(leadCodemode.description, /`models`:/)
    assert.doesNotMatch(childCodemode.description, /`models`:/)
  }
)

await claim(
  'failed codemode results with edit/write calls name target paths (including truncated JSON args) and warn when writes were cancelled',
  async () => {
    const failedText =
      'Script error:\nError: Could not find the exact text in src/b.ts.\n\nTool calls made before the failure (they are not undone): read (ok), edit (ok), edit (cancelled), edit (error), write (cancelled)'
    const details = {
      calls: [
        { name: 'read', status: 'ok', args: '{"path":"src/a.ts"}' },
        {
          name: 'edit',
          status: 'ok',
          args: '{"path":"src/a.ts","edits":[{"oldText":"long truncated...',
        },
        {
          name: 'edit',
          status: 'cancelled',
          args: String.raw`{"path":"src/dir/\"quoted\".ts","edits":[{"oldText":"truncated...`,
        },
        { name: 'edit', status: 'error', args: '{"edits":[],"path":"src/b.ts"}' },
        { name: 'write', status: 'cancelled', args: '{"path":"src/c.ts","content":"x...' },
      ],
    }
    assert.equal(
      withFailureCallSummary(failedText, details),
      'Script error:\nError: Could not find the exact text in src/b.ts.\n\nTool calls made before the failure (they are not undone): read (ok), edit src/a.ts (ok), edit src/dir/"quoted".ts (cancelled), edit src/b.ts (error), write src/c.ts (cancelled)\nCancelled edit/write calls may have already written to disk; verify those files with tools.read or git status before retrying.'
    )

    const noCancelledText =
      'Script error:\nError: Could not find the exact text in src/b.ts.\n\nTool calls made before the failure (they are not undone): edit (error)'
    assert.equal(
      withFailureCallSummary(noCancelledText, {
        calls: [{ name: 'edit', status: 'error', args: '{"path":"src/b.ts"}' }],
      }),
      'Script error:\nError: Could not find the exact text in src/b.ts.\n\nTool calls made before the failure (they are not undone): edit src/b.ts (error)'
    )

    const readOnlyText =
      'Script error:\nError: boom\n\nTool calls made before the failure (they are not undone): read (ok), bash (error)'
    assert.equal(
      withFailureCallSummary(readOnlyText, {
        calls: [
          { name: 'read', status: 'ok', args: '{"path":"src/a.ts"}' },
          { name: 'bash', status: 'error', args: '{"command":"false"}' },
        ],
      }),
      readOnlyText
    )

    const mismatchedFooter =
      'Script error:\nError: Tool calls made before the failure (they are not undone): edit (cancelled)\nmore error text'
    assert.equal(
      withFailureCallSummary(mismatchedFooter, {
        calls: [{ name: 'edit', status: 'cancelled', args: '{"path":"src/a.ts"}' }],
      }),
      mismatchedFooter
    )

    const fakePathInsideOldText =
      'Script error:\nError: boom\n\nTool calls made before the failure (they are not undone): edit (error)'
    assert.equal(
      withFailureCallSummary(fakePathInsideOldText, {
        calls: [
          {
            name: 'edit',
            status: 'error',
            args: String.raw`{"edits":[{"oldText":",\"path\":\"fake.ts\""}],"truncated...`,
          },
        ],
      }),
      fakePathInsideOldText
    )

    const objectArgsText =
      'Script error:\nError: boom\n\nTool calls made before the failure (they are not undone): edit (ok), write (cancelled)'
    assert.equal(
      withFailureCallSummary(objectArgsText, {
        calls: [
          { name: 'edit', status: 'ok', args: { path: 'src/obj.ts' } },
          { name: 'write', status: 'cancelled', args: undefined },
        ],
      }),
      'Script error:\nError: boom\n\nTool calls made before the failure (they are not undone): edit src/obj.ts (ok), write (cancelled)\nCancelled edit/write calls may have already written to disk; verify those files with tools.read or git status before retrying.'
    )

    const pathlessCancelledText =
      'Script error:\nError: boom\n\nTool calls made before the failure (they are not undone): edit (cancelled)'
    assert.equal(
      withFailureCallSummary(pathlessCancelledText, {
        calls: [{ name: 'edit', status: 'cancelled', args: 'unparseable' }],
      }),
      'Script error:\nError: boom\n\nTool calls made before the failure (they are not undone): edit (cancelled)\nCancelled edit/write calls may have already written to disk; verify those files with tools.read or git status before retrying.'
    )

    type ToolResultHandler = (event: {
      toolName: string
      isError: boolean
      details: unknown
      content: readonly { type: string; text?: string }[]
      structuredContent?: unknown
    }) => unknown
    let toolResultHandler: ToolResultHandler | undefined
    const factory = codemodeOutputLimitExtension
    await factory({
      on: (event: string, handler: ToolResultHandler) => {
        if (event === 'tool_result') toolResultHandler = handler
      },
      getAllTools: () => [
        {
          name: 'codemode',
          sourceInfo: { source: 'inline', path: `<inline:${CODEMODE_EXTENSION}>` },
        },
      ],
    } as unknown as Pi.ExtensionAPI)
    assert.ok(toolResultHandler !== undefined)
    const structuredFailure = { ok: false, calls: 5 }
    const annotated = toolResultHandler({
      toolName: 'codemode',
      isError: true,
      details,
      structuredContent: structuredFailure,
      content: [
        { type: 'text', text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' },
        { type: 'text', text: failedText },
      ],
    }) as
      | { content: readonly { type: string; text: string }[]; structuredContent?: unknown }
      | undefined
    assert.ok(annotated !== undefined)
    assert.equal(annotated.content[0]?.text, 'Script failed\nWall time 0.0 seconds\nOutput:\n')
    assert.match(
      annotated.content[1]?.text ?? '',
      /edit src\/a\.ts \(ok\), edit src\/dir\/"quoted"\.ts \(cancelled\).*\nCancelled edit\/write calls may have already written to disk/
    )
    assert.deepEqual(annotated.structuredContent, structuredFailure)
    assert.equal(
      toolResultHandler({
        toolName: 'codemode',
        isError: false,
        details,
        content: [{ type: 'text', text: failedText }],
      }),
      undefined
    )

    let nonIntegratedHandler: ToolResultHandler | undefined
    await factory({
      on: (event: string, handler: ToolResultHandler) => {
        if (event === 'tool_result') nonIntegratedHandler = handler
      },
      getAllTools: () => [
        {
          name: 'codemode',
          sourceInfo: { source: 'local', path: '/tmp/third-party-codemode.ts' },
        },
      ],
    } as unknown as Pi.ExtensionAPI)
    assert.ok(nonIntegratedHandler !== undefined)
    assert.equal(
      nonIntegratedHandler({
        toolName: 'codemode',
        isError: true,
        details,
        content: [{ type: 'text', text: failedText }],
      }),
      undefined
    )
  }
)

await claim(
  'withEmptyOutputWarning and codemodeOutputLimitExtension warn on completed scripts with empty output while leaving non-empty, image, and failed scripts unchanged',
  async () => {
    const emptyHeader = 'Script completed\nWall time 0.2 seconds\nOutput:\n'
    assert.equal(
      withEmptyOutputWarning(emptyHeader),
      'Script completed\nWall time 0.2 seconds\nOutput:\n[No script output: use return or text(...) to return data.]'
    )
    assert.equal(withEmptyOutputWarning(`${emptyHeader}ok`), `${emptyHeader}ok`)
    const failedHeader = 'Script failed\nWall time 0.2 seconds\nOutput:\n'
    assert.equal(withEmptyOutputWarning(failedHeader), failedHeader)

    let toolResultHandler:
      | ((event: {
          toolName: string
          isError: boolean
          details: unknown
          content: readonly { type: string; text?: string }[]
          structuredContent?: unknown
        }) => unknown)
      | undefined
    await codemodeOutputLimitExtension({
      on: (event: string, handler: typeof toolResultHandler) => {
        if (event === 'tool_result') toolResultHandler = handler
      },
      getAllTools: () => [
        {
          name: 'codemode',
          sourceInfo: { source: 'inline', path: `<inline:${CODEMODE_EXTENSION}>` },
        },
      ],
    } as unknown as Pi.ExtensionAPI)
    assert.ok(toolResultHandler !== undefined)

    const structuredEmpty = { empty: true }
    const singleBlock = toolResultHandler({
      toolName: 'codemode',
      isError: false,
      details: { calls: [] },
      structuredContent: structuredEmpty,
      content: [{ type: 'text', text: emptyHeader }],
    }) as
      | { content: readonly { type: string; text?: string }[]; structuredContent?: unknown }
      | undefined
    assert.ok(singleBlock !== undefined)
    assert.match(singleBlock.content[0]?.text ?? '', /\[No script output:/)
    assert.deepEqual(singleBlock.structuredContent, structuredEmpty)

    const multiWhitespace = toolResultHandler({
      toolName: 'codemode',
      isError: false,
      details: { calls: [] },
      content: [
        { type: 'text', text: emptyHeader },
        { type: 'text', text: '   ' },
      ],
    }) as { content: readonly { type: string; text?: string }[] } | undefined
    assert.ok(multiWhitespace !== undefined)
    assert.match(multiWhitespace.content.at(-1)?.text ?? '', /\[No script output:/)

    assert.equal(
      toolResultHandler({
        toolName: 'codemode',
        isError: false,
        details: { calls: [] },
        content: [{ type: 'text', text: emptyHeader }, { type: 'image' }],
      }),
      undefined
    )
    assert.equal(
      toolResultHandler({
        toolName: 'codemode',
        isError: true,
        details: { calls: [] },
        content: [{ type: 'text', text: failedHeader }],
      }),
      undefined
    )
  }
)

await claim(
  'childBrief keeps codemode filtering guidance aligned with the shared 16,000-token limit',
  () => {
    assert.match(childBrief({ access: 'read-only' }), /Filter or slice inside codemode scripts/)
    assert.match(childBrief({ access: 'write' }), /Filter or slice inside codemode scripts/)
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
