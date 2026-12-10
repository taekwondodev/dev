import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { systemErrorName } from '../src/core/error-text.ts'
import type { DevNative } from '../src/core/native.ts'
import { makeClaims } from './workspace/workspace-check-support.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dev-native-check-')))
const { claim, passed } = makeClaims()
const workers: Worker[] = []

const runTestGit = (cwd: string, ...args: string[]): string =>
  execFileSync('/usr/bin/git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })

const expectedIndexFromGit = (cwd: string): string[] => {
  const out = runTestGit(cwd, 'ls-files', '--stage', '-z')
  const set = new Set<string>()
  for (const entry of out.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    set.add(entry.startsWith('160000 ') ? `${path}/` : path)
  }
  return [...set]
}

const rewriteWithinSameSecond = (path: string, content: string, reference: bigint): void => {
  writeFileSync(path, content)
  const seconds = Number(reference / 1_000_000_000n)
  const fraction = reference % 1_000_000_000n === 500_000_000n ? 0.25 : 0.5
  utimesSync(path, seconds + fraction, seconds + fraction)
  const rewritten = lstatSync(path, { bigint: true }).mtimeNs
  assert.equal(rewritten / 1_000_000_000n, reference / 1_000_000_000n)
  assert.notEqual(rewritten, reference)
}

const copySources = (checkout: string): string => {
  mkdirSync(join(checkout, 'src/core'), { recursive: true })
  mkdirSync(join(checkout, 'src/native'), { recursive: true })
  for (const file of [
    'core/native.ts',
    'core/error-text.ts',
    'core/installation-root.ts',
    'native/dev-native.c',
  ])
    copyFileSync(new URL(`../src/${file}`, import.meta.url), join(checkout, 'src', file))
  return pathToFileURL(join(checkout, 'src/core/native.ts')).href
}

try {
  await claim(
    'systemErrorName names positive errno values and returns undefined for values Node rejects',
    () => {
      assert.equal(systemErrorName(2), 'ENOENT')
      assert.equal(systemErrorName(13), 'EACCES')
      assert.equal(systemErrorName(0), undefined)
      assert.equal(systemErrorName(-5), undefined)
      assert.equal(systemErrorName(1.5), undefined)
    }
  )
  await claim(
    'dev-native.c fails to compile when it calls an unsafe open, chmod, clone, lock, string or libc function directly',
    async () => {
      const { nativeLintFlags, nativeSourcePath, nodeIncludeDirectory } =
        await import('../src/core/native.ts')
      const source = readFileSync(nativeSourcePath, 'utf8')
      const directory = join(root, 'poison')
      mkdirSync(directory)
      const calls = [
        'open("/x", O_RDONLY)',
        'openat(AT_FDCWD, "x", O_RDONLY)',
        'fchmodat(AT_FDCWD, "x", 0600, 0)',
        'fchmod(0, 0600)',
        'creat("/x", 0600)',
        'fclonefileat(0, AT_FDCWD, "x", 0)',
        'flock(0, LOCK_UN)',
        '(int)napi_get_value_string_utf8(NULL, NULL, NULL, 0, NULL)',
        'rand()',
        '(int)strlen(strcpy(NULL, ""))',
      ]
      const probes = calls
        .map(
          (call, index) =>
            `int dev_poison_probe_${index}(void);\nint dev_poison_probe_${index}(void) { return ${call}; }`
        )
        .join('\n')
      const file = join(directory, 'probe.c')
      const content = `${source}\n${probes}\n`
      writeFileSync(file, content)
      const outcome = await new Promise<{
        readonly status: number | null
        readonly stderr: string
      }>((resolve, reject) => {
        const child = spawn(
          'clang',
          [
            '-fsyntax-only',
            '-ferror-limit=0',
            ...nativeLintFlags,
            `-I${nodeIncludeDirectory()}`,
            file,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] }
        )
        let stderr = ''
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk
        })
        child.once('error', reject)
        child.once('close', status => resolve({ status, stderr }))
      })
      assert.notEqual(outcome.status, 0)
      const lines = content.split('\n')
      const poisonedProbes = [
        ...outcome.stderr.matchAll(
          /probe\.c:(\d+):\d+: error: attempt to use a poisoned identifier/g
        ),
      ].map(([, line]) =>
        Number(/dev_poison_probe_(\d+)\(void\) \{/.exec(lines[Number(line) - 1] ?? '')?.[1])
      )
      assert.deepEqual(
        poisonedProbes.toSorted((left, right) => left - right),
        calls.map((_, index) => index),
        outcome.stderr
      )
    }
  )
  await claim('same-process workers publish independent native builds', async () => {
    const entry = copySources(join(root, 'race'))
    const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const run = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const worker = new Worker(
          `
        const { parentPort, workerData } = require('node:worker_threads')
        const fs = require('node:fs')
        const { syncBuiltinESMExports } = require('node:module')
        const rendezvous = new Int32Array(workerData.barrier)
        const rename = fs.renameSync
        fs.renameSync = (from, to) => {
          Atomics.add(rendezvous, 0, 1)
          Atomics.notify(rendezvous, 0)
          while (Atomics.load(rendezvous, 0) < 2) {
            if (Atomics.wait(rendezvous, 0, 1, 10000) === 'timed-out')
              throw new Error('The second compiler never reached publication')
          }
          return rename(from, to)
        }
        syncBuiltinESMExports()
        import(workerData.entry).then(({ ensureNative }) => {
          parentPort.postMessage(ensureNative())
        })
      `,
          { eval: true, workerData: { barrier, entry } }
        )
        workers.push(worker)
        worker.once('message', resolve)
        worker.once('error', reject)
        worker.once('exit', code => {
          if (code !== 0) reject(new Error(`Native build worker exited ${code}`))
        })
      })
    const [artifact, other] = await Promise.all([run(), run()])
    assert.ok(artifact)
    assert.equal(artifact, other)
    assert.deepEqual(readdirSync(join(root, 'race/.dev/native')), [basename(artifact)])
  })

  await claim(
    'a missing compiler names the Xcode Command Line Tools and its spawn cause, and the process keeps that failure',
    () => {
      const checkout = join(root, 'no-compiler')
      const entry = copySources(checkout)
      const script = `
        const { native } = await import(${JSON.stringify(entry)})
        const attempt = () => { try { native(); return 'loaded' } catch (failure) { return failure.message } }
        const first = attempt()
        process.env.PATH = ${JSON.stringify(process.env.PATH ?? '')}
        console.log(JSON.stringify({ first, second: attempt() }))
      `
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { PATH: join(checkout, 'no-bin') },
        encoding: 'utf8',
      })
      const { first, second } = JSON.parse(output) as {
        first: string
        second: string
      }
      assert.match(first, /xcode-select --install: .*ENOENT/)
      assert.doesNotMatch(first, /undefined/)
      assert.equal(second, first)
      assert.equal(existsSync(join(checkout, '.dev/native')), true)
      assert.deepEqual(readdirSync(join(checkout, '.dev/native')), [])
    }
  )
  await claim(
    'an exclusive rename publishes with a single link and never replaces an existing destination',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const directory = join(root, 'rename')
      mkdirSync(directory)
      const [candidate, published, loser] = ['candidate', 'published', 'loser'].map(name =>
        join(directory, name)
      )
      writeFileSync(candidate, 'first')
      writeFileSync(loser, 'second')
      assert.equal(native().renameExclusive(candidate, published), true)
      assert.equal(existsSync(candidate), false)
      assert.equal(lstatSync(published).nlink, 1)
      assert.equal(native().renameExclusive(loser, published), false)
      assert.equal(readFileSync(published, 'utf8'), 'first')
      assert.equal(readFileSync(loser, 'utf8'), 'second')
      assert.throws(
        () => native().renameExclusive(candidate, join(directory, 'absent')),
        /ENOENT|No such file/
      )
    }
  )
  await claim(
    'verifySqliteFiles enforces parent privacy, regular single-link files, private sidecars and exact uid validation',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const uid = process.getuid?.() ?? 0
      const base = join(root, 'sqlite-verify')
      const privateDir = join(base, 'private')
      mkdirSync(privateDir, { recursive: true, mode: 0o700 })
      chmodSync(privateDir, 0o700)
      const dbPath = join(privateDir, 'records.sqlite')
      writeFileSync(dbPath, 'fixture', { mode: 0o600 })
      chmodSync(dbPath, 0o600)
      const stat = lstatSync(dbPath, { bigint: true })
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, privateDir), {
        ok: true,
        identity: `${stat.dev}:${stat.ino}`,
      })
      assert.throws(() => native().verifySqliteFiles(dbPath, Number.NaN, privateDir))
      assert.throws(() => native().verifySqliteFiles(dbPath, -1, privateDir))
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, join(base, 'no-such-dir')), {
        ok: false,
        kind: 'dir-missing',
        target: join(base, 'no-such-dir'),
      })
      const parentLink = join(base, 'dir-link')
      symlinkSync(privateDir, parentLink)
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, parentLink), {
        ok: false,
        kind: 'dir-unsafe',
        target: parentLink,
      })
      const publicDir = join(base, 'public')
      mkdirSync(publicDir, { mode: 0o755 })
      chmodSync(publicDir, 0o755)
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, publicDir), {
        ok: false,
        kind: 'dir-not-private',
        target: publicDir,
      })
      const missingDb = join(privateDir, 'missing.sqlite')
      assert.deepEqual(native().verifySqliteFiles(missingDb, uid, privateDir), {
        ok: false,
        kind: 'missing',
        target: missingDb,
      })
      const dbLink = join(privateDir, 'link.sqlite')
      symlinkSync(dbPath, dbLink)
      assert.deepEqual(native().verifySqliteFiles(dbLink, uid, privateDir), {
        ok: false,
        kind: 'file-unsafe',
        target: dbLink,
      })
      const hardlinked = join(privateDir, 'hardlinked.sqlite')
      writeFileSync(hardlinked, 'fixture', { mode: 0o600 })
      chmodSync(hardlinked, 0o600)
      linkSync(hardlinked, join(privateDir, 'hardlinked-alias.sqlite'))
      assert.deepEqual(native().verifySqliteFiles(hardlinked, uid, privateDir), {
        ok: false,
        kind: 'file-unsafe',
        target: hardlinked,
      })
      const publicDb = join(privateDir, 'public.sqlite')
      writeFileSync(publicDb, 'fixture', { mode: 0o644 })
      chmodSync(publicDb, 0o644)
      assert.deepEqual(native().verifySqliteFiles(publicDb, uid, privateDir), {
        ok: false,
        kind: 'file-not-private',
        target: publicDb,
      })
      const walPath = `${dbPath}-wal`
      writeFileSync(walPath, 'wal', { mode: 0o600 })
      chmodSync(walPath, 0o600)
      const walHardlink = join(privateDir, 'wal-alias')
      linkSync(walPath, walHardlink)
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, privateDir), {
        ok: false,
        kind: 'sidecar-unsafe',
        target: walPath,
      })
      assert.deepEqual(native().verifySqliteSidecars(dbPath, uid), {
        ok: false,
        kind: 'sidecar-unsafe',
        target: walPath,
      })
      rmSync(walHardlink)
      assert.equal(native().verifySqliteFiles(dbPath, uid, privateDir).ok, true)
      assert.equal(native().verifySqliteSidecars(dbPath, uid), null)
      chmodSync(walPath, 0o644)
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, privateDir), {
        ok: false,
        kind: 'sidecar-unsafe',
        target: walPath,
      })
      rmSync(walPath)
      const shmPath = `${dbPath}-shm`
      symlinkSync(dbPath, shmPath)
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, privateDir), {
        ok: false,
        kind: 'sidecar-unsafe',
        target: shmPath,
      })
    }
  )

  await claim(
    'withNativeAddon propagates a validated token on cold boot, clears DEV_NATIVE_ADDON on adoption, and rejects stale or mismatched tokens',
    () => {
      const checkout = join(root, 'addon-env')
      const entry = copySources(checkout)
      const parentScript = `
        const { withNativeAddon, ensureNative } = await import(${JSON.stringify(entry)})
        const env = withNativeAddon({})
        console.log(JSON.stringify({ token: env.DEV_NATIVE_ADDON, artifact: ensureNative() }))
      `
      const parentOut = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', parentScript], {
          encoding: 'utf8',
        })
      ) as { token: string; artifact: string }
      assert.ok(parentOut.token.length > 0)
      const parsed = JSON.parse(parentOut.token) as { path: string; node: string; flags: string }
      assert.equal(parsed.path, parentOut.artifact)
      const childScript = `
        const { ensureNative } = await import(${JSON.stringify(entry)})
        console.log(JSON.stringify({ remaining: process.env.DEV_NATIVE_ADDON ?? null, artifact: ensureNative() }))
      `
      const adoptedArtifact = join(checkout, '.dev/native/dev-native-a000000000000001.node')
      copyFileSync(parentOut.artifact, adoptedArtifact)
      chmodSync(adoptedArtifact, 0o700)
      const adoptedToken = JSON.stringify({ ...parsed, path: adoptedArtifact })
      const childOut = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, DEV_NATIVE_ADDON: adoptedToken },
          encoding: 'utf8',
        })
      ) as { remaining: string | null; artifact: string }
      assert.equal(childOut.remaining, null)
      assert.equal(childOut.artifact, adoptedArtifact)

      chmodSync(adoptedArtifact, 0o777)
      const writableOut = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, DEV_NATIVE_ADDON: adoptedToken },
          encoding: 'utf8',
        })
      ) as { remaining: string | null; artifact: string }
      assert.equal(writableOut.remaining, null)
      assert.equal(writableOut.artifact, parentOut.artifact)
      chmodSync(adoptedArtifact, 0o700)

      const staleArtifact = join(checkout, '.dev/native/dev-native-0000000000000000.node')
      writeFileSync(staleArtifact, 'stale')
      const staleToken = JSON.stringify({ ...parsed, path: staleArtifact, node: '0.0.0' })
      const staleOut = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, DEV_NATIVE_ADDON: staleToken },
          encoding: 'utf8',
        })
      ) as { remaining: string | null; artifact: string }
      assert.equal(staleOut.remaining, null)
      assert.equal(staleOut.artifact, parentOut.artifact)

      const rawPathOut = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, DEV_NATIVE_ADDON: staleArtifact },
          encoding: 'utf8',
        })
      ) as { remaining: string | null; artifact: string }
      assert.equal(rawPathOut.remaining, null)
      assert.equal(rawPathOut.artifact, parentOut.artifact)
    }
  )

  await claim(
    'inspectWorktreeFiles classifies files, symlinks, directories, hardlinks, wrong devices, missing paths, parent symlinks and GCD batches',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const wt = join(root, 'worktree-inspect')
      mkdirSync(join(wt, 'plain-dir', 'nested'), { recursive: true })
      writeFileSync(join(wt, 'alpha.txt'), 'hello')
      writeFileSync(join(wt, 'plain-dir', 'nested', 'deep.txt'), 'deep')
      symlinkSync('alpha.txt', join(wt, 'link.txt'))
      symlinkSync(join(wt, 'plain-dir'), join(wt, 'dir-link'))
      linkSync(join(wt, 'alpha.txt'), join(wt, 'hardlink.txt'))
      const bulkPaths: string[] = []
      for (let i = 0; i < 70; i += 1) {
        const rel = `plain-dir/nested/bulk-${i}.txt`
        writeFileSync(join(wt, rel), `data-${i}`)
        bulkPaths.push(rel)
      }
      const dev = String(lstatSync(wt, { bigint: true }).dev)
      const paths = [
        'alpha.txt',
        'link.txt',
        'plain-dir',
        'missing.txt',
        'dir-link/nested/deep.txt',
        'no-such-dir/child.txt',
        'alpha.txt/child.txt',
        ...bulkPaths,
      ]
      const results = native().inspectWorktreeFiles(wt, dev, paths, true, true)
      assert.equal(results.length, paths.length * 3)
      assert.equal(results[0], 5)
      assert.equal(results[3], 1)
      assert.equal(results[6], 6)
      assert.equal(results[9], 2)
      assert.equal(results[12], 7)
      assert.equal(results[15], 2)
      assert.equal(results[18], 3)
      assert.ok((results[20] ?? 0) > 0)
      assert.equal(results[21], 0)
      assert.equal(results[22], 6)
      assert.equal(results[76 * 3], 0)
      assert.equal(results[76 * 3 + 1], 7)
      const ignoredParent = native().inspectWorktreeFiles(
        wt,
        dev,
        ['dir-link/nested/deep.txt'],
        false,
        false
      )
      assert.deepEqual([...ignoredParent], [0, 4, 0])
      symlinkSync(join(wt, 'gone'), join(wt, 'broken-link'))
      const brokenAncestor = native().inspectWorktreeFiles(
        wt,
        dev,
        ['broken-link/child.txt'],
        true,
        true
      )
      assert.equal(brokenAncestor[0], 7, 'a dangling symlink ancestor is refused, not absent')
      const noHardlink = native().inspectWorktreeFiles(wt, dev, ['alpha.txt'], false, true)
      assert.deepEqual([...noHardlink], [0, 5, 0])
      const wrongDev = native().inspectWorktreeFiles(wt, '999999999', ['alpha.txt'], false, true)
      assert.equal(wrongDev[0], 4)
      const empty = native().inspectWorktreeFiles(wt, dev, [], true, true)
      assert.equal(empty.length, 0)
      const restrictedDir = join(wt, 'restricted')
      mkdirSync(join(restrictedDir, 'sub'), { recursive: true, mode: 0o700 })
      writeFileSync(join(restrictedDir, 'secret.txt'), 'x')
      writeFileSync(join(restrictedDir, 'sub', 'deep.txt'), 'y')
      chmodSync(restrictedDir, 0o000)
      try {
        const unreadable = native().inspectWorktreeFiles(
          wt,
          dev,
          ['restricted/secret.txt', 'restricted/sub/deep.txt'],
          false,
          true
        )
        assert.equal(unreadable[0], 3)
        assert.ok((unreadable[2] ?? 0) > 0)
        assert.equal(unreadable[3], 3)
        assert.ok((unreadable[5] ?? 0) > 0)
      } finally {
        chmodSync(restrictedDir, 0o700)
      }
      assert.throws(() => native().inspectWorktreeFiles(wt, dev, ['/etc/passwd'], true, true))
      assert.throws(() => native().inspectWorktreeFiles(wt, dev, ['../escape'], true, true))
      assert.throws(() =>
        native().inspectWorktreeFiles(wt, dev, ['plain-dir/../alpha.txt'], true, true)
      )
      assert.throws(() => native().inspectWorktreeFiles(wt, dev, [''], true, true))
      for (const unnormalized of ['alpha.txt/', './alpha.txt', 'plain-dir//alpha.txt'])
        assert.throws(
          () => native().inspectWorktreeFiles(wt, dev, [unnormalized], true, true),
          /valid relative path/
        )
      assert.throws(() => native().inspectWorktreeFiles(wt, dev, ['alpha\0.txt'], true, true))
      assert.throws(() => native().inspectWorktreeFiles(wt, '-1', ['alpha.txt'], true, true))
      assert.throws(() =>
        native().inspectWorktreeFiles(
          wt,
          '9999999999999999999999999999999999',
          ['alpha.txt'],
          true,
          true
        )
      )
      const wrappedDev = String(BigInt(dev) + (1n << 32n))
      const wrapped = native().inspectWorktreeFiles(wt, wrappedDev, ['alpha.txt'], false, true)
      assert.equal(wrapped[0], 4)
      const wtLink = join(root, 'worktree-link')
      symlinkSync(wt, wtLink)
      assert.throws(() => native().inspectWorktreeFiles(wtLink, dev, ['alpha.txt'], true, true))
    }
  )

  await claim(
    'syncFileCoW and syncDirectoryCoW clone files with exact nanosecond reuse, 0600/0700 modes, symlink/skip filtering and stale pruning',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const cowRoot = join(root, 'cow-sync')
      const srcFile = join(cowRoot, 'src.txt')
      const dstFile = join(cowRoot, 'dst.txt')
      mkdirSync(cowRoot, { recursive: true })
      writeFileSync(srcFile, 'alpha-payload', { mode: 0o644 })
      native().syncFileCoW(srcFile, dstFile, false)
      const firstStat = lstatSync(dstFile, { bigint: true })
      const srcStat = lstatSync(srcFile, { bigint: true })
      assert.equal(readFileSync(dstFile, 'utf8'), 'alpha-payload')
      assert.equal(Number(firstStat.mode) & 0o777, 0o600)
      assert.equal(firstStat.mtimeNs, srcStat.mtimeNs)
      native().syncFileCoW(srcFile, dstFile, true)
      assert.equal(lstatSync(dstFile, { bigint: true }).ino, firstStat.ino)
      native().syncFileCoW(srcFile, dstFile, false)
      assert.notEqual(lstatSync(dstFile, { bigint: true }).ino, firstStat.ino)
      const secondIno = lstatSync(dstFile, { bigint: true }).ino
      writeFileSync(srcFile, 'updated-payload-longer')
      native().syncFileCoW(srcFile, dstFile, true)
      assert.notEqual(lstatSync(dstFile, { bigint: true }).ino, secondIno)
      assert.equal(readFileSync(dstFile, 'utf8'), 'updated-payload-longer')
      const sameSizeSrc = join(cowRoot, 'same-size-src.txt')
      const sameSizeDst = join(cowRoot, 'same-size-dst.txt')
      writeFileSync(sameSizeSrc, 'before')
      native().syncFileCoW(sameSizeSrc, sameSizeDst, false)
      rewriteWithinSameSecond(
        sameSizeSrc,
        'after!',
        lstatSync(sameSizeDst, { bigint: true }).mtimeNs
      )
      native().syncFileCoW(sameSizeSrc, sameSizeDst, true)
      assert.equal(readFileSync(sameSizeDst, 'utf8'), 'after!', 'nanosecond-only change recopied')
      const symSrc = join(cowRoot, 'sym-src.txt')
      const symDst = join(cowRoot, 'sym-dst.txt')
      symlinkSync(srcFile, symSrc)
      native().syncFileCoW(symSrc, symDst, false)
      assert.equal(existsSync(symDst), false)

      const srcDir = join(cowRoot, 'src-dir')
      const dstDir = join(cowRoot, 'dst-dir')
      mkdirSync(join(srcDir, 'nested'), { recursive: true })
      writeFileSync(join(srcDir, 'keep.ldb'), 'keep-data', { mode: 0o644 })
      writeFileSync(join(srcDir, 'LOCK'), 'lock-data')
      writeFileSync(join(srcDir, 'nested', 'inner.ldb'), 'inner-data', { mode: 0o644 })
      symlinkSync(join(srcDir, 'keep.ldb'), join(srcDir, 'link.ldb'))
      symlinkSync(join(srcDir, 'nested'), join(srcDir, 'link-dir'))
      native().syncDirectoryCoW(srcDir, dstDir, false, ['LOCK'])
      assert.equal(lstatSync(dstDir).mode & 0o777, 0o700)
      assert.equal(lstatSync(join(dstDir, 'nested')).mode & 0o777, 0o700)
      assert.equal(lstatSync(join(dstDir, 'keep.ldb')).mode & 0o777, 0o600)
      assert.equal(readFileSync(join(dstDir, 'keep.ldb'), 'utf8'), 'keep-data')
      assert.equal(readFileSync(join(dstDir, 'nested', 'inner.ldb'), 'utf8'), 'inner-data')
      assert.equal(existsSync(join(dstDir, 'LOCK')), false)
      assert.equal(existsSync(join(dstDir, 'link.ldb')), false)
      assert.equal(existsSync(join(dstDir, 'link-dir')), false)
      mkdirSync(join(dstDir, 'stale-dir'), { recursive: true })
      writeFileSync(join(dstDir, 'stale-dir', 'old.ldb'), 'old')
      writeFileSync(join(dstDir, 'stale.ldb'), 'old')
      const keepBefore = lstatSync(join(dstDir, 'keep.ldb'), { bigint: true }).ino
      const innerBefore = lstatSync(join(dstDir, 'nested', 'inner.ldb'), { bigint: true }).ino
      native().syncDirectoryCoW(srcDir, dstDir, true, ['LOCK'])
      assert.equal(lstatSync(join(dstDir, 'keep.ldb'), { bigint: true }).ino, keepBefore)
      assert.equal(
        lstatSync(join(dstDir, 'nested', 'inner.ldb'), { bigint: true }).ino,
        innerBefore
      )
      assert.equal(existsSync(join(dstDir, 'stale.ldb')), false)
      assert.equal(existsSync(join(dstDir, 'stale-dir')), false)
      rewriteWithinSameSecond(
        join(srcDir, 'keep.ldb'),
        'KEEP-DATA',
        lstatSync(join(dstDir, 'keep.ldb'), { bigint: true }).mtimeNs
      )
      native().syncDirectoryCoW(srcDir, dstDir, true, ['LOCK'])
      assert.equal(
        readFileSync(join(dstDir, 'keep.ldb'), 'utf8'),
        'KEEP-DATA',
        'nanosecond-only change recopied'
      )
      native().syncDirectoryCoW(join(cowRoot, 'missing-dir'), dstDir, true, ['LOCK'])
      assert.equal(existsSync(dstDir), false)

      assert.throws(() => native().syncFileCoW(srcFile, srcFile, false), /same file/)
      assert.equal(readFileSync(srcFile, 'utf8'), 'updated-payload-longer')
      assert.throws(() => native().syncDirectoryCoW(srcDir, srcDir, false, ['LOCK']), /same dir/)
      assert.throws(
        () => native().syncDirectoryCoW(srcDir, dstDir, false, [123 as unknown as string]),
        /skip name/
      )
      assert.equal(readFileSync(join(srcDir, 'keep.ldb'), 'utf8'), 'KEEP-DATA')
      assert.throws(() => native().syncFileCoW(`${srcFile}/`, dstFile, false), /trailing slash/)
      assert.throws(
        () => native().syncDirectoryCoW(`${srcDir}/`, dstDir, false, []),
        /trailing slash/
      )
      for (const ending of ['..', '.'])
        assert.throws(
          () => native().removePathRecursive(`${dstDir}/nested/${ending}`),
          /dot segment/
        )
      assert.throws(
        () => native().syncDirectoryCoW(join(cowRoot, 'missing-dir'), `${dstDir}/..`, true, []),
        /dot segment/
      )
      assert.throws(
        () => native().syncDirectoryCoW(srcDir, `${dstDir}/..`, true, []),
        /dot segment/
      )
      assert.throws(() => native().syncDirectoryCoW(srcDir, `${dstDir}/.`, true, []), /dot segment/)
      assert.equal(readFileSync(join(srcDir, 'keep.ldb'), 'utf8'), 'KEEP-DATA')
      assert.throws(
        () => native().syncDirectoryCoW(srcDir, join(cowRoot, 'skip-nul'), false, ['LO\0CK']),
        /skip name/
      )
      const symParentReal = join(cowRoot, 'sym-parent-real')
      const symParentLink = join(cowRoot, 'sym-parent-link')
      mkdirSync(symParentReal, { mode: 0o700 })
      symlinkSync(symParentReal, symParentLink)
      native().syncFileCoW(srcFile, join(symParentLink, 'through-symlink.txt'), false)
      assert.equal(
        readFileSync(join(symParentReal, 'through-symlink.txt'), 'utf8'),
        'updated-payload-longer'
      )
      assert.throws(
        () => native().syncFileCoW(srcFile, `${symParentReal}/..`, false),
        /dot segment/
      )
      assert.equal(
        readFileSync(join(symParentReal, 'through-symlink.txt'), 'utf8'),
        'updated-payload-longer'
      )

      const hardlinkSrcDir = join(cowRoot, 'hl-src')
      const hardlinkDstDir = join(cowRoot, 'hl-dst')
      mkdirSync(hardlinkSrcDir, { mode: 0o700 })
      mkdirSync(hardlinkDstDir, { mode: 0o700 })
      const hlSrcFile = join(hardlinkSrcDir, 'shared.txt')
      const hlDstFile = join(hardlinkDstDir, 'shared.txt')
      writeFileSync(hlSrcFile, 'shared-body', { mode: 0o600 })
      chmodSync(hlSrcFile, 0o600)
      linkSync(hlSrcFile, hlDstFile)
      assert.equal(lstatSync(hlDstFile).ino, lstatSync(hlSrcFile).ino)
      native().syncDirectoryCoW(hardlinkSrcDir, hardlinkDstDir, true, [])
      assert.equal(lstatSync(hlDstFile).nlink, 1)
      assert.notEqual(lstatSync(hlDstFile).ino, lstatSync(hlSrcFile).ino)
      const hlDirAlias = join(cowRoot, 'hl-dir-alias.txt')
      const clonedDirIno = lstatSync(hlDstFile).ino
      linkSync(hlDstFile, hlDirAlias)
      assert.equal(
        lstatSync(hlDstFile, { bigint: true }).mtimeNs,
        lstatSync(hlSrcFile, { bigint: true }).mtimeNs
      )
      assert.equal(lstatSync(hlDstFile).nlink, 2)
      native().syncDirectoryCoW(hardlinkSrcDir, hardlinkDstDir, true, [])
      assert.equal(lstatSync(hlDstFile).nlink, 1)
      assert.notEqual(lstatSync(hlDstFile).ino, clonedDirIno)

      const hlExtra = join(cowRoot, 'hl-extra.txt')
      const hlSingleDst = join(cowRoot, 'hl-single-dst.txt')
      native().syncFileCoW(hlSrcFile, hlSingleDst, false)
      const clonedSingleIno = lstatSync(hlSingleDst).ino
      linkSync(hlSingleDst, hlExtra)
      assert.equal(
        lstatSync(hlSingleDst, { bigint: true }).mtimeNs,
        lstatSync(hlSrcFile, { bigint: true }).mtimeNs
      )
      assert.equal(lstatSync(hlSingleDst).nlink, 2)
      native().syncFileCoW(hlSrcFile, hlSingleDst, true)
      assert.equal(lstatSync(hlSingleDst).nlink, 1)
      assert.notEqual(lstatSync(hlSingleDst).ino, clonedSingleIno)

      const dirOverFile = join(cowRoot, 'dir-over-file')
      mkdirSync(join(dirOverFile, 'inner'), { recursive: true })
      writeFileSync(join(dirOverFile, 'inner', 'a.txt'), 'a')
      native().syncFileCoW(srcFile, dirOverFile, false)
      assert.equal(lstatSync(dirOverFile).isFile(), true)
      assert.equal(readFileSync(dirOverFile, 'utf8'), 'updated-payload-longer')

      native().syncDirectoryCoW(srcDir, dstDir, false, ['LOCK'])
      const roStale = join(dstDir, 'ro-stale')
      mkdirSync(roStale, { mode: 0o700 })
      writeFileSync(join(roStale, 'old.txt'), 'old')
      chmodSync(roStale, 0o500)
      chmodSync(join(dstDir, 'nested'), 0o000)
      native().syncDirectoryCoW(srcDir, dstDir, true, ['LOCK'])
      assert.equal(existsSync(roStale), false)
      assert.equal(lstatSync(join(dstDir, 'nested')).mode & 0o777, 0o700)
      assert.equal(readFileSync(join(dstDir, 'nested', 'inner.ldb'), 'utf8'), 'inner-data')
    }
  )

  await claim(
    'flockAcquire, flockRelease and flockProbe enforce shared/exclusive locking, symlinks, FIFOs, mode/hardlink safety and worker-exit release',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const lockDir = join(root, 'flock-tests')
      mkdirSync(lockDir, { recursive: true })
      const lockPath = join(lockDir, 'sample.lock')
      assert.equal(native().flockProbe(lockPath, true), 'missing')
      assert.deepEqual(native().flockAcquire(lockPath, false, 0, false), {
        ok: false,
        kind: 'missing',
      })
      const exclusive = native().flockAcquire(lockPath, false, 0, true)
      assert.equal(exclusive.ok, true)
      assert.equal(native().flockProbe(lockPath, true), 'held')
      assert.deepEqual(native().flockAcquire(lockPath, true, 0, false), { ok: false, kind: 'busy' })
      assert.deepEqual(native().flockAcquire(lockPath, false, 5, false), {
        ok: false,
        kind: 'busy',
      })
      native().flockRelease(exclusive.fd)
      assert.equal(native().flockProbe(lockPath, true), 'free')
      const sharedOne = native().flockAcquire(lockPath, true, 0, false)
      const sharedTwo = native().flockAcquire(lockPath, true, 0, false)
      assert.equal(sharedOne.ok, true)
      assert.equal(sharedTwo.ok, true)
      assert.deepEqual(native().flockAcquire(lockPath, false, 0, false), {
        ok: false,
        kind: 'busy',
      })
      assert.equal(native().flockProbe(lockPath, false), 'held')
      assert.equal(native().flockProbe(lockPath, true), 'free')
      native().flockRelease(sharedOne.fd)
      native().flockRelease(sharedTwo.fd)
      const symlinkPath = join(lockDir, 'link.lock')
      symlinkSync(lockPath, symlinkPath)
      assert.equal(native().flockProbe(symlinkPath, true), 'unsafe')
      assert.deepEqual(native().flockAcquire(symlinkPath, false, 0, false), {
        ok: false,
        kind: 'unsafe',
      })
      const fifoPath = join(lockDir, 'fifo.lock')
      execFileSync('mkfifo', [fifoPath])
      assert.equal(native().flockProbe(fifoPath, true), 'unsafe')
      assert.deepEqual(native().flockAcquire(fifoPath, false, 0, false), {
        ok: false,
        kind: 'unsafe',
      })
      const held = native().flockAcquire(lockPath, false, 0, false)
      assert.equal(held.ok, true)
      chmodSync(lockPath, 0o644)
      assert.equal(native().flockProbe(lockPath, true), 'unsafe')
      chmodSync(lockPath, 0o600)
      const hardlinkPath = join(lockDir, 'hardlink.lock')
      linkSync(lockPath, hardlinkPath)
      assert.equal(native().flockProbe(lockPath, true), 'unsafe')
      rmSync(hardlinkPath)
      assert.equal(native().flockProbe(lockPath, true), 'held')
      native().flockRelease(held.fd)
      const workerLock = join(lockDir, 'worker-exit.lock')
      const holder = new Worker(
        `
          import { parentPort, workerData } from 'node:worker_threads'
          const { native } = await import(workerData.nativeUrl)
          const acquired = native().flockAcquire(workerData.lockPath, false, 0, true)
          parentPort.postMessage(acquired.ok)
          setInterval(() => {}, 1000)
        `,
        {
          eval: true,
          workerData: {
            nativeUrl: new URL('../src/core/native.ts', import.meta.url).href,
            lockPath: workerLock,
          },
        }
      )
      workers.push(holder)
      const workerHeld = await new Promise<boolean>((resolve, reject) => {
        holder.once('message', value => resolve(Boolean(value)))
        holder.once('error', reject)
      })
      assert.equal(workerHeld, true)
      assert.equal(native().flockProbe(workerLock, true), 'held')
      await holder.terminate()
      assert.equal(
        native().flockProbe(workerLock, true),
        'free',
        'worker termination releases tracked flock descriptors'
      )

      const raceLock = join(lockDir, 'spawn-race.lock')
      const created = native().flockAcquire(raceLock, false, 0, true)
      assert.equal(created.ok, true)
      native().flockRelease(created.fd)
      const racer = new Worker(
        `
          import { parentPort, workerData } from 'node:worker_threads'
          const { native } = await import(workerData.nativeUrl)
          const addon = native()
          let busy = 0
          const total = 2000
          for (let i = 0; i < total; i += 1) {
            const acquired = addon.flockAcquire(workerData.lockPath, false, 0, false)
            if (!acquired.ok) {
              busy += 1
              continue
            }
            addon.flockRelease(acquired.fd)
          }
          parentPort.postMessage({ busy, total })
        `,
        {
          eval: true,
          workerData: {
            nativeUrl: new URL('../src/core/native.ts', import.meta.url).href,
            lockPath: raceLock,
          },
        }
      )
      workers.push(racer)
      const raceState = { active: true }
      const raceDone = new Promise<{ readonly busy: number; readonly total: number }>(
        (resolve, reject) => {
          racer.once('message', value => {
            raceState.active = false
            resolve(value as { readonly busy: number; readonly total: number })
          })
          racer.once('error', cause => {
            raceState.active = false
            reject(cause)
          })
        }
      )
      const spawner = (async () => {
        while (raceState.active) {
          await Promise.all(
            Array.from(
              { length: 4 },
              () =>
                new Promise<void>(resolve => {
                  const child = spawn('/usr/bin/true', [], { cwd: lockDir, stdio: 'ignore' })
                  child.on('close', () => resolve())
                  child.on('error', () => resolve())
                })
            )
          )
        }
      })()
      const raceResult = await raceDone
      await spawner
      assert.equal(
        raceResult.busy,
        0,
        `flockRelease must unlock before close so concurrent spawns never leave a lock busy (${raceResult.busy}/${raceResult.total} busy)`
      )
    }
  )

  await claim(
    'vnodeWatcher detects file chmod, rename and directory writes via kqueue EVFILT_VNODE and unwatch stops notifications',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const dir = join(root, 'vnode-tests')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'watched.sqlite')
      const renamed = join(dir, 'watched-renamed.sqlite')
      writeFileSync(file, 'initial', { mode: 0o600 })
      const watcher = native().vnodeWatcherCreate()
      try {
        assert.equal(native().vnodeWatcherWatch(watcher, 10, dir, true), true)
        assert.equal(native().vnodeWatcherWatch(watcher, 10, file, false), true)
        assert.equal(native().vnodeWatcherPoll(watcher), null)
        chmodSync(file, 0o644)
        const afterChmod = native().vnodeWatcherPoll(watcher)
        assert.ok(afterChmod !== null && afterChmod.includes(10))
        assert.equal(native().vnodeWatcherPoll(watcher), null)
        writeFileSync(join(dir, 'sidecar.wal'), 'wal')
        const afterDirWrite = native().vnodeWatcherPoll(watcher)
        assert.ok(afterDirWrite !== null && afterDirWrite.includes(10))
        assert.equal(native().vnodeWatcherPoll(watcher), null)
        renameSync(file, renamed)
        const afterRename = native().vnodeWatcherPoll(watcher)
        assert.ok(afterRename !== null && afterRename.includes(10))
        native().vnodeWatcherUnwatch(watcher, 10)
        chmodSync(renamed, 0o600)
        assert.equal(native().vnodeWatcherPoll(watcher), null)
      } finally {
        native().vnodeWatcherClose(watcher)
      }
    }
  )

  await claim(
    'verifyGitWorkspaceLinks observes main and linked worktrees, detects config edits, and rejects mismatched links, FIFOs and missing Git structure',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const repoDir = join(root, 'git-links-repo')
      mkdirSync(join(repoDir, '.git', 'worktrees', 'wt1'), { recursive: true })
      mkdirSync(join(repoDir, '.git', 'objects'), { recursive: true })
      writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(repoDir, '.git', 'config'), '[core]\n')
      const mainLinks = native().verifyGitWorkspaceLinks(
        repoDir,
        join(repoDir, '.git'),
        join(repoDir, '.git')
      )
      assert.ok(mainLinks !== null && mainLinks.length > 0)
      const wtDir = join(root, 'git-links-wt')
      mkdirSync(wtDir, { recursive: true })
      const adminDir = join(repoDir, '.git', 'worktrees', 'wt1')
      writeFileSync(join(wtDir, '.git'), `gitdir: ${adminDir}\n`)
      writeFileSync(join(adminDir, 'HEAD'), 'ref: refs/heads/wt1\n')
      writeFileSync(join(adminDir, 'commondir'), '../..\n')
      writeFileSync(join(adminDir, 'gitdir'), `${join(wtDir, '.git')}\n`)
      const wtLinks = native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir)
      assert.equal(wtLinks, mainLinks)
      writeFileSync(join(repoDir, '.git', 'config'), '[core]\n\tbare = false\n')
      const updatedLinks = native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir)
      assert.ok(updatedLinks !== null && updatedLinks !== mainLinks)
      rmSync(join(repoDir, '.git', 'objects'), { recursive: true })
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir), null)
      mkdirSync(join(repoDir, '.git', 'objects'), { recursive: true })
      writeFileSync(join(adminDir, 'gitdir'), `${join(repoDir, '.git')}\n`)
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir), null)
      writeFileSync(join(adminDir, 'gitdir'), `${join(wtDir, '.git')}\n`)
      rmSync(join(adminDir, 'HEAD'))
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir), null)
      writeFileSync(join(adminDir, 'HEAD'), 'ref: refs/heads/wt1\n')
      writeFileSync(join(wtDir, '.git'), 'gitdir: /nonexistent/path\n')
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir), null)
      writeFileSync(join(wtDir, '.git'), `gitdir: ${adminDir}\n`)
      assert.equal(
        native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir),
        updatedLinks
      )
      const linkRepo = join(root, 'git-links-repo-alias')
      symlinkSync(repoDir, linkRepo)
      assert.equal(
        native().verifyGitWorkspaceLinks(linkRepo, join(linkRepo, '.git'), join(linkRepo, '.git')),
        null
      )
      const linkRoot = join(root, 'git-links-root-alias')
      symlinkSync(root, linkRoot)
      const viaAncestorLink = join(linkRoot, 'git-links-repo')
      assert.equal(
        native().verifyGitWorkspaceLinks(
          viaAncestorLink,
          join(viaAncestorLink, '.git'),
          join(viaAncestorLink, '.git')
        ),
        null
      )
      assert.equal(
        native().verifyGitWorkspaceLinks(
          `${repoDir}/`,
          join(repoDir, '.git'),
          join(repoDir, '.git')
        ),
        null
      )
      const regularFile = join(root, 'git-links-not-dir')
      writeFileSync(regularFile, 'plain\n')
      assert.equal(
        native().verifyGitWorkspaceLinks(regularFile, join(repoDir, '.git'), join(repoDir, '.git')),
        null
      )
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, regularFile, adminDir), null)
      assert.equal(
        native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), regularFile),
        null
      )
      const linkCheckout = join(root, 'git-links-checkout-alias')
      symlinkSync(wtDir, linkCheckout)
      assert.equal(
        native().verifyGitWorkspaceLinks(linkCheckout, join(repoDir, '.git'), adminDir),
        null
      )
      assert.equal(
        native().verifyGitWorkspaceLinks(`${wtDir}/`, join(repoDir, '.git'), adminDir),
        null
      )
      const linkCommon = join(root, 'git-links-common-alias')
      symlinkSync(join(repoDir, '.git'), linkCommon)
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, linkCommon, adminDir), null)
      const linkAdmin = join(root, 'git-links-admin-alias')
      symlinkSync(adminDir, linkAdmin)
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), linkAdmin), null)
      rmSync(join(wtDir, '.git'))
      execFileSync('mkfifo', [join(wtDir, '.git')])
      assert.equal(native().verifyGitWorkspaceLinks(wtDir, join(repoDir, '.git'), adminDir), null)
    }
  )

  await claim(
    'an undefined-behavior-sanitized addon executes all native surfaces without trapping and rejects invalid process birth timestamps',
    async () => {
      const { nativeSourcePath, nodeIncludeDirectory } = await import('../src/core/native.ts')
      const ubsanOut = join(root, 'dev-native-ubsan.node')
      execFileSync(
        'clang',
        [
          '-std=c17',
          '-O1',
          '-g',
          '-fsanitize=undefined,integer,nullability',
          '-fsanitize-trap=all',
          '-bundle',
          '-undefined',
          'dynamic_lookup',
          `-I${nodeIncludeDirectory()}`,
          '-o',
          ubsanOut,
          nativeSourcePath,
        ],
        { stdio: 'pipe' }
      )
      const ubsan = createRequire(import.meta.url)(ubsanOut) as DevNative
      const probeDir = join(root, 'ubsan-probe')
      mkdirSync(probeDir, { mode: 0o700 })
      const probeDb = join(probeDir, 'db.sqlite')
      writeFileSync(probeDb, '', { mode: 0o600 })
      assert.equal(ubsan.verifyGitWorkspaceLinks(probeDir, probeDir, probeDir), null)
      assert.equal(ubsan.verifySqliteFiles(probeDb, process.geteuid?.() ?? 0, probeDir).ok, true)
      assert.equal(ubsan.verifySqliteSidecars(probeDb, process.geteuid?.() ?? 0), null)
      assert.ok(ubsan.processTable().length > 0)
      const selfInfo = ubsan.processInfo(process.pid)
      assert.ok(selfInfo !== null)
      const family = ubsan.ownedProcessFamily(
        process.pid,
        new Float64Array([process.pid, selfInfo[2] ?? 0, selfInfo[3] ?? 0, selfInfo[4] ?? 0, 1]),
        false,
        new Float64Array(0)
      )
      assert.ok(family !== null && family.length > 0)
      const inspected = ubsan.inspectProcessFamily(
        process.pid,
        new Float64Array([process.pid, selfInfo[2] ?? 0, selfInfo[3] ?? 0, selfInfo[4] ?? 0, 1]),
        false,
        new Float64Array(0)
      )
      assert.ok(inspected !== null && inspected.processes.some(item => item.pid === process.pid))
      assert.throws(
        () =>
          ubsan.ownedProcessFamily(
            process.pid,
            new Float64Array([process.pid, selfInfo[2] ?? 0, Number.NaN, 0, 1]),
            false,
            new Float64Array(0)
          ),
        /birth time/
      )
      assert.throws(
        () =>
          ubsan.ownedProcessFamily(
            process.pid,
            null,
            false,
            new Float64Array([process.pid, selfInfo[2] ?? 0, 1.5, 0, 1])
          ),
        /birth time/
      )
      const lockFile = join(probeDir, 'ubsan.lock')
      const lock = ubsan.flockAcquire(lockFile, false, 0, true)
      assert.equal(lock.ok, true)
      assert.equal(ubsan.flockProbe(lockFile, true), 'held')
      ubsan.flockRelease(lock.fd)
      writeFileSync(lockFile, 'marker-1', { mode: 0o600 })
      assert.equal(ubsan.flockProbe(lockFile, true, 'marker-1'), 'free')
      assert.equal(ubsan.flockProbe(lockFile, true, 'marker-2'), 'mismatch')
      const watcher = ubsan.vnodeWatcherCreate()
      try {
        assert.equal(ubsan.vnodeWatcherWatch(watcher, 1, probeDir, true), true)
        assert.equal(ubsan.vnodeWatcherPoll(watcher), null)
      } finally {
        ubsan.vnodeWatcherClose(watcher)
      }
      const ubsanCowSrc = join(probeDir, 'cow-src')
      const ubsanCowDst = join(probeDir, 'cow-dst')
      mkdirSync(join(ubsanCowSrc, 'sub'), { recursive: true })
      writeFileSync(join(ubsanCowSrc, 'sub', 'item.txt'), 'ubsan')
      symlinkSync(join(ubsanCowSrc, 'sub', 'item.txt'), join(ubsanCowSrc, 'link.txt'))
      ubsan.syncFileCoW(join(ubsanCowSrc, 'sub', 'item.txt'), join(probeDir, 'single.txt'), false)
      ubsan.syncFileCoW(join(ubsanCowSrc, 'sub', 'item.txt'), join(probeDir, 'single.txt'), true)
      ubsan.syncDirectoryCoW(ubsanCowSrc, ubsanCowDst, false, ['LOCK'])
      writeFileSync(join(ubsanCowDst, 'stale.txt'), 'stale')
      ubsan.syncDirectoryCoW(ubsanCowSrc, ubsanCowDst, true, ['LOCK'])
      symlinkSync(join(ubsanCowSrc, 'sub'), join(probeDir, 'cow-link'))
      const ubsanDev = String(lstatSync(probeDir, { bigint: true }).dev)
      const ubsanInv = ubsan.inspectWorktreeFiles(
        probeDir,
        ubsanDev,
        ['cow-src/sub/item.txt', 'cow-link/item.txt', 'missing-parent/item.txt'],
        true,
        true
      )
      assert.equal(ubsanInv[0], 0)
      assert.equal(ubsanInv[3], 7)
      assert.equal(ubsanInv[6], 2)
      const ubsanWork = join(probeDir, 'work-home')
      const ubsanLayout = ubsan.inspectWorkStoreLayout(
        ubsanWork,
        join(ubsanWork, 'work'),
        join(ubsanWork, 'work', 'attempts'),
        join(ubsanWork, 'work', 'attempts.sqlite')
      )
      assert.deepEqual(ubsanLayout, { ok: true, databaseExists: false })
      const ubsanDest = ubsan.inspectWriteDestination(
        join(ubsanCowSrc, 'sub', 'item.txt'),
        ubsanCowSrc,
        join(probeDir, 'authority'),
        null
      )
      assert.equal(ubsanDest.kind, 'ok')
      const ubsanSessions = join(probeDir, 'sessions')
      mkdirSync(ubsanSessions, { mode: 0o700 })
      writeFileSync(join(ubsanSessions, 'a.jsonl'), '{"id":"a"}\n', { mode: 0o600 })
      writeFileSync(join(ubsanSessions, 'b.jsonl'), '{"id":"b"}\n', { mode: 0o600 })
      const ubsanScanned = ubsan.scanSessionDirectory(ubsanSessions, process.getuid?.() ?? 0, 1)
      assert.equal(ubsanScanned.length, 2)
      const ubsanListed = ubsan.listRegularFilesMtime(ubsanSessions, '.jsonl')
      assert.equal(ubsanListed.names.length, 2)
      assert.equal(ubsanListed.mtimesMs.length, 2)
      const [firstEntry, secondEntry] = ubsanScanned
      assert.ok(firstEntry !== undefined && secondEntry !== undefined)
      assert.equal(
        ubsan.unlinkVerifiedFile(
          ubsanSessions,
          firstEntry[0],
          firstEntry[2],
          firstEntry[3],
          firstEntry[4]
        ),
        true
      )
      assert.equal(
        ubsan.unlinkVerifiedFiles(ubsanSessions, [
          [secondEntry[0], secondEntry[2], secondEntry[3], secondEntry[4]],
        ]),
        1
      )
      ubsan.removePathRecursive(ubsanCowDst)
      assert.equal(existsSync(ubsanCowDst), false)
    }
  )

  await claim(
    'flockProbe verifies expected marker on the open fd and removePathRecursive removes nested and read-only trees without following symlinks',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const dir = join(root, 'probe-and-remove')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const lockPath = join(dir, 'gate.lock')
      writeFileSync(lockPath, '{"kind":"incarnation","key":"abc"}', { mode: 0o600 })
      chmodSync(lockPath, 0o600)
      assert.equal(
        native().flockProbe(lockPath, true, '{"kind":"incarnation","key":"abc"}'),
        'free'
      )
      assert.equal(
        native().flockProbe(lockPath, true, '{"kind":"incarnation","key":"xyz"}'),
        'mismatch'
      )
      assert.equal(native().flockProbe(lockPath, true, '{"kind":"incarnation"}'), 'mismatch')
      assert.equal(
        native().flockProbe(lockPath, true, '{"kind":"incarnation","key":"abc"}extra'),
        'mismatch'
      )
      const held = native().flockAcquire(lockPath, false, 0, false)
      assert.equal(held.ok, true)
      assert.equal(
        native().flockProbe(lockPath, true, '{"kind":"incarnation","key":"abc"}'),
        'held'
      )
      native().flockRelease(held.fd)

      const outside = join(dir, 'outside-keep')
      mkdirSync(outside, { mode: 0o700 })
      writeFileSync(join(outside, 'keep.txt'), 'safe')
      const tree = join(dir, 'tree')
      const roSub = join(tree, 'readonly')
      mkdirSync(roSub, { recursive: true, mode: 0o700 })
      writeFileSync(join(roSub, 'a.txt'), 'a')
      symlinkSync(outside, join(tree, 'link-outside'))
      chmodSync(roSub, 0o500)
      native().removePathRecursive(tree)
      assert.equal(existsSync(tree), false)
      assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'safe')
      native().removePathRecursive(tree)
      assert.throws(() => native().removePathRecursive(`${outside}/`), /trailing slash/)
      assert.throws(() => native().removePathRecursive('.'), /dot segment/)
      assert.throws(() => native().removePathRecursive('..'), /dot segment/)
      assert.throws(() => native().removePathRecursive(`${outside}/..`), /dot segment/)
      assert.throws(() => native().removePathRecursive(`${outside}/.`), /dot segment/)
    }
  )

  await claim(
    'inspectWorkStoreLayout repairs permissions, validates UUID layout and rejects symlinks, unexpected files, orphan sidecars and inaccessible directories',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const home = join(root, 'work-layout')
      const work = join(home, 'work')
      const attempts = join(work, 'attempts')
      const dbPath = join(work, 'attempts.sqlite')
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: true,
        databaseExists: false,
      })
      const validId = '01234567-89ab-cdef-0123-456789abcdef'
      const attemptDir = join(attempts, validId)
      mkdirSync(attemptDir, { mode: 0o755 })
      chmodSync(attemptDir, 0o755)
      const logFile = join(attemptDir, 'stdout.log')
      writeFileSync(logFile, 'hi', { mode: 0o644 })
      chmodSync(logFile, 0o644)
      const tempResult = join(attemptDir, `result.txt.${validId}.tmp`)
      writeFileSync(tempResult, 'staging', { mode: 0o644 })
      chmodSync(tempResult, 0o644)
      writeFileSync(dbPath, 'db', { mode: 0o600 })
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: true,
        databaseExists: true,
      })
      assert.equal(lstatSync(attemptDir).mode & 0o777, 0o700)
      assert.equal(lstatSync(logFile).mode & 0o777, 0o600)
      assert.equal(lstatSync(tempResult).mode & 0o777, 0o600)
      rmSync(tempResult)

      symlinkSync(logFile, tempResult)
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: false,
        kind: 'unsafe-path',
      })
      rmSync(tempResult)

      writeFileSync(join(attemptDir, 'result.txt.tmp'), 'bad')
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: false,
        kind: 'unsupported-format',
      })
      rmSync(join(attemptDir, 'result.txt.tmp'))

      writeFileSync(join(attemptDir, 'stray.txt'), 'bad')
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: false,
        kind: 'unsupported-format',
      })
      rmSync(join(attemptDir, 'stray.txt'))

      symlinkSync(logFile, join(attemptDir, 'stderr.log'))
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: false,
        kind: 'unsafe-path',
      })
      rmSync(join(attemptDir, 'stderr.log'))

      rmSync(dbPath)
      writeFileSync(`${dbPath}-wal`, 'orphan')
      assert.deepEqual(native().inspectWorkStoreLayout(home, work, attempts, dbPath), {
        ok: false,
        kind: 'unsafe-path',
      })
      rmSync(`${dbPath}-wal`)

      const symTarget = join(root, 'work-layout-symlink-target')
      mkdirSync(symTarget, { mode: 0o700 })
      const symHome = join(root, 'work-layout-symlink-home')
      symlinkSync(symTarget, symHome)
      const symLayout = native().inspectWorkStoreLayout(
        join(symHome, 'nested'),
        join(symHome, 'nested', 'work'),
        join(symHome, 'nested', 'work', 'attempts'),
        join(symHome, 'nested', 'work', 'attempts.sqlite')
      )
      assert.equal(symLayout.ok, false)
      assert.equal(symLayout.kind, 'unsafe-path')
      assert.equal(existsSync(join(symTarget, 'nested')), false)

      chmodSync(attempts, 0o000)
      try {
        const denied = native().inspectWorkStoreLayout(home, work, attempts, dbPath)
        assert.equal(denied.ok, false)
        assert.equal(denied.kind, 'error')
        assert.ok(typeof denied.err === 'number' && denied.err > 0)
      } finally {
        chmodSync(attempts, 0o700)
      }
    }
  )

  await claim(
    'inspectWriteDestination classifies workspace, external, artifact, foreign and refused destinations accurately',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const base = join(root, 'write-dest')
      const checkout = join(base, 'repo')
      const authority = join(base, 'authority')
      mkdirSync(join(checkout, 'src'), { recursive: true })
      mkdirSync(join(authority, 'worktrees'), { recursive: true })
      mkdirSync(join(authority, 'artifacts', 'task-1'), { recursive: true })
      const file = join(checkout, 'src', 'a.ts')
      writeFileSync(file, 'ok')
      assert.deepEqual(native().inspectWriteDestination(file, checkout, authority, 'task-1'), {
        kind: 'ok',
        path: file,
        checkout,
        workspace: true,
      })
      const created = join(checkout, 'src', 'new-dir', 'b.ts')
      assert.deepEqual(native().inspectWriteDestination(created, checkout, authority, 'task-1'), {
        kind: 'ok',
        path: created,
        checkout,
        workspace: true,
      })
      assert.deepEqual(
        native().inspectWriteDestination(
          join(authority, 'artifacts', 'task-1', 'note.md'),
          checkout,
          authority,
          'task-1'
        ),
        {
          kind: 'artifact',
          path: join(authority, 'artifacts', 'task-1', 'note.md'),
        }
      )
      assert.deepEqual(
        native().inspectWriteDestination(
          join(authority, 'catalog.sqlite'),
          checkout,
          authority,
          'task-1'
        ),
        { kind: 'private-storage' }
      )
      assert.deepEqual(
        native().inspectWriteDestination(
          join(authority, 'worktrees', 'r1', 'w1', 'f.ts'),
          checkout,
          authority,
          'task-1'
        ),
        { kind: 'other-worktree' }
      )
      assert.deepEqual(
        native().inspectWriteDestination(
          join(checkout, '.GIT', 'config'),
          checkout,
          authority,
          null
        ),
        { kind: 'git-admin' }
      )
      const hardlink = join(checkout, 'src', 'hard.ts')
      linkSync(file, hardlink)
      assert.deepEqual(native().inspectWriteDestination(hardlink, checkout, authority, null), {
        kind: 'not-regular-file',
      })
      rmSync(hardlink)
      const notDir = native().inspectWriteDestination(
        join(file, 'child.ts'),
        checkout,
        authority,
        null
      )
      assert.deepEqual(notDir, { kind: 'parent-not-dir', target: file })
      const dangling = join(checkout, 'src', 'dangling.ts')
      symlinkSync(join(checkout, 'src', 'does-not-exist.ts'), dangling)
      assert.deepEqual(native().inspectWriteDestination(dangling, checkout, authority, null), {
        kind: 'not-regular-file',
      })
      rmSync(dangling)
      assert.deepEqual(
        native().inspectWriteDestination(
          join(base, 'MISSING-AUTH', 'secret.txt'),
          checkout,
          join(base, 'missing-auth'),
          null
        ),
        { kind: 'private-storage' }
      )
      assert.throws(
        () =>
          native().inspectWriteDestination(`${checkout}/src/../a.ts`, checkout, authority, null),
        /normalized/
      )
      assert.throws(
        () => native().inspectWriteDestination(`${checkout}/src//a.ts`, checkout, authority, null),
        /normalized/
      )
      assert.throws(
        () => native().inspectWriteDestination(file, checkout, authority, '../escape'),
        /task identifier/
      )
      assert.throws(
        () => native().inspectWriteDestination('relative.ts', checkout, authority, null),
        /absolute path/
      )
      assert.throws(
        () =>
          native().inspectWriteDestination(
            `${join(authority, 'artifacts', 'task-1')}/`,
            checkout,
            authority,
            'task-1'
          ),
        /trailing slash/
      )
      const foreign = join(base, 'foreign')
      mkdirSync(join(foreign, '.git'), { recursive: true })
      const foreignFile = join(foreign, 'x.ts')
      writeFileSync(foreignFile, 'x')
      assert.deepEqual(native().inspectWriteDestination(foreignFile, checkout, authority, null), {
        kind: 'ok',
        path: foreignFile,
        checkout,
        workspace: false,
        foreignCheckout: foreign,
      })
    }
  )

  await claim(
    'scanSessionDirectory and unlinkVerifiedFile enforce uid, symlinks, hardlinks, large headers, and nanosecond mtime identity',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const uid = process.getuid?.() ?? 0
      const base = join(root, 'session-scan')
      const dir = join(base, 'sessions')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const small = join(dir, 'small.jsonl')
      const wideHeader = `{"type":"session","id":"wide","pad":"${'a'.repeat(5000)}"}`
      const wide = join(dir, 'wide.jsonl')
      const huge = join(dir, 'huge.jsonl')
      const outside = join(base, 'outside.jsonl')
      writeFileSync(small, '{"id":"small"}\nrest\n', { mode: 0o600 })
      writeFileSync(wide, `${wideHeader}\n`, { mode: 0o600 })
      writeFileSync(huge, 'z'.repeat(70000), { mode: 0o600 })
      writeFileSync(outside, '{"id":"out"}\n', { mode: 0o600 })
      symlinkSync(outside, join(dir, 'link.jsonl'))
      linkSync(outside, join(dir, 'hard.jsonl'))
      assert.deepEqual(native().scanSessionDirectory(dir, uid, 10), [])
      const scanned = native().scanSessionDirectory(dir, uid, 1)
      const byName = new Map(scanned.map(row => [row[0], row]))
      assert.deepEqual([...byName.keys()].toSorted(), ['small.jsonl', 'wide.jsonl'])
      assert.equal(byName.get('small.jsonl')?.[1], '{"id":"small"}')
      assert.equal(byName.get('wide.jsonl')?.[1], wideHeader)
      const smallRow = byName.get('small.jsonl')
      assert.ok(smallRow !== undefined)
      rewriteWithinSameSecond(small, '{"id":"small"}\nrest\n', BigInt(smallRow[4]))
      assert.equal(
        native().unlinkVerifiedFile(dir, smallRow[0], smallRow[2], smallRow[3], smallRow[4]),
        false,
        'nanosecond mtime change prevents unlink'
      )
      assert.equal(existsSync(small), true)
      const rescanned = new Map(
        native()
          .scanSessionDirectory(dir, uid, 1)
          .map(row => [row[0], row])
      )
      const freshSmall = rescanned.get('small.jsonl')
      assert.ok(freshSmall !== undefined)
      assert.equal(
        native().unlinkVerifiedFile(
          dir,
          freshSmall[0],
          freshSmall[2],
          freshSmall[3],
          freshSmall[4]
        ),
        true
      )
      assert.equal(existsSync(small), false)
      const dirLink = join(base, 'sessions-link')
      symlinkSync(dir, dirLink)
      const wideRow = rescanned.get('wide.jsonl')
      assert.ok(wideRow !== undefined)
      assert.equal(
        native().unlinkVerifiedFile(dirLink, wideRow[0], wideRow[2], wideRow[3], wideRow[4]),
        false,
        'symlinked directory prevents unlink'
      )
      assert.throws(
        () =>
          native().unlinkVerifiedFile(dir, '../outside.jsonl', wideRow[2], wideRow[3], wideRow[4]),
        /path separators/
      )
      assert.throws(
        () =>
          native().unlinkVerifiedFile(
            dir,
            wideRow[0],
            wideRow[2],
            wideRow[3],
            `${wideRow[4]}\0junk`
          ),
        /mtimeNs/
      )
      assert.throws(
        () =>
          native().unlinkVerifiedFile(
            dir,
            wideRow[0],
            `${'0'.repeat(31)}999`,
            wideRow[3],
            wideRow[4]
          ),
        /device/
      )
      assert.equal(
        native().unlinkVerifiedFiles(dir, [[wideRow[0], wideRow[2], wideRow[3], '0']]),
        0,
        'batched unlink rejects mismatched mtimeNs'
      )
      assert.equal(
        native().unlinkVerifiedFiles(dirLink, [[wideRow[0], wideRow[2], wideRow[3], wideRow[4]]]),
        0,
        'batched unlink rejects symlinked directory'
      )
      assert.throws(
        () =>
          native().unlinkVerifiedFiles(dir, [
            ['../outside.jsonl', wideRow[2], wideRow[3], wideRow[4]],
          ]),
        /path separators/
      )
      assert.equal(
        native().unlinkVerifiedFiles(dir, [[wideRow[0], wideRow[2], wideRow[3], wideRow[4]]]),
        1
      )
      assert.equal(existsSync(wide), false)
    }
  )

  await claim(
    'listRegularFilesMtime filters by suffix, skips symlinks and directories, and dense inspectWorktreeFiles preserves all classifications',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const base = join(root, 'bulk-helpers')
      const dir = join(base, 'dense')
      mkdirSync(join(dir, 'sub'), { recursive: true, mode: 0o700 })
      const outside = join(base, 'ext.jsonl')
      writeFileSync(outside, 'x', { mode: 0o600 })
      symlinkSync(outside, join(dir, 'sym.jsonl'))
      writeFileSync(join(dir, 'ignore.txt'), 'txt', { mode: 0o600 })
      const expectedFiles: string[] = []
      for (let i = 0; i < 12; i += 1) {
        const name = `f-${i}.jsonl`
        writeFileSync(join(dir, name), `content-${i}`, { mode: 0o600 })
        expectedFiles.push(name)
      }
      const listed = native().listRegularFilesMtime(dir, '.jsonl')
      assert.deepEqual([...listed.names].toSorted(), expectedFiles.toSorted())
      assert.equal(listed.mtimesMs.length, expectedFiles.length)
      for (const [index, name] of listed.names.entries()) {
        const expectedMtime = lstatSync(join(dir, name)).mtimeMs
        assert.ok(Math.abs((listed.mtimesMs[index] ?? 0) - expectedMtime) < 1)
      }
      const allListed = native().listRegularFilesMtime(dir, '')
      assert.equal(allListed.names.includes('ignore.txt'), true)
      assert.equal(allListed.names.includes('sym.jsonl'), false)
      assert.equal(allListed.names.includes('sub'), false)

      const batchOne = join(dir, 'batch-1.jsonl')
      const batchTwo = join(dir, 'batch-2.jsonl')
      writeFileSync(batchOne, '1\n', { mode: 0o600 })
      writeFileSync(batchTwo, '2\n', { mode: 0o600 })
      const b1 = lstatSync(batchOne, { bigint: true })
      const b2 = lstatSync(batchTwo, { bigint: true })
      assert.throws(
        () =>
          native().unlinkVerifiedFiles(dir, [
            ['batch-1.jsonl', String(b1.dev), String(b1.ino), String(b1.mtimeNs)],
            ['../escape.jsonl', String(b2.dev), String(b2.ino), String(b2.mtimeNs)],
          ]),
        /path separators/
      )
      assert.equal(existsSync(batchOne), true, 'validation rejects batch before unlinking')
      assert.equal(
        native().unlinkVerifiedFiles(dir, [
          ['batch-1.jsonl', String(b1.dev), String(b1.ino), String(b1.mtimeNs)],
          ['batch-2.jsonl', String(b2.dev), String(b2.ino), String(b2.mtimeNs)],
        ]),
        2
      )
      assert.equal(existsSync(batchOne), false)
      assert.equal(existsSync(batchTwo), false)

      const hardTarget = join(dir, 'hard-link.jsonl')
      linkSync(outside, hardTarget)
      const wtPaths = [
        ...expectedFiles.map(name => `dense/${name}`),
        'dense/sym.jsonl',
        'dense/hard-link.jsonl',
        'dense/sub',
        'dense/missing.jsonl',
      ]
      const dev = String(lstatSync(base, { bigint: true }).dev)
      const inspected = native().inspectWorktreeFiles(base, dev, wtPaths, true, true)
      assert.equal(inspected.length, wtPaths.length * 3)
      for (let i = 0; i < expectedFiles.length; i += 1) {
        assert.equal(inspected[i * 3], 0)
        assert.equal(inspected[i * 3 + 1], `content-${i}`.length)
      }
      assert.equal(inspected[expectedFiles.length * 3], 1, 'symlink classification')
      assert.equal(inspected[(expectedFiles.length + 1) * 3], 5, 'hardlink classification')
      assert.equal(inspected[(expectedFiles.length + 2) * 3], 6, 'directory classification')
      assert.equal(inspected[(expectedFiles.length + 3) * 3], 2, 'missing classification')
    }
  )
  await claim(
    'trailing slashes, Unix sockets, dangling symlink ancestors and write-watched vnodes fail closed',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const uid = process.getuid?.() ?? 0
      const base = join(root, 'hardening-regressions')
      const realDir = join(base, 'real')
      const linkDir = join(base, 'link')
      mkdirSync(realDir, { recursive: true, mode: 0o700 })
      chmodSync(realDir, 0o700)
      symlinkSync(realDir, linkDir)

      const dbPath = join(realDir, 'state.sqlite')
      writeFileSync(dbPath, 'db', { mode: 0o600 })
      chmodSync(dbPath, 0o600)
      assert.deepEqual(native().verifySqliteFiles(dbPath, uid, `${linkDir}/`), {
        ok: false,
        kind: 'dir-unsafe',
        target: `${linkDir}/`,
      })
      assert.deepEqual(native().verifySqliteFiles(`${dbPath}/`, uid, realDir), {
        ok: false,
        kind: 'file-unsafe',
        target: `${dbPath}/`,
      })

      const dev = String(lstatSync(realDir, { bigint: true }).dev)
      assert.throws(
        () => native().inspectWorktreeFiles(`${linkDir}/`, dev, ['state.sqlite'], true, true),
        /Invalid argument/
      )

      const watcher = native().vnodeWatcherCreate()
      try {
        assert.equal(native().vnodeWatcherWatch(watcher, 1, `${linkDir}/`, true), false)
        assert.equal(native().vnodeWatcherWatch(watcher, 2, dbPath, true), false)
        const protocolPath = join(realDir, 'protocol')
        writeFileSync(protocolPath, 'v1', { mode: 0o600 })
        assert.equal(native().vnodeWatcherWatch(watcher, 3, protocolPath, false, false), true)
        assert.equal(native().vnodeWatcherWatch(watcher, 4, protocolPath, false, true), true)
        appendFileSync(protocolPath, '-mutated')
        const dirty = native().vnodeWatcherPoll(watcher)
        assert.ok(dirty !== null)
        assert.equal(dirty.includes(4), true)
        assert.equal(dirty.includes(3), false)
      } finally {
        native().vnodeWatcherClose(watcher)
      }

      const socketDir = realpathSync(mkdtempSync('/tmp/dev-sock-'))
      const socketPath = join(socketDir, 's')
      const server = createServer()
      let listening = false
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(socketPath, () => {
            listening = true
            resolve()
          })
        })
        assert.deepEqual(native().flockAcquire(socketPath, false, 0, false), {
          ok: false,
          kind: 'unsafe',
        })
        assert.equal(native().flockProbe(socketPath, false), 'unsafe')
        const socketCopy = join(realDir, 'socket-copy')
        native().syncFileCoW(socketPath, socketCopy, false)
        assert.equal(existsSync(socketCopy), false)
      } finally {
        if (listening) {
          await new Promise<void>(resolve => {
            server.close(() => {
              resolve()
            })
          })
        }
        rmSync(socketDir, { recursive: true, force: true })
      }

      const checkout = join(base, 'checkout')
      const authority = join(base, 'authority')
      mkdirSync(checkout, { recursive: true })
      mkdirSync(authority, { recursive: true })
      const dangling = join(checkout, 'dangling-dir')
      symlinkSync(join(checkout, 'missing-target'), dangling)
      assert.deepEqual(
        native().inspectWriteDestination(join(dangling, 'child.txt'), checkout, authority, null),
        {
          kind: 'parent-not-dir',
          target: dangling,
        }
      )
      const danglingAuth = join(base, 'dangling-auth')
      symlinkSync(join(base, 'missing-auth-target'), danglingAuth)
      assert.deepEqual(
        native().inspectWriteDestination(
          join(checkout, 'ok.txt'),
          checkout,
          join(danglingAuth, 'nested'),
          null
        ),
        {
          kind: 'cannot-verify',
          target: join(danglingAuth, 'nested'),
        }
      )
    }
  )
  await claim(
    'readGitIndexPaths matches git ls-files across v2, v3, v4, sha256, symlinks, gitlinks and conflicts, and returns null on split, sparse, symlinked or corrupt indexes',
    async () => {
      const { native } = await import('../src/core/native.ts')
      const { indexPaths } = await import('../src/workspace/git.ts')

      const repo = join(root, 'git-index-v234')
      mkdirSync(repo, { recursive: true })
      runTestGit(repo, 'init', '-b', 'main')
      const deepPrefix = `deep/${'segment-'.repeat(20)}dir`
      mkdirSync(join(repo, deepPrefix), { recursive: true })
      writeFileSync(join(repo, 'a.txt'), 'a\n')
      writeFileSync(join(repo, 'café-🚀.txt'), 'utf8\n')
      writeFileSync(join(repo, deepPrefix, 'alpha.txt'), '1\n')
      writeFileSync(join(repo, deepPrefix, 'beta-longer-name.txt'), '2\n')
      symlinkSync('a.txt', join(repo, 'link.txt'))
      runTestGit(repo, 'add', '.')
      runTestGit(repo, 'commit', '-m', 'init')
      const head = runTestGit(repo, 'rev-parse', 'HEAD').trim()
      runTestGit(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},submod`)

      const idxFile = join(repo, '.git', 'index')
      runTestGit(repo, 'update-index', '--index-version', '2')
      assert.equal(readFileSync(idxFile).readUInt32BE(4), 2)
      assert.deepEqual(native().readGitIndexPaths(idxFile, 20), expectedIndexFromGit(repo))
      assert.deepEqual(indexPaths(repo), expectedIndexFromGit(repo))
      assert.ok(native().readGitIndexPaths(idxFile, 20)?.includes('submod/'))
      assert.ok(native().readGitIndexPaths(idxFile, 20)?.includes('link.txt'))
      assert.ok(native().readGitIndexPaths(idxFile, 20)?.includes('café-🚀.txt'))

      writeFileSync(join(repo, 'intent.txt'), 'ita\n')
      runTestGit(repo, 'add', '-N', 'intent.txt')
      assert.equal(readFileSync(idxFile).readUInt32BE(4), 3)
      assert.deepEqual(native().readGitIndexPaths(idxFile, 20), expectedIndexFromGit(repo))

      runTestGit(repo, 'update-index', '--index-version', '4')
      const v4Raw = readFileSync(idxFile)
      assert.equal(v4Raw.readUInt32BE(4), 4)
      assert.deepEqual(native().readGitIndexPaths(idxFile, 20), expectedIndexFromGit(repo))

      const conflictRepo = join(root, 'git-index-conflict')
      mkdirSync(conflictRepo, { recursive: true })
      runTestGit(conflictRepo, 'init', '-b', 'main')
      writeFileSync(join(conflictRepo, 'c.txt'), 'base\n')
      runTestGit(conflictRepo, 'add', 'c.txt')
      runTestGit(conflictRepo, 'commit', '-m', 'base')
      runTestGit(conflictRepo, 'checkout', '-b', 'side')
      writeFileSync(join(conflictRepo, 'c.txt'), 'side\n')
      runTestGit(conflictRepo, 'commit', '-am', 'side')
      runTestGit(conflictRepo, 'checkout', 'main')
      writeFileSync(join(conflictRepo, 'c.txt'), 'main\n')
      runTestGit(conflictRepo, 'commit', '-am', 'main')
      assert.throws(() => runTestGit(conflictRepo, 'merge', 'side'))
      const conflictIdx = join(conflictRepo, '.git', 'index')
      assert.deepEqual(native().readGitIndexPaths(conflictIdx, 20), ['c.txt'])

      const sha256Repo = join(root, 'git-index-sha256')
      mkdirSync(sha256Repo, { recursive: true })
      runTestGit(sha256Repo, 'init', '--object-format=sha256', '-b', 'main')
      writeFileSync(join(sha256Repo, 's.txt'), 'sha256\n')
      runTestGit(sha256Repo, 'add', 's.txt')
      runTestGit(sha256Repo, 'commit', '-m', 'init')
      const sha256Idx = join(sha256Repo, '.git', 'index')
      assert.deepEqual(native().readGitIndexPaths(sha256Idx, 32), ['s.txt'])
      assert.equal(native().readGitIndexPaths(sha256Idx, 20), null)
      assert.deepEqual(indexPaths(sha256Repo), ['s.txt'])

      runTestGit(repo, 'update-index', '--split-index')
      assert.equal(native().readGitIndexPaths(idxFile, 20), null)
      assert.deepEqual(indexPaths(repo), expectedIndexFromGit(repo))
      runTestGit(repo, 'update-index', '--no-split-index')

      const sparseRepo = join(root, 'git-index-sparse')
      mkdirSync(join(sparseRepo, 'a'), { recursive: true })
      mkdirSync(join(sparseRepo, 'b'), { recursive: true })
      runTestGit(sparseRepo, 'init', '-b', 'main')
      writeFileSync(join(sparseRepo, 'a', '1.txt'), '1\n')
      writeFileSync(join(sparseRepo, 'b', '2.txt'), '2\n')
      runTestGit(sparseRepo, 'add', '.')
      runTestGit(sparseRepo, 'commit', '-m', 'init')
      runTestGit(sparseRepo, 'sparse-checkout', 'init', '--cone', '--sparse-index')
      runTestGit(sparseRepo, 'sparse-checkout', 'set', 'a')
      assert.equal(native().readGitIndexPaths(join(sparseRepo, '.git', 'index'), 20), null)
      assert.deepEqual(indexPaths(sparseRepo), expectedIndexFromGit(sparseRepo))

      const badDir = join(root, 'git-index-bad')
      mkdirSync(badDir, { recursive: true })
      const symIdx = join(badDir, 'sym-index')
      symlinkSync(idxFile, symIdx)
      assert.equal(native().readGitIndexPaths(symIdx, 20), null)
      assert.equal(native().readGitIndexPaths(join(badDir, 'missing'), 20), null)
      assert.equal(native().readGitIndexPaths(idxFile, 16), null)
      const truncIdx = join(badDir, 'trunc')
      writeFileSync(truncIdx, readFileSync(idxFile).subarray(0, 40))
      assert.equal(native().readGitIndexPaths(truncIdx, 20), null)
      const badMagic = join(badDir, 'bad-magic')
      const mutated = Buffer.from(readFileSync(idxFile))
      mutated[0] = 0x58
      writeFileSync(badMagic, mutated)
      assert.equal(native().readGitIndexPaths(badMagic, 20), null)

      const badVersion = join(badDir, 'bad-version')
      const v5Buf = Buffer.from(v4Raw)
      v5Buf.writeUInt32BE(5, 4)
      writeFileSync(badVersion, v5Buf)
      assert.equal(native().readGitIndexPaths(badVersion, 20), null)

      const badStrip = join(badDir, 'bad-v4-strip')
      const stripBuf = Buffer.from(v4Raw)
      stripBuf[12 + 62] = 0x7f
      writeFileSync(badStrip, stripBuf)
      assert.equal(native().readGitIndexPaths(badStrip, 20), null)

      const badExt = join(badDir, 'bad-ext-len')
      const extBuf = Buffer.alloc(12 + 8 + 20)
      extBuf.write('DIRC', 0, 'ascii')
      extBuf.writeUInt32BE(2, 4)
      extBuf.writeUInt32BE(0, 8)
      extBuf.write('TREE', 12, 'ascii')
      extBuf.writeUInt32BE(999, 16)
      writeFileSync(badExt, extBuf)
      assert.equal(native().readGitIndexPaths(badExt, 20), null)
    }
  )
  console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
} finally {
  await Promise.all(workers.map(worker => worker.terminate()))
  rmSync(root, { recursive: true, force: true })
}
