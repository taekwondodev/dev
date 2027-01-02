import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

interface Result {
  readonly status: number | null
  readonly output: string
}

interface Run {
  readonly home: string
  readonly calls: () => readonly string[]
  readonly destination: string
  readonly result: Result
}

const source = fileURLToPath(new URL('../', import.meta.url))
const installer = join(source, 'scripts', 'install.sh')
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-install-check-')))
const remote = join(sandbox, 'remote')
const skillsPackage = 'git:github.com/taekwondodev/skills'
const nodeMinimum = (
  JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { engines: { node: string } }
).engines.node.replace('>=', '')
const tools = [
  'sh',
  'uname',
  'sed',
  'awk',
  'cat',
  'mkdir',
  'dirname',
  'cp',
  'chmod',
  'ln',
  'mv',
  'rm',
  'mktemp',
  'grep',
  'sort',
  'tr',
  'tar',
  'shasum',
]

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
const git = (args: readonly string[], cwd = sandbox): string => {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file',
    },
  })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

const publish = (
  name: string,
  files: Readonly<Record<string, string>>,
  options: {
    readonly branch?: string
    readonly submodule?: {
      readonly path: string
      readonly url: string
      readonly gitmodulesUrl?: string
    }
  } = {}
) => {
  const branch = options.branch ?? 'main'
  const work = join(sandbox, 'work', name)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(work, path, '..'), { recursive: true })
    writeFileSync(join(work, path), content)
  }
  git(['init', '--quiet', '-b', branch], work)
  git(['add', '.'], work)
  git(
    [
      '-c',
      'user.name=Install',
      '-c',
      'user.email=install@example.invalid',
      'commit',
      '--quiet',
      '-m',
      name,
    ],
    work
  )
  if (options.submodule !== undefined) {
    git(
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-b',
        'dev',
        options.submodule.url,
        options.submodule.path,
      ],
      work
    )
    if (options.submodule.gitmodulesUrl !== undefined) {
      git(
        [
          'config',
          '-f',
          '.gitmodules',
          `submodule.${options.submodule.path}.url`,
          options.submodule.gitmodulesUrl,
        ],
        work
      )
      git(['add', '.gitmodules'], work)
    }
    git(
      [
        '-c',
        'user.name=Install',
        '-c',
        'user.email=install@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'add pi submodule',
      ],
      work
    )
  }
  const bare = join(remote, name)
  git(['init', '--quiet', '--bare', '-b', branch, bare])
  git(['push', '--quiet', bare, branch], work)
}

const locatedCache = new Map<string, string>()
const located = (tool: string): string => {
  const cached = locatedCache.get(tool)
  if (cached !== undefined) return cached
  const result = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' })
  assert.equal(result.status, 0, `${tool} is needed to run the installer check`)
  const found = result.stdout.trim()
  locatedCache.set(tool, found)
  return found
}

const executable = (path: string, body: string) =>
  writeFileSync(path, `#!/bin/sh\n${body}`, { mode: 0o755 })

const run = async (
  name: string,
  options: {
    readonly omit?: readonly string[]
    readonly toolchain?: boolean
    readonly gh?: boolean | 'unauth'
    readonly tecaTag?: string
    readonly tecaTamperSum?: boolean
    readonly tecaDoctorJson?: string
    readonly node?: string
    readonly prepare?: (home: string) => void
    readonly answer?: string
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string>>
    readonly destination?: string
  } = {}
): Promise<Run> => {
  const root = join(sandbox, name)
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const log = join(root, 'calls')
  const releaseDir = join(root, 'teca-release')
  const releaseStage = join(releaseDir, 'stage')
  mkdirSync(home, { recursive: true })
  mkdirSync(bin)
  mkdirSync(releaseStage, { recursive: true })
  writeFileSync(log, '')
  const omit = new Set(options.omit)
  for (const tool of [...tools, 'git'])
    if (!omit.has(tool)) symlinkSync(located(tool), join(bin, tool))
  if (options.node !== undefined) {
    executable(
      join(bin, 'node'),
      `if [ "$1" = '--version' ]; then echo v${options.node}; exit 0; fi\nexec '${process.execPath}' "$@"\n`
    )
  } else if (!omit.has('node')) symlinkSync(process.execPath, join(bin, 'node'))
  executable(
    join(bin, 'xcode-select'),
    options.toolchain === false ? 'exit 2\n' : 'echo /Library/Developer/CommandLineTools\n'
  )
  const tecaTag = options.tecaTag ?? 'v0.1.1'
  const doctorJson =
    options.tecaDoctorJson ??
    '{"passed":true,"checks":[{"name":"xcode","status":"ok","summary":"/Applications/Xcode.app"},{"name":"images","status":"ok","summary":"default (8G)"}]}'
  executable(
    join(releaseStage, 'teca'),
    `echo "teca $*" >> "$CALLS"
if [ "$1" = doctor ] && [ "$2" = --json ]; then
  printf '%s\\n' '${doctorJson}'
  exit 0
fi
if [ "$1" = version ]; then
  echo "teca ${tecaTag.replace(/^v/, '')} (teca-rpc/1)"
  exit 0
fi
exit 0
`
  )
  executable(join(releaseStage, 'sandboxd'), 'exit 0\n')
  const tarball = join(releaseDir, 'teca-darwin-arm64.tar.gz')
  const tarResult = spawnSync(
    located('tar'),
    ['-czf', tarball, '-C', releaseStage, 'teca', 'sandboxd'],
    {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    }
  )
  assert.equal(tarResult.status, 0, 'pack mock teca release tarball')
  const sha = options.tecaTamperSum
    ? '0'.repeat(64)
    : createHash('sha256').update(readFileSync(tarball)).digest('hex')
  writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), `${sha}  teca-darwin-arm64.tar.gz\n`)

  if (!omit.has('gh') && options.gh !== false) {
    executable(
      join(bin, 'gh'),
      `echo "gh $*" >> "$CALLS"
if [ "$1" = auth ] && [ "$2" = status ]; then
  ${options.gh === 'unauth' ? 'exit 1' : 'exit 0'}
fi
if [ "$1" = release ] && [ "$2" = view ]; then
  echo '${tecaTag}'
  exit 0
fi
if [ "$1" = release ] && [ "$2" = download ]; then
  dir=
  shift 3
  while [ $# -gt 0 ]; do
    case $1 in --dir) dir=$2; shift 2 ;; *) shift ;; esac
  done
  cp '${tarball}' "$dir/"
  cp '${join(releaseDir, 'SHA256SUMS.txt')}' "$dir/"
  exit 0
fi
exit 1
`
    )
  }
  executable(
    join(bin, 'codesign'),
    `if [ "$1" = -d ]; then
  echo '<key>com.apple.security.virtualization</key><true/>'
fi
exit 0
`
  )
  executable(
    join(bin, 'curl'),
    `out= url=
while [ $# -gt 0 ]; do
  case $1 in -o) out=$2; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
echo "curl $url" >> "$CALLS"
case $url in
  https://raw.githubusercontent.com/taekwondodev/dev/main/package.json) body='${join(source, 'package.json')}' ;;
  *) exit 22 ;;
esac
if [ -n "$out" ]; then cp "$body" "$out"; else cat "$body"; fi
`
  )
  executable(
    join(bin, 'npm'),
    `echo "npm $(pwd) $*" >> "$CALLS"
`
  )
  options.prepare?.(home)

  const env = {
    HOME: home,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    PATH: bin,
    TMPDIR: root,
    CALLS: log,
    GIT_ALLOW_PROTOCOL: 'file',
    DEV_INSTALL_GIT_BASE: pathToFileURL(remote).href,
    ...options.env,
  }
  const cwd = options.cwd ?? root
  const result =
    options.answer === undefined
      ? await withoutTerminal(env, cwd)
      : await withTerminal(env, cwd, options.answer)
  return {
    home,
    destination: options.destination ?? join(home, '.local', 'share', 'dev'),
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(line => line !== ''),
    result,
  }
}

const withoutTerminal = (env: Readonly<Record<string, string>>, cwd: string): Promise<Result> =>
  new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [], {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', chunk => (output += String(chunk)))
    child.stderr.on('data', chunk => (output += String(chunk)))
    child.on('error', reject)
    child.on('close', status => resolve({ status, output }))
    child.stdin.end(readFileSync(installer))
  })

const terminalDriver = `
import json, os, pty, select, signal, sys, time
env, cwd, script, answer = json.loads(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4].encode()
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.dup2(os.open(script, os.O_RDONLY), 0)
    os.execve('/bin/sh', ['sh'], env)
output, answered, deadline = b'', False, time.monotonic() + 60
while True:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        os.killpg(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        sys.stdout.write(output.decode(errors='replace') + '\\ninstaller did not finish within 60 seconds\\n')
        sys.exit(124)
    if not select.select([fd], [], [], remaining)[0]:
        continue
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    output += chunk
    if not answered and b'[y/N]' in output:
        os.write(fd, answer + b'\\n')
        answered = True
_, status = os.waitpid(pid, 0)
sys.stdout.write(output.decode(errors='replace'))
sys.exit(os.waitstatus_to_exitcode(status))
`

const withTerminal = (
  env: Readonly<Record<string, string>>,
  cwd: string,
  answer: string
): Promise<Result> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      'python3',
      ['-I', '-c', terminalDriver, JSON.stringify(env), cwd, installer, answer],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let output = ''
    child.stdout.on('data', chunk => (output += String(chunk)))
    child.stderr.on('data', chunk => (output += String(chunk)))
    child.on('error', reject)
    child.on('close', status => resolve({ status, output }))
  })

const packageInstalls = (calls: readonly string[]) =>
  calls
    .filter(line => line.startsWith('pi-packages install '))
    .map(line => line.slice('pi-packages install '.length))

try {
  publish('dev-foundation.git', { 'package.json': '{"name":"pi-monorepo"}\n' }, { branch: 'dev' })
  publish(
    'dev',
    {
      'package.json': '{}\n',
      'README.md': 'dev\n',
      'src/launcher.mjs': '#!/usr/bin/env node\n',
      'scripts/pi-packages.ts':
        "import { appendFileSync } from 'node:fs'\nappendFileSync(process.env.CALLS!, 'pi-packages ' + process.argv.slice(2).join(' ') + '\\n')\n",
    },
    {
      submodule: {
        path: 'vendor/dev-foundation',
        url: pathToFileURL(join(remote, 'dev-foundation.git')).href,
        gitmodulesUrl: '../dev-foundation.git',
      },
    }
  )

  const lockedBinDir = join(sandbox, 'readonly-bin-dir')
  mkdirSync(lockedBinDir, { mode: 0o555 })
  const start = join(sandbox, 'relative-start')
  const decoys = join(sandbox, 'relative-decoys')
  mkdirSync(start)
  mkdirSync(join(decoys, 'dev'), { recursive: true })

  const customTeca = join(sandbox, 'custom-teca-bin')
  executable(
    customTeca,
    `echo "custom-teca $*" >> "$CALLS"
if [ "$1" = doctor ] && [ "$2" = --json ]; then
  printf '%s\\n' '{"passed":true,"checks":[{"name":"xcode","status":"ok","summary":"/Applications/Xcode.app"},{"name":"images","status":"ok","summary":"default (8G)"}]}'
fi
exit 0
`
  )

  const [
    missing,
    unauthGh,
    old,
    prerelease,
    locked,
    existing,
    existingLink,
    fresh,
    buildDefaultImage,
    buildBaseImage,
    tamperedTeca,
    customTecaRun,
    minimumNode,
    relative,
    accepted,
    declined,
  ] = await Promise.all([
    run('missing', { omit: ['node', 'git', 'gh'], toolchain: false }),
    run('unauth-gh', { gh: 'unauth' }),
    run('old-node', { node: '20.1.0' }),
    run('prerelease-node', { node: `${nodeMinimum}-rc.1` }),
    run('locked-bin', { env: { DEV_BIN_DIR: lockedBinDir } }),
    run('existing', {
      prepare: home => {
        mkdirSync(join(home, '.local', 'share', 'dev', 'keep'), { recursive: true })
      },
    }),
    run('existing-link', {
      prepare: home => {
        mkdirSync(join(home, '.local', 'bin'), { recursive: true })
        symlinkSync('/nonexistent/dev', join(home, '.local', 'bin', 'dev'))
      },
    }),
    run('fresh', {
      prepare: home => {
        mkdirSync(join(home, '.agents', 'skills', 'mine'), { recursive: true })
        writeFileSync(join(home, '.agents', 'skills', 'mine', 'SKILL.md'), 'mine\n')
      },
    }),
    run('build-default-image', {
      tecaDoctorJson:
        '{"passed":true,"checks":[{"name":"xcode","status":"ok","summary":"/Applications/Xcode.app"},{"name":"images","status":"warn","summary":"no Golden Images installed"}]}',
    }),
    run('build-base-image', {
      tecaDoctorJson:
        '{"passed":true,"checks":[{"name":"xcode","status":"warn","summary":"not detected"},{"name":"images","status":"warn","summary":"no Golden Images installed"}]}',
    }),
    run('tampered-teca', { tecaTamperSum: true }),
    run('custom-teca', { omit: ['gh'], env: { TECA_BIN: customTeca } }),
    run('minimum-node', { node: nodeMinimum }),
    run('relative', {
      cwd: start,
      env: { DEV_DIR: 'dev', DEV_BIN_DIR: 'rel-bin', CDPATH: decoys },
      destination: join(start, 'dev'),
    }),
    run('accepted', { answer: 'y' }),
    run('declined', { answer: 'n' }),
  ])

  assert.notEqual(missing.result.status, 0)
  assert.match(
    missing.result.output,
    new RegExp(`Node ${nodeMinimum} or newer is missing.*nodejs\\.org/en/download`)
  )
  assert.match(
    missing.result.output,
    /Xcode Command Line Tools are missing.*xcode-select --install/
  )
  assert.match(missing.result.output, /git is missing/)
  assert.match(missing.result.output, /gh \(GitHub CLI\) is missing/)
  assert.match(missing.result.output, /Nothing was changed/)
  assert.deepEqual(missing.calls(), [
    'curl https://raw.githubusercontent.com/taekwondodev/dev/main/package.json',
  ])
  assert.deepEqual(readdirSync(missing.home), [], 'missing prerequisites change nothing')

  assert.notEqual(unauthGh.result.status, 0)
  assert.match(unauthGh.result.output, /gh is not authenticated/)
  assert.deepEqual(readdirSync(unauthGh.home), [])

  assert.notEqual(old.result.status, 0)
  assert.match(
    old.result.output,
    new RegExp(`Node ${nodeMinimum} or newer, as a stable release, is required, found 20.1.0`)
  )
  assert.deepEqual(readdirSync(old.home), [])

  assert.notEqual(prerelease.result.status, 0)
  assert.match(prerelease.result.output, new RegExp(`found ${nodeMinimum}-rc\\.1`))
  assert.deepEqual(readdirSync(prerelease.home), [])

  assert.notEqual(locked.result.status, 0)
  assert.match(
    locked.result.output,
    /Cannot link the dev command into .* because it is not writable/
  )
  assert.deepEqual(readdirSync(locked.home), [])
  assert.deepEqual(locked.calls(), [
    'curl https://raw.githubusercontent.com/taekwondodev/dev/main/package.json',
    'gh auth status',
  ])

  assert.notEqual(existing.result.status, 0)
  assert.match(existing.result.output, /dev already exists/)
  assert.deepEqual(readdirSync(existing.destination), ['keep'])
  assert.equal(
    existing.calls().some(line => line.startsWith('curl https://pi.dev')),
    false,
    'installer never downloads global Pi'
  )

  assert.notEqual(existingLink.result.status, 0)
  assert.match(existingLink.result.output, /\.local\/bin\/dev already exists/)
  assert.equal(readlinkSync(join(existingLink.home, '.local', 'bin', 'dev')), '/nonexistent/dev')
  assert.equal(existsSync(existingLink.destination), false)

  assert.equal(fresh.result.status, 0, fresh.result.output)
  assert.equal(
    git(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', 'main@{upstream}'],
      fresh.destination
    ),
    'origin/main'
  )
  assert.equal(
    git(['remote', 'get-url', 'origin'], fresh.destination),
    `${pathToFileURL(remote).href}/dev`
  )
  assert.ok(
    existsSync(join(fresh.destination, 'vendor', 'dev-foundation', 'package.json')),
    'git clone --recurse-submodules populates vendor/dev-foundation'
  )
  const calls = fresh.calls()
  assert.equal(
    calls.some(line => line.includes('pi.dev')),
    false,
    'fresh install never downloads global Pi'
  )
  assert.deepEqual(
    calls.filter(line => line.startsWith('npm ')),
    [
      'ci --ignore-scripts',
      '--prefix vendor/dev-foundation ci --ignore-scripts',
      '--prefix vendor/dev-foundation run hydrate:model-data',
      'run setup',
    ].map(args => `npm ${fresh.destination} ${args}`)
  )
  assert.equal(
    readlinkSync(join(fresh.home, '.local', 'bin', 'dev')),
    join(fresh.destination, 'src', 'launcher.mjs')
  )
  assert.equal(
    readlinkSync(join(fresh.home, '.local', 'bin', 'teca')),
    join(fresh.destination, '.dev', 'bin', 'teca')
  )
  assert.ok(existsSync(join(fresh.destination, '.dev', 'bin', 'sandboxd')))
  assert.equal(
    readFileSync(join(fresh.destination, '.dev', 'bin', 'teca.version'), 'utf8').trim(),
    'v0.1.1'
  )
  assert.equal(
    calls.some(line => line.startsWith('teca image build')),
    false,
    'skips building Golden Image when one already exists'
  )

  assert.equal(buildDefaultImage.result.status, 0, buildDefaultImage.result.output)
  assert.ok(
    buildDefaultImage.calls().includes('teca image build'),
    'builds default Golden Image automatically when Xcode is detected'
  )

  assert.equal(buildBaseImage.result.status, 0, buildBaseImage.result.output)
  assert.ok(
    buildBaseImage.calls().includes('teca image build --profile base'),
    'builds base Golden Image automatically when Xcode is absent'
  )

  assert.notEqual(tamperedTeca.result.status, 0)
  assert.match(tamperedTeca.result.output, /SHA256 mismatch/)
  assert.equal(existsSync(join(tamperedTeca.destination, '.dev', 'bin', 'teca')), false)

  assert.equal(customTecaRun.result.status, 0, customTecaRun.result.output)
  assert.equal(existsSync(join(customTecaRun.destination, '.dev', 'bin', 'teca')), false)
  assert.ok(customTecaRun.calls().includes('custom-teca doctor --json'))
  assert.match(
    fresh.result.output,
    /Add .*\/\.local\/bin to PATH so your shell finds the dev command/
  )
  assert.deepEqual(packageInstalls(calls), [skillsPackage])
  assert.match(fresh.result.output, /No terminal to ask, so npm:pi-claude-bridge was not installed/)
  assert.deepEqual(
    readdirSync(join(fresh.home, '.agents', 'skills')).toSorted(),
    ['mine'],
    'personal skills in ~/.agents/skills are untouched'
  )
  assert.equal(
    readFileSync(join(fresh.home, '.agents', 'skills', 'mine', 'SKILL.md'), 'utf8'),
    'mine\n'
  )

  assert.equal(minimumNode.result.status, 0, minimumNode.result.output)

  assert.equal(relative.result.status, 0, relative.result.output)
  assert.deepEqual(
    relative
      .calls()
      .filter(line => line.startsWith('npm '))
      .map(line => line.split(' ')[1]),
    Array.from({ length: 4 }, () => relative.destination),
    'a relative DEV_DIR resolves against the invocation directory, not CDPATH'
  )
  assert.equal(
    readlinkSync(join(start, 'rel-bin', 'dev')),
    join(relative.destination, 'src', 'launcher.mjs'),
    'a relative DEV_BIN_DIR resolves against the invocation directory'
  )
  assert.deepEqual(readdirSync(join(decoys, 'dev')), [])
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], relative.destination), 'main')

  assert.equal(accepted.result.status, 0, accepted.result.output)
  assert.deepEqual(packageInstalls(accepted.calls()), ['npm:pi-claude-bridge', skillsPackage])
  assert.equal(
    existsSync(join(accepted.home, '.agents', 'skills')),
    false,
    'installing the skill library as a Pi package does not create ~/.agents/skills'
  )

  assert.equal(declined.result.status, 0, declined.result.output)
  assert.deepEqual(packageInstalls(declined.calls()), [skillsPackage])
  assert.match(declined.result.output, /Skipped npm:pi-claude-bridge/)
} finally {
  if (existsSync(join(sandbox, 'readonly-bin-dir')))
    chmodSync(join(sandbox, 'readonly-bin-dir'), 0o755)
  rmSync(sandbox, { recursive: true, force: true })
}
