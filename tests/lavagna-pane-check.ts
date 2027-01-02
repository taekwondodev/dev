import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lavagnaPanePath } from '../src/core/native.ts'
import { within } from './wait.ts'

interface ThemeReport {
  readonly theme: {
    readonly fg: string
    readonly bg: string
    readonly isDark: boolean
    readonly ansi: {
      readonly red: string
      readonly green: string
      readonly yellow: string
      readonly blue: string
      readonly magenta: string
      readonly cyan: string
    }
  }
  readonly cssBg: string
  readonly cssFg: string
  readonly cssRed: string
  readonly cssCyan: string
  readonly hidden: boolean
  readonly rafCount: number
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const PYTHON_PTY_DRIVER = `
import fcntl, os, pty, select, signal, struct, sys, termios, time

binary = sys.argv[1]
url = sys.argv[2]
title = sys.argv[3]
trigger_path = sys.argv[4]
out_path = sys.argv[5]

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 100, 1600, 1280))

pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    os.close(slave)
    os.execv(binary, [binary, url, "--title", title])
    os._exit(127)

os.close(slave)
sys.stdout.write(f"PID:{pid}\\n")
sys.stdout.flush()

raw = bytearray()
replied = False
step_idx = 0
steps = [
    (0, b"\\x1b[<0;200;200M\\x1b[<0;200;200m"),
    (1, b"discard me"),
    (2, b"\\x1b[127;9u"),
    (3, b"also drop"),
    (4, b"\\x15"),
    (5, "perch\\u00e9 drop1".encode("utf-8")),
    (6, b"\\x1b[127;3u"),
    (7, b"drop2"),
    (8, b"\\x1b\\x7f"),
    (9, b"\\x1b[13;5u"),
]
deadline = time.monotonic() + 15.0
osc_deadline = time.monotonic() + 2.0
exit_code = None

theme_replies = (
    b"\\x1b]10;rgb:eded/f3f3/fafa\\x1b\\\\"
    b"\\x1b]11;rgb:1a/1b/26\\x1b\\\\"
    b"\\x1b]4;1;rgb:f776/8e8e/0000\\x1b\\\\"
    b"\\x1b]4;2;rgb:9e/ce/6a\\x1b\\\\"
    b"\\x1b]4;3;rgb:e0af/6868/0000\\x1b\\\\"
    b"\\x1b]4;4;rgb:7aa2/f7f7/ffff\\x1b\\\\"
    b"\\x1b]4;5;rgb:bb9a/f7f7/0000\\x1b\\\\"
    b"\\x1b]4;6;rgb:7d/cf/ff\\x1b\\\\"
)

while time.monotonic() < deadline:
    if not replied and time.monotonic() < osc_deadline:
        rlist, _, _ = select.select([master], [], [], 0.05)
        if rlist:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                break
            raw.extend(chunk)
            if b"\\x1b]10;?" in raw:
                os.write(master, theme_replies)
                replied = True
        continue
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        exit_code = os.waitstatus_to_exitcode(status)
        break
    rlist, _, _ = select.select([master], [], [], 0.01)
    if rlist:
        try:
            chunk = os.read(master, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            break
        raw.extend(chunk)
        if not replied and b"\\x1b]10;?" in raw:
            os.write(master, theme_replies)
            replied = True
    if step_idx < len(steps) and b"t=s" in raw:
        need_gate, payload = steps[step_idx]
        gate_path = trigger_path if need_gate == 0 else f"{trigger_path}.{need_gate}"
        if os.path.exists(gate_path):
            os.write(master, payload)
            step_idx += 1

while True:
    rlist, _, _ = select.select([master], [], [], 0.05)
    if not rlist:
        break
    try:
        chunk = os.read(master, 65536)
    except OSError:
        break
    if not chunk:
        break
    raw.extend(chunk)

os.close(master)
if exit_code is None:
    reap_deadline = min(deadline, time.monotonic() + 2.0)
    while time.monotonic() < reap_deadline:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exit_code = os.waitstatus_to_exitcode(status)
            break
        time.sleep(0.01)

timed_out = exit_code is None
if timed_out:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    _, status = os.waitpid(pid, 0)
    exit_code = os.waitstatus_to_exitcode(status)

with open(out_path, "wb") as f:
    f.write(raw)

if timed_out:
    sys.stdout.write(f"TIMED_OUT:1 step_idx={step_idx} replied={int(replied)} has_ts={int(b't=s' in raw)} raw_len={len(raw)}\\n")
sys.stdout.write(f"EXIT:{exit_code}\\n")
sys.stdout.flush()
`

const readRequestBody = (req: import('node:http').IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const run = async (): Promise<void> => {
  accessSync(lavagnaPanePath, constants.X_OK)

  const tempDir = mkdtempSync(join(tmpdir(), 'dev-lavagna-pane-check-'))
  try {
    const dumpPath = join(tempDir, 'dump.png')
    const htmlPath = join(tempDir, 'dump.html')
    writeFileSync(
      htmlPath,
      '<!doctype html><html><body style="background:var(--rex-bg);color:var(--rex-fg)"><h1>Lavagna</h1></body></html>'
    )

    const dumpStderr: string[] = []
    const dumpChild = spawn(
      lavagnaPanePath,
      [htmlPath, '--dump-png', dumpPath, '--theme-bg', '#1a1b26', '--theme-fg', '#edf3fa'],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    dumpChild.stderr.on('data', (chunk: Buffer) => dumpStderr.push(chunk.toString('utf8')))
    const dumpExit = await within(
      new Promise<number | null>((resolve, reject) => {
        dumpChild.once('error', reject)
        dumpChild.once('close', code => resolve(code))
      }),
      20_000,
      'dev-lavagna-pane --dump-png'
    ).catch((error: unknown) => {
      dumpChild.kill('SIGKILL')
      throw error
    })
    assert.equal(dumpExit, 0, `dump-png should exit 0 (stderr: ${dumpStderr.join('')})`)
    const pngBytes = readFileSync(dumpPath)
    assert.ok(pngBytes.length > 64, 'dump-png should write a non-empty PNG')
    assert.deepEqual(pngBytes.subarray(0, 8), PNG_MAGIC, 'dump-png should start with PNG magic')

    let resolveTheme!: (report: ThemeReport) => void
    let resolveSubmit!: (value: string) => void
    const themePromise = new Promise<ThemeReport>(resolve => {
      resolveTheme = resolve
    })
    const submitPromise = new Promise<string>(resolve => {
      resolveSubmit = resolve
    })
    const triggerPath = join(tempDir, 'theme-ready')
    const outPath = join(tempDir, 'pty-out.bin')

    const pageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Test</title></head>
<body style="margin:0;background:var(--rex-bg);color:var(--rex-fg);">
<textarea id="note" style="position:fixed;inset:0;width:100vw;height:100vh;box-sizing:border-box;font-size:24px;"></textarea>
<script>
window.addEventListener('DOMContentLoaded', () => {
  const cs = getComputedStyle(document.documentElement);
  let rafCount = 0;
  function tick() {
    rafCount++;
    if (rafCount >= 3) {
      fetch('/theme', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          theme: window.__lavagnaRexTheme,
          cssBg: cs.getPropertyValue('--rex-bg').trim(),
          cssFg: cs.getPropertyValue('--rex-fg').trim(),
          cssRed: cs.getPropertyValue('--rex-red').trim(),
          cssCyan: cs.getPropertyValue('--rex-cyan').trim(),
          hidden: document.hidden,
          rafCount
        })
      });
      return;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  const note = document.getElementById('note');
  note.addEventListener('focus', () => {
    fetch('/step', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'focus', value: note.value })
    });
  });
  note.addEventListener('input', () => {
    fetch('/step', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'input', value: note.value })
    });
  });
  note.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      fetch('/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: note.value })
      });
    }
  });
});
</script>
</body>
</html>`

    const expectedSteps: readonly { readonly event: string; readonly value: string }[] = [
      { event: 'focus', value: '' },
      { event: 'input', value: 'discard me' },
      { event: 'input', value: '' },
      { event: 'input', value: 'also drop' },
      { event: 'input', value: '' },
      { event: 'input', value: 'perché drop1' },
      { event: 'input', value: 'perché ' },
      { event: 'input', value: 'perché drop2' },
      { event: 'input', value: 'perché ' },
    ]
    let nextGate = 1
    let submitReceived = false

    const handleTestRequest = async (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse
    ): Promise<void> => {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(pageHtml)
        return
      }
      if (req.method === 'POST' && req.url === '/theme') {
        const body = await readRequestBody(req)
        const parsed = JSON.parse(body) as ThemeReport
        writeFileSync(triggerPath, 'ok')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        resolveTheme(parsed)
        return
      }
      if (req.method === 'POST' && req.url === '/step') {
        const body = await readRequestBody(req)
        const parsed = JSON.parse(body) as { readonly event: string; readonly value: string }
        const target = expectedSteps[nextGate - 1]
        if (
          target !== undefined &&
          parsed.event === target.event &&
          parsed.value === target.value
        ) {
          writeFileSync(`${triggerPath}.${nextGate}`, 'ok')
          nextGate += 1
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      if (req.method === 'POST' && req.url === '/submit') {
        const body = await readRequestBody(req)
        const parsed = JSON.parse(body) as { readonly value: string }
        submitReceived = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        resolveSubmit(parsed.value)
        return
      }
      res.writeHead(404)
      res.end()
    }

    const handlerErrors: unknown[] = []
    const server = createServer((req, res) => {
      handleTestRequest(req, res).catch((cause: unknown) => {
        handlerErrors.push(cause)
        if (!res.headersSent) {
          res.writeHead(500)
          res.end()
        }
      })
    })

    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const addr = server.address()
      assert.ok(addr !== null && typeof addr === 'object')
      const url = `http://127.0.0.1:${addr.port}/`

      const driverStdout: string[] = []
      const driverStderr: string[] = []
      const driver = spawn(
        'python3',
        ['-c', PYTHON_PTY_DRIVER, lavagnaPanePath, url, 'Review Test', triggerPath, outPath],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      )
      driver.stdout.on('data', (chunk: Buffer) => driverStdout.push(chunk.toString('utf8')))
      driver.stderr.on('data', (chunk: Buffer) => driverStderr.push(chunk.toString('utf8')))
      const driverExit = await within(
        new Promise<number | null>((resolve, reject) => {
          driver.once('error', reject)
          driver.once('close', code => resolve(code))
        }),
        25_000,
        'python PTY driver'
      ).catch((error: unknown) => {
        driver.kill('SIGKILL')
        throw error
      })
      assert.equal(
        driverExit,
        0,
        `python PTY driver should exit 0 (stderr: ${driverStderr.join('')})`
      )
      assert.deepEqual(handlerErrors, [], 'test HTTP server handler must not throw')

      const driverText = driverStdout.join('')
      assert.equal(
        /^TIMED_OUT:1\b/m.test(driverText),
        false,
        `dev-lavagna-pane timed out before /submit (nextGate=${nextGate}, submitReceived=${submitReceived}, output: ${driverText})`
      )
      const pidMatch = /^PID:(\d+)$/m.exec(driverText)
      const exitMatch = /^EXIT:(\d+)$/m.exec(driverText)
      assert.ok(pidMatch !== null, `expected PID line, got: ${driverText}`)
      assert.ok(exitMatch !== null, `expected EXIT line, got: ${driverText}`)
      const childPid = Number(pidMatch[1])
      assert.equal(Number(exitMatch[1]), 0, 'dev-lavagna-pane should exit 0 after /submit')
      assert.equal(isProcessAlive(childPid), false, 'dev-lavagna-pane PID must not leak')

      const theme = await within(themePromise, 5000, 'theme report')
      assert.equal(theme.theme.fg, '#edf3fa')
      assert.equal(theme.theme.bg, '#1a1b26')
      assert.equal(theme.theme.isDark, true)
      assert.equal(theme.theme.ansi.red, '#f78e00')
      assert.equal(theme.theme.ansi.green, '#9ece6a')
      assert.equal(theme.theme.ansi.yellow, '#e06800')
      assert.equal(theme.theme.ansi.blue, '#7af7ff')
      assert.equal(theme.theme.ansi.magenta, '#bbf700')
      assert.equal(theme.theme.ansi.cyan, '#7dcfff')
      assert.equal(theme.cssBg, '#1a1b26')
      assert.equal(theme.cssFg, '#edf3fa')
      assert.equal(theme.cssRed, '#f78e00')
      assert.equal(theme.cssCyan, '#7dcfff')
      assert.equal(
        theme.hidden,
        false,
        'WKWebView must not be occluded (document.hidden === false)'
      )
      assert.ok(theme.rafCount >= 3, 'requestAnimationFrame must tick continuously')

      const submitted = await within(submitPromise, 5000, 'submit payload')
      assert.equal(submitted, 'perché ')

      const ptyOutput = readFileSync(outPath, 'latin1')
      assert.ok(ptyOutput.includes('\x1b]7501;state=blocked:'), 'expected OSC 7501 blocked status')
      assert.ok(ptyOutput.includes('t=s'), 'expected Kitty t=s shared memory transmit')
      assert.ok(ptyOutput.includes('\x1b]7501;state=clear\x1b\\'), 'expected OSC 7501 clear')
      assert.ok(ptyOutput.includes('\x1b_Ga=d,d=A,q=2\x1b\\'), 'expected Kitty image cleanup')

      const esc = String.fromCharCode(0x1b)
      const shmFrameRe = new RegExp(`${esc}_Ga=t,[^;]*t=s[^;]*;([A-Za-z0-9+/=]+)${esc}\\\\`, 'g')
      const shmNames = [
        ...new Set(
          [...ptyOutput.matchAll(shmFrameRe)].map(match =>
            Buffer.from(match[1] ?? '', 'base64').toString('utf8')
          )
        ),
      ]
      assert.ok(shmNames.length > 0, 'expected at least one decoded Kitty shm object name')
      for (const name of shmNames) {
        assert.ok(name.startsWith(`/dlvp_${childPid}_`), `unexpected shm name: ${name}`)
      }
      const shmCheck = spawnSync(
        'python3',
        [
          '-c',
          'import ctypes, json, os, sys; libc = ctypes.CDLL(None, use_errno=True); libc.shm_open.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_uint]; libc.shm_open.restype = ctypes.c_int; leaked = [n for n in json.loads(sys.argv[1]) if libc.shm_open(n.encode(), os.O_RDONLY, 0) >= 0]; print(json.dumps(leaked))',
          JSON.stringify(shmNames),
        ],
        { encoding: 'utf8' }
      )
      assert.equal(shmCheck.status, 0, shmCheck.stderr)
      assert.deepEqual(
        JSON.parse(shmCheck.stdout) as string[],
        [],
        'dev-lavagna-pane must unlink all POSIX shared memory segments on exit'
      )
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose())
      })
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

await run()
process.stdout.write('lavagna-pane-check passed\n')
