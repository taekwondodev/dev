import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as Effect from 'effect/Effect'

import { collapseCarriageReturns, createDevBashToolDefinition } from '../../src/core/bash-tool.ts'
import {
  createDevEditToolDefinition,
  findBestMatchDiagnostic,
  stripLineNumberPrefixes,
  tryEscapeAndIndentRepair,
} from '../../src/core/edit-tool.ts'
import {
  createDevReadToolDefinition,
  formatNumberedReadOutput,
  parseOutOfBoundsTotal,
} from '../../src/core/read-tool.ts'
import {
  EDIT_MAX_BYTES,
  READ_DEFAULT_MAX_BYTES,
  READ_DEFAULT_MAX_LINES,
  READ_RAW_MAX_BYTES,
  WRITE_MAX_BYTES,
} from '../../src/core/tool-limits.ts'
import { createDevWriteToolDefinition } from '../../src/core/write-tool.ts'
import { loadPi } from '../../src/core/pi-runtime.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()
const { api } = await Effect.runPromise(loadPi)
const dir = mkdtempSync(join(tmpdir(), 'dev-tools-check-'))

const textOf = (content: readonly { readonly type: string; readonly text?: string }[]): string =>
  content
    .flatMap(item => (item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n')

const outputOf = (structured: unknown): string | undefined =>
  typeof structured === 'object' &&
  structured !== null &&
  'output' in structured &&
  typeof (structured as { output?: unknown }).output === 'string'
    ? (structured as { output: string }).output
    : undefined

try {
  await claim(
    'collapseCarriageReturns leaves clean text unchanged and collapses bare CR redraws',
    () => {
      const clean = 'line one\nline two\n'
      assert.equal(collapseCarriageReturns(clean), clean)
      assert.equal(collapseCarriageReturns('a\r\nb\r\n'), 'a\nb\n')
      assert.equal(collapseCarriageReturns('10%\r50%\r100%\n'), '100%\n')
      assert.equal(collapseCarriageReturns('progress 40%\rprogress 80%\r\n'), 'progress 80%\n')
      assert.equal(collapseCarriageReturns('10%\r50%\r'), '50%')
      assert.equal(collapseCarriageReturns('\r\r'), '')
      assert.equal(
        collapseCarriageReturns('start\n1%\r2%\r100% done\nend\n'),
        'start\n100% done\nend\n'
      )
    }
  )

  await claim(
    'createDevBashToolDefinition collapses CR on success, non-zero exit, and thrown errors while preserving clean output and clean errors',
    async () => {
      const bash = createDevBashToolDefinition(api, dir)
      const ctx = {
        sessionManager: api.SessionManager.inMemory(dir),
      } as unknown as Parameters<typeof bash.execute>[4]

      const progress = await bash.execute(
        'call-progress',
        { command: String.raw`printf '10%%\r50%%\r100%%\n'` },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(progress.content), '100%\n')
      assert.equal(outputOf(progress.structuredContent), '100%\n')

      const clean = await bash.execute(
        'call-clean',
        { command: String.raw`printf 'hello\nworld\n'` },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(clean.content), 'hello\nworld\n')
      assert.equal(outputOf(clean.structuredContent), 'hello\nworld\n')

      const nonZero = await bash.execute(
        'call-nonzero',
        { command: String.raw`printf '10%%\r99%%\rfailed\n'; exit 1` },
        undefined,
        undefined,
        ctx
      )
      assert.doesNotMatch(textOf(nonZero.content), /10%|99%/)
      assert.match(textOf(nonZero.content), /failed/)
      assert.equal(outputOf(nonZero.structuredContent), 'failed\n')

      const crTimeoutBash = createDevBashToolDefinition(api, dir, {
        operations: {
          exec: async (_command, _cwd, { onData }) => {
            onData(Buffer.from('10%\r99%\rworking\n'))
            throw new Error('timeout:1')
          },
        },
      })
      await assert.rejects(
        () =>
          crTimeoutBash.execute('call-cr-timeout', { command: 'fake' }, undefined, undefined, ctx),
        error => {
          assert.ok(error instanceof Error)
          assert.doesNotMatch(error.message, /10%|99%/)
          assert.match(error.message, /working/)
          assert.match(error.message, /Command timed out/)
          return true
        }
      )

      const cleanError = new Error('spawn failed cleanly')
      const cleanErrorBash = createDevBashToolDefinition(api, dir, {
        operations: {
          exec: async () => {
            throw cleanError
          },
        },
      })
      await assert.rejects(
        () =>
          cleanErrorBash.execute(
            'call-clean-error',
            { command: 'fake' },
            undefined,
            undefined,
            ctx
          ),
        error => error === cleanError
      )
    }
  )

  await claim('defineTool keeps bash, read, write, and edit definitions valid', () => {
    const wrappedBash = api.defineTool(createDevBashToolDefinition(api, dir))
    assert.equal(wrappedBash.name, 'bash')
    assert.equal(typeof wrappedBash.execute, 'function')

    const wrappedRead = api.defineTool(createDevReadToolDefinition(api, dir))
    assert.equal(wrappedRead.name, 'read')
    assert.equal(typeof wrappedRead.execute, 'function')

    const wrappedWrite = api.defineTool(createDevWriteToolDefinition(api, dir))
    assert.equal(wrappedWrite.name, 'write')
    assert.equal(typeof wrappedWrite.execute, 'function')

    const wrappedEdit = api.defineTool(createDevEditToolDefinition(api, dir))
    assert.equal(wrappedEdit.name, 'edit')
    assert.equal(typeof wrappedEdit.execute, 'function')
  })

  await claim(
    'createDevReadToolDefinition enforces 56 KB / 1500-line formatted numbered reads, full-file-only raw reads up to 1 MB, clamping, and images',
    async () => {
      assert.equal(
        parseOutOfBoundsTotal('Offset 1374 is beyond end of file (578 lines total)'),
        578
      )
      assert.equal(parseOutOfBoundsTotal('ENOENT: missing'), undefined)
      assert.equal(
        formatNumberedReadOutput('alpha\nbeta', 'demo.ts', 1),
        '[demo.ts: lines 1-2 of 2]\n1| alpha\n2| beta'
      )

      const samplePath = join(dir, 'sample.ts')
      const sampleLines = Array.from(
        { length: 60 },
        (_, index) => `const v${index + 1} = ${index + 1}`
      )
      writeFileSync(samplePath, sampleLines.join('\n'), 'utf8')

      const readTool = createDevReadToolDefinition(api, dir)
      const writeTool = createDevWriteToolDefinition(api, dir)
      const ctx = {
        cwd: dir,
        sessionManager: api.SessionManager.inMemory(dir),
      } as unknown as Parameters<typeof readTool.execute>[4]

      const sliced = await readTool.execute(
        'read-slice',
        { path: 'sample.ts', offset: 10, limit: 3 },
        undefined,
        undefined,
        ctx
      )
      assert.equal(
        textOf(sliced.content),
        '[sample.ts: lines 10-12 of 60]\n10| const v10 = 10\n11| const v11 = 11\n12| const v12 = 12\n\n[48 more lines in file. Use offset=13 to continue.]'
      )
      assert.equal(sliced.structuredContent, textOf(sliced.content))

      await assert.rejects(
        () =>
          readTool.execute(
            'read-raw-range',
            { path: 'sample.ts', offset: 10, limit: 2, raw: true } as unknown as Parameters<
              typeof readTool.execute
            >[1],
            undefined,
            undefined,
            ctx
          ),
        /cannot be combined with offset or limit/
      )

      const bigRawContent = `\uFEFF${Array.from(
        { length: 2200 },
        (_, index) => `line ${String(index + 1).padStart(5, '0')} ${'x'.repeat(40)}`
      ).join('\r\n')}\r\n`
      assert.ok(Buffer.byteLength(bigRawContent, 'utf8') > 50 * 1024)
      const bigRawPath = join(dir, 'big-raw.txt')
      writeFileSync(bigRawPath, bigRawContent, 'utf8')
      const bigRawRead = await readTool.execute(
        'read-big-raw',
        { path: 'big-raw.txt', raw: true } as unknown as Parameters<typeof readTool.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(bigRawRead.content), bigRawContent)
      assert.equal(bigRawRead.structuredContent, bigRawContent)
      assert.doesNotMatch(textOf(bigRawRead.content), /\[Showing lines/)

      const roundTripPath = join(dir, 'round-trip.txt')
      const transformed = textOf(bigRawRead.content).replace('line 02200', 'LAST 02200')
      const writeRes = await writeTool.execute(
        'write-round-trip',
        { path: 'round-trip.txt', content: transformed },
        undefined,
        undefined,
        ctx
      )
      assert.match(textOf(writeRes.content), /Wrote round-trip\.txt \(2200 lines, /)
      assert.equal(readFileSync(roundTripPath, 'utf8'), transformed)

      const numberedBig = await readTool.execute(
        'read-numbered-big',
        { path: 'big-raw.txt' },
        undefined,
        undefined,
        ctx
      )
      const numberedBigText = textOf(numberedBig.content)
      assert.ok(
        Buffer.byteLength(numberedBigText, 'utf8') <= READ_DEFAULT_MAX_BYTES,
        `formatted read exceeded 56 KB: ${Buffer.byteLength(numberedBigText, 'utf8')}`
      )
      assert.match(
        numberedBigText,
        /\[Showing lines 1-\d+ of 2201 \(56 KB limit\)\. Use offset=\d+ to continue\.\]/
      )

      const shortManyPath = join(dir, 'many-short.txt')
      writeFileSync(
        shortManyPath,
        Array.from({ length: 1800 }, (_, i) => `x${i + 1}`).join('\n'),
        'utf8'
      )
      const shortMany = await readTool.execute(
        'read-many-short',
        { path: 'many-short.txt' },
        undefined,
        undefined,
        ctx
      )
      assert.match(
        textOf(shortMany.content),
        new RegExp(
          `\\[Showing lines 1-${READ_DEFAULT_MAX_LINES} of 1800\\. Use offset=${READ_DEFAULT_MAX_LINES + 1} to continue\\.\\]`
        )
      )

      const singleHugePath = join(dir, 'single-huge.txt')
      writeFileSync(singleHugePath, 'a'.repeat(READ_DEFAULT_MAX_BYTES + 1024), 'utf8')
      const singleHuge = await readTool.execute(
        'read-single-huge',
        { path: 'single-huge.txt' },
        undefined,
        undefined,
        ctx
      )
      assert.match(textOf(singleHuge.content), /^\[Line 1 is .+, exceeds 56 KB limit\. Use bash:/)

      const overRawPath = join(dir, 'over-raw.txt')
      writeFileSync(overRawPath, 'z'.repeat(READ_RAW_MAX_BYTES + 64), 'utf8')
      await assert.rejects(
        () =>
          readTool.execute(
            'read-over-raw',
            { path: 'over-raw.txt', raw: true } as unknown as Parameters<
              typeof readTool.execute
            >[1],
            undefined,
            undefined,
            ctx
          ),
        /exceeds raw read's 1 MB limit/
      )

      const customOverRaw = createDevReadToolDefinition(api, dir, {
        operations: {
          access: async () => undefined,
          readFile: async () => Buffer.alloc(READ_RAW_MAX_BYTES + 1, 0x61),
        },
      })
      await assert.rejects(
        () =>
          customOverRaw.execute(
            'read-custom-over-raw',
            { path: 'virtual.txt', raw: true } as unknown as Parameters<
              typeof customOverRaw.execute
            >[1],
            undefined,
            undefined,
            ctx
          ),
        /exceeds raw read's 1 MB limit/
      )

      const zeroLimit = await readTool.execute(
        'read-zero-limit',
        { path: 'sample.ts', offset: 1, limit: 0 },
        undefined,
        undefined,
        ctx
      )
      assert.doesNotMatch(textOf(zeroLimit.content), /exceeds 56 KB limit/)
      assert.match(textOf(zeroLimit.content), /more lines in file/)

      const shortPath = join(dir, 'short-five.ts')
      writeFileSync(shortPath, 'a\nb\nc\nd\ne', 'utf8')
      const clampedShort = await readTool.execute(
        'read-clamped-short',
        { path: 'short-five.ts', offset: 100 },
        undefined,
        undefined,
        ctx
      )
      assert.match(
        textOf(clampedShort.content),
        /^\[short-five\.ts: offset 100 is past end of file \(5 lines total; offset is 1-indexed line number\); showing lines 1-5 of 5\]\n1\| a/
      )

      const abortedRead = new AbortController()
      abortedRead.abort()
      await assert.rejects(
        () =>
          readTool.execute(
            'read-aborted',
            { path: 'sample.ts' },
            abortedRead.signal,
            undefined,
            ctx
          ),
        /Operation aborted/
      )

      const fakeBmpPath = join(dir, 'not-bmp.txt')
      writeFileSync(fakeBmpPath, 'BM not actually a bitmap header at all\nline two\n', 'utf8')
      const fakeBmpRead = await readTool.execute(
        'read-fake-bmp',
        { path: 'not-bmp.txt' },
        undefined,
        undefined,
        ctx
      )
      assert.match(
        textOf(fakeBmpRead.content),
        /^\[not-bmp\.txt: lines 1-3 of 3\]\n1\| BM not actually/
      )

      const clamped = await readTool.execute(
        'read-clamped',
        { path: 'sample.ts', offset: 1374 },
        undefined,
        undefined,
        ctx
      )
      assert.match(
        textOf(clamped.content),
        /^\[sample\.ts: offset 1374 is past end of file \(60 lines total; offset is 1-indexed line number\); showing lines 21-60 of 60\]\n21\| const v21 = 21/
      )
      assert.match(textOf(clamped.content), /60\| const v60 = 60$/)

      await assert.rejects(
        () => readTool.execute('read-missing', { path: 'missing.ts' }, undefined, undefined, ctx),
        /ENOENT/
      )

      const pngPath = join(dir, 'pixel.png')
      writeFileSync(
        pngPath,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
          'base64'
        )
      )
      const unresizedRead = createDevReadToolDefinition(api, dir, { autoResizeImages: false })
      const imageRead = await unresizedRead.execute(
        'read-image',
        { path: 'pixel.png' },
        undefined,
        undefined,
        ctx
      )
      assert.equal(typeof imageRead.structuredContent, 'object')
      assert.equal((imageRead.structuredContent as { type?: string }).type, 'image')

      const rawImageRead = await unresizedRead.execute(
        'read-image-raw',
        { path: 'pixel.png', raw: true } as unknown as Parameters<typeof unresizedRead.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal((rawImageRead.structuredContent as { type?: string }).type, 'image')

      const omittedImageRead = await readTool.execute(
        'read-image-omitted',
        { path: 'pixel.png' },
        undefined,
        undefined,
        ctx
      )
      assert.ok(omittedImageRead.content.every(item => item.type === 'text'))
      assert.equal(typeof omittedImageRead.structuredContent, 'string')
      assert.match(textOf(omittedImageRead.content), /^Read image file pixel\.png/)
      assert.doesNotMatch(textOf(omittedImageRead.content), /^\[pixel\.png: lines/)
    }
  )

  await claim(
    'createDevWriteToolDefinition reports line/byte deltas and enforces the 2 MB write cap before touching disk',
    async () => {
      const writeTool = createDevWriteToolDefinition(api, dir)
      const ctx = {
        cwd: dir,
        sessionManager: api.SessionManager.inMemory(dir),
      } as unknown as Parameters<typeof writeTool.execute>[4]

      const created = await writeTool.execute(
        'write-new',
        { path: 'delta.txt', content: 'one\ntwo\nthree\n' },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(created.content), 'Wrote delta.txt (3 lines, 14 B).')

      const overwritten = await writeTool.execute(
        'write-overwrite',
        { path: 'delta.txt', content: 'one\ntwo\n' },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(overwritten.content), 'Wrote delta.txt (3 -> 2 lines, 8 B).')

      await assert.rejects(
        () =>
          writeTool.execute(
            'write-too-big',
            { path: 'delta.txt', content: 'x'.repeat(WRITE_MAX_BYTES + 1) },
            undefined,
            undefined,
            ctx
          ),
        /exceeds write's 2 MB limit/
      )
      assert.equal(readFileSync(join(dir, 'delta.txt'), 'utf8'), 'one\ntwo\n')

      const customWriteLog: string[] = []
      const customWrite = createDevWriteToolDefinition(api, dir, {
        operations: {
          mkdir: async target => {
            customWriteLog.push(`mkdir:${target}`)
          },
          writeFile: async (target, content) => {
            customWriteLog.push(`write:${target}:${content.length}`)
          },
        },
      })
      const customWritten = await customWrite.execute(
        'write-custom-ok',
        { path: 'virtual-out.txt', content: 'alpha\nbeta\n' },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(customWritten.content), 'Wrote virtual-out.txt (2 lines, 11 B).')
      assert.ok(customWriteLog.some(entry => entry.startsWith('write:')))
      const logCountBeforeReject = customWriteLog.length
      await assert.rejects(
        () =>
          customWrite.execute(
            'write-custom-too-big',
            { path: 'virtual-out.txt', content: 'x'.repeat(WRITE_MAX_BYTES + 1) },
            undefined,
            undefined,
            ctx
          ),
        /exceeds write's 2 MB limit/
      )
      assert.equal(customWriteLog.length, logCountBeforeReject)
    }
  )

  await claim(
    'createDevEditToolDefinition supports hunks (preserving BOM, CRLF, and custom operations), prefix stripping, escape/indent repair, and diagnostics',
    async () => {
      assert.equal(stripLineNumberPrefixes('10| alpha\n11| beta'), 'alpha\nbeta')
      assert.equal(stripLineNumberPrefixes('const x = 1'), 'const x = 1')

      const nameExpr = `\${name}`
      const yExpr = `\${y}`
      const sampleContent = `  const msg = \`hi ${nameExpr}\\n\`\n  return msg`
      assert.deepEqual(
        tryEscapeAndIndentRepair(
          sampleContent,
          `  const msg = \\\`hi \\${nameExpr}\\n\\\``,
          `  const msg = \\\`bye \\${nameExpr}\\n\\\``
        ),
        {
          oldText: `  const msg = \`hi ${nameExpr}\\n\``,
          newText: `  const msg = \`bye ${nameExpr}\\n\``,
        }
      )
      assert.equal(
        tryEscapeAndIndentRepair(
          'const s = "hello\\nworld"\n',
          'const s = "hello\nworld"',
          'const s = "bye\nworld"'
        ),
        undefined
      )
      assert.equal(
        tryEscapeAndIndentRepair(
          'line1\nline2\n',
          String.raw`line1\nline2`,
          String.raw`new1\nnew2`
        ),
        undefined
      )
      assert.deepEqual(
        tryEscapeAndIndentRepair(
          sampleContent,
          `const msg = \`hi ${nameExpr}\\n\`\nreturn msg`,
          'const msg = `ok`\nreturn msg'
        ),
        {
          oldText: `  const msg = \`hi ${nameExpr}\\n\`\n  return msg`,
          newText: '  const msg = `ok`\n  return msg',
        }
      )
      assert.equal(tryEscapeAndIndentRepair('  a\n    b', 'a\n  b\n', 'x\ny'), undefined)
      assert.match(
        findBestMatchDiagnostic(sampleContent, 'const msg = "different"'),
        /Closest region in file.*L1: "  const msg = `hi \$\{name\}\\\\n`"/s
      )

      const editPath = join(dir, 'target.ts')
      writeFileSync(editPath, 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4', 'utf8')
      const editTool = createDevEditToolDefinition(api, dir)
      const ctx = {
        cwd: dir,
        sessionManager: api.SessionManager.inMemory(dir),
      } as unknown as Parameters<typeof editTool.execute>[4]

      await editTool.execute(
        'edit-hunk-unique',
        {
          path: 'target.ts',
          hunks: [{ startLine: 2, endLine: 2, newLines: [`const b = \`x ${yExpr}\``] }],
        } as unknown as Parameters<typeof editTool.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(
        readFileSync(editPath, 'utf8'),
        `const a = 1\nconst b = \`x ${yExpr}\`\nconst c = 3\nconst d = 4`
      )

      await editTool.execute(
        'edit-hunk-insert-delete',
        {
          path: 'target.ts',
          hunks: [
            { startLine: 1, endLine: 0, newLines: ['// header'] },
            { startLine: 4, endLine: 4, newLines: [] },
          ],
        } as unknown as Parameters<typeof editTool.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(
        readFileSync(editPath, 'utf8'),
        `// header\nconst a = 1\nconst b = \`x ${yExpr}\`\nconst c = 3`
      )

      const crlfBomPath = join(dir, 'duplicate-crlf.txt')
      writeFileSync(crlfBomPath, '\uFEFFdup\r\ndup\r\ndup', 'utf8')
      const opsLog: string[] = []
      const guardedEdit = createDevEditToolDefinition(api, dir, {
        operations: {
          access: async path => {
            opsLog.push(`access:${path}`)
          },
          readFile: async path => {
            opsLog.push(`read:${path}`)
            return readFileSync(path)
          },
          writeFile: async (path, content) => {
            opsLog.push(`write:${path}`)
            writeFileSync(path, content, 'utf8')
          },
        },
      })
      await guardedEdit.execute(
        'edit-hunk-duplicate',
        {
          path: 'duplicate-crlf.txt',
          hunks: [{ startLine: 2, endLine: 2, newLines: ['middle'] }],
        } as unknown as Parameters<typeof guardedEdit.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(readFileSync(crlfBomPath, 'utf8'), '\uFEFFdup\r\nmiddle\r\ndup')
      assert.ok(opsLog.some(entry => entry.startsWith('access:')))
      assert.ok(opsLog.some(entry => entry.startsWith('write:')))

      await editTool.execute(
        'edit-prefixed-and-escaped',
        {
          path: 'target.ts',
          edits: [
            {
              oldText: `2| const a = 1\n3| const b = \\\`x \\${yExpr}\\\``,
              newText: '2| const a = 10\n3| const b = `z`',
            },
          ],
        },
        undefined,
        undefined,
        ctx
      )
      assert.equal(
        readFileSync(editPath, 'utf8'),
        '// header\nconst a = 10\nconst b = `z`\nconst c = 3'
      )

      await assert.rejects(
        () =>
          editTool.execute(
            'edit-diag-miss',
            {
              path: 'target.ts',
              edits: [{ oldText: 'const a = 999', newText: 'const a = 0' }],
            },
            undefined,
            undefined,
            ctx
          ),
        /Closest region in file.*L2: "const a = 10"/s
      )

      await assert.rejects(
        () =>
          editTool.execute(
            'edit-mixed-invalid',
            {
              path: 'target.ts',
              hunks: [{ startLine: 1, endLine: 1, newLines: ['x'] }],
              edits: [{ oldText: 'const c = 3', newText: 'const c = 4' }],
            } as unknown as Parameters<typeof editTool.execute>[1],
            undefined,
            undefined,
            ctx
          ),
        /cannot combine hunks and edits/
      )

      const numberedFixturePath = join(dir, 'numbered-fixture.ts')
      writeFileSync(numberedFixturePath, '1| alpha\n2| beta\nconst expected = ""\n', 'utf8')
      await editTool.execute(
        'edit-preserve-numbered-exact',
        {
          path: 'numbered-fixture.ts',
          edits: [
            { oldText: '1| alpha\n2| beta', newText: '1| gamma\n2| beta' },
            { oldText: 'const expected = ""', newText: 'const expected = `\n1| alpha\n2| beta\n`' },
          ],
        },
        undefined,
        undefined,
        ctx
      )
      assert.equal(
        readFileSync(numberedFixturePath, 'utf8'),
        '1| gamma\n2| beta\nconst expected = `\n1| alpha\n2| beta\n`\n'
      )

      const fuzzyDupPath = join(dir, 'fuzzy-dup.txt')
      writeFileSync(fuzzyDupPath, 'foo   \nfoo\nbaz\n', 'utf8')
      const fuzzyRes = await editTool.execute(
        'edit-hunk-fuzzy-dup',
        {
          path: 'fuzzy-dup.txt',
          hunks: [
            { startLine: 1, endLine: 1, newText: 'bar' },
            { startLine: 3, endLine: 3, newText: '' },
          ],
        } as unknown as Parameters<typeof editTool.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(readFileSync(fuzzyDupPath, 'utf8'), 'bar\nfoo\n')
      assert.match(
        String((fuzzyRes.details as { patch?: string } | undefined)?.patch ?? ''),
        /^--- a\/fuzzy-dup\.txt\n\+\+\+ b\/fuzzy-dup\.txt\n@@ -1,1 \+1,1 @@/m
      )

      const hugeEditPath = join(dir, 'huge-edit.txt')
      writeFileSync(hugeEditPath, `${'a'.repeat(EDIT_MAX_BYTES + 64)}\n`, 'utf8')
      await assert.rejects(
        () =>
          editTool.execute(
            'edit-over-cap-hunks',
            {
              path: 'huge-edit.txt',
              hunks: [{ startLine: 1, endLine: 1, newLines: ['x'] }],
            } as unknown as Parameters<typeof editTool.execute>[1],
            undefined,
            undefined,
            ctx
          ),
        /exceeds edit's 4 MB limit/
      )
      await assert.rejects(
        () =>
          editTool.execute(
            'edit-over-cap-edits',
            {
              path: 'huge-edit.txt',
              edits: [{ oldText: 'aaaa', newText: 'bbbb' }],
            },
            undefined,
            undefined,
            ctx
          ),
        /exceeds edit's 4 MB limit/
      )
      let customEditReads = 0
      let customWrittenText = ''
      const customSingleReadEdit = createDevEditToolDefinition(api, dir, {
        operations: {
          access: async () => undefined,
          readFile: async () => {
            customEditReads += 1
            return Buffer.from('const alpha = 1\nconst beta = 2\n', 'utf8')
          },
          writeFile: async (_target, content) => {
            customWrittenText = content
          },
        },
      })
      await customSingleReadEdit.execute(
        'edit-custom-single-read',
        {
          path: 'virtual-single.ts',
          edits: [{ oldText: 'const alpha = 1', newText: 'const alpha = 9' }],
        },
        undefined,
        undefined,
        ctx
      )
      assert.equal(customEditReads, 1)
      assert.equal(customWrittenText, 'const alpha = 9\nconst beta = 2\n')

      const customHugeEdit = createDevEditToolDefinition(api, dir, {
        operations: {
          access: async () => undefined,
          readFile: async () => Buffer.alloc(EDIT_MAX_BYTES + 1, 0x61),
          writeFile: async () => undefined,
        },
      })
      await assert.rejects(
        () =>
          customHugeEdit.execute(
            'edit-custom-over-cap',
            { path: 'virtual.txt', edits: [{ oldText: 'a', newText: 'b' }] },
            undefined,
            undefined,
            ctx
          ),
        /exceeds edit's 4 MB limit/
      )

      const hunkValidationPath = join(dir, 'hunk-validation.txt')
      writeFileSync(hunkValidationPath, 'alpha\nbeta\ngamma', 'utf8')
      for (const [label, hunks, matcher] of [
        [
          'oob-start',
          [{ startLine: 10, endLine: 10, newLines: ['x'] }],
          /startLine 10 is out of bounds/,
        ],
        ['oob-end', [{ startLine: 1, endLine: 9, newLines: ['x'] }], /endLine 9 is out of bounds/],
        [
          'overlap',
          [
            { startLine: 1, endLine: 2, newLines: ['x'] },
            { startLine: 2, endLine: 3, newLines: ['y'] },
          ],
          /Overlapping hunks/,
        ],
        [
          'both-new-fields',
          [{ startLine: 1, endLine: 1, newLines: ['x'], newText: 'y' }],
          /either newLines or newText, not both/,
        ],
        ['no-op', [{ startLine: 1, endLine: 1, newLines: ['alpha'] }], /No changes made/],
      ] as const) {
        await assert.rejects(
          () =>
            editTool.execute(
              `edit-invalid-${label}`,
              { path: 'hunk-validation.txt', hunks } as unknown as Parameters<
                typeof editTool.execute
              >[1],
              undefined,
              undefined,
              ctx
            ),
          matcher
        )
      }

      await editTool.execute(
        'edit-hunk-append-eof',
        {
          path: 'hunk-validation.txt',
          hunks: [{ startLine: 4, endLine: 3, newLines: ['delta'] }],
        } as unknown as Parameters<typeof editTool.execute>[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(readFileSync(hunkValidationPath, 'utf8'), 'alpha\nbeta\ngamma\ndelta')

      const preparedArgs = editTool.prepareArguments?.({
        path: 'hunk-validation.txt',
        hunks: JSON.stringify([{ startLine: 1, endLine: 1, newLines: ['ALPHA'] }]),
      }) as { readonly hunks?: unknown }
      assert.deepEqual(preparedArgs?.hunks, [{ startLine: 1, endLine: 1, newLines: ['ALPHA'] }])

      const concurrentPath = join(dir, 'concurrent-hunks.txt')
      writeFileSync(concurrentPath, Array.from({ length: 16 }, () => 'dup').join('\n'), 'utf8')
      await Promise.all([
        editTool.execute(
          'edit-concurrent-1',
          {
            path: 'concurrent-hunks.txt',
            hunks: [{ startLine: 1, endLine: 1, newLines: ['first'] }],
          } as unknown as Parameters<typeof editTool.execute>[1],
          undefined,
          undefined,
          ctx
        ),
        editTool.execute(
          'edit-concurrent-2',
          {
            path: 'concurrent-hunks.txt',
            hunks: [{ startLine: 16, endLine: 16, newLines: ['sixteenth'] }],
          } as unknown as Parameters<typeof editTool.execute>[1],
          undefined,
          undefined,
          ctx
        ),
      ])
      const concurrentLines = readFileSync(concurrentPath, 'utf8').split('\n')
      assert.equal(concurrentLines.length, 16)
      assert.equal(concurrentLines[0], 'first')
      assert.equal(concurrentLines[15], 'sixteenth')
    }
  )

  console.log(`dev-tools-check: ${passed.length} claims passed`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
