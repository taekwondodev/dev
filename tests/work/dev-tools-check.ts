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

  await claim('defineTool keeps bash, read, and edit definitions valid', () => {
    const wrappedBash = api.defineTool(createDevBashToolDefinition(api, dir))
    assert.equal(wrappedBash.name, 'bash')
    assert.equal(typeof wrappedBash.execute, 'function')

    const wrappedRead = api.defineTool(createDevReadToolDefinition(api, dir))
    assert.equal(wrappedRead.name, 'read')
    assert.equal(typeof wrappedRead.execute, 'function')

    const wrappedEdit = api.defineTool(createDevEditToolDefinition(api, dir))
    assert.equal(wrappedEdit.name, 'edit')
    assert.equal(typeof wrappedEdit.execute, 'function')
  })

  await claim(
    'createDevReadToolDefinition numbers lines with header, supports raw opt-out, clamps out-of-bounds offset, and preserves images',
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

      const rawRead = await readTool.execute(
        'read-raw',
        { path: 'sample.ts', offset: 10, limit: 2, raw: true } as unknown as Parameters<
          typeof readTool.execute
        >[1],
        undefined,
        undefined,
        ctx
      )
      assert.equal(
        textOf(rawRead.content),
        'const v10 = 10\nconst v11 = 11\n\n[49 more lines in file. Use offset=12 to continue.]'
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

      const rawClamped = await readTool.execute(
        'read-raw-clamped',
        { path: 'sample.ts', offset: 1374, raw: true } as unknown as Parameters<
          typeof readTool.execute
        >[1],
        undefined,
        undefined,
        ctx
      )
      assert.doesNotMatch(textOf(rawClamped.content), /^\[sample\.ts:/)
      assert.match(textOf(rawClamped.content), /^const v21 = 21/)
      assert.match(textOf(rawClamped.content), /const v60 = 60$/)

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
    }
  )

  console.log(`dev-tools-check: ${passed.length} claims passed`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
