import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Writable } from 'node:stream'
import { inflateSync } from 'node:zlib'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { loadQuitGraphics, type QuitTerminal } from '../../src/launcher/quit-animation.ts'
import { releaseIndicator, sweepIndicator, terminalStyle } from '../../src/launcher/quit-display.ts'
import {
  type BranchState,
  type QuitGraphics,
  type Scene,
  type SceneShape,
  ROWS,
  SCAN_DRAW_MS,
  SCAN_PERIOD,
  SCAN_SHAPE,
  SETTLED_AT,
  VANISH_MS,
  drawRelease,
  drawSweep,
  encodeClip,
  encodeFrame,
  encodeFrameDelta,
  fadeAway,
  fitsStrip,
  makeCanvas,
  releaseEnd,
  releasePeriod,
  settleDuration,
  stripColumns,
  toRgba,
} from '../../src/launcher/quit-scene.ts'
import { makeClaims } from './workspace-check-support.ts'

const { claim, passed } = makeClaims()

const graphics: QuitGraphics = {
  cellWidth: 16,
  cellHeight: 34,
  columns: 160,
  allocateImageId: (() => {
    let next = 100
    return () => (next += 1)
  })(),
  hold: { begin: () => {}, end: () => {} },
}
const H = ROWS * graphics.cellHeight
const live = terminalStyle({ isTTY: true }, {})

let terminal: QuitTerminal | undefined
const load = (isLive = true, ...columns: [number?]) =>
  Effect.runPromise(
    loadQuitGraphics(isLive, columns.length === 0 ? 120 : columns[0], graphics.hold, terminal)
  )

const collector = (now: () => number = () => performance.now()) => {
  const chunks: string[] = []
  const frameTimes: number[] = []
  const stream = new Writable({
    write(chunk, _encoding, done) {
      const text = String(chunk)
      chunks.push(text)
      if (text.includes('\x1b[?2026h')) frameTimes.push(now())
      done()
    },
  })
  return { stream, text: () => chunks.join(''), chunks, frameTimes }
}

const assertHoldsThenLeaves = (frameTimes: readonly number[]) => {
  const gaps = frameTimes.slice(1).map((time, index) => time - (frameTimes[index] ?? time))
  const longest = Math.max(...gaps)
  const fadeFrames = frameTimes.length - 1 - gaps.indexOf(longest)
  assert.ok(longest >= 75, `the final frame held for ${longest} ms`)
  assert.ok(fadeFrames >= 2 && fadeFrames <= 10, `${fadeFrames} frames after the hold`)
}

const pixel = (scene: Scene, t: number, x: number, y: number) => {
  const canvas = makeCanvas(
    stripColumns(graphics, { dots: scene.dots, branches: scene.branches.length }) *
      graphics.cellWidth,
    H
  )
  drawRelease(canvas, scene, t)
  const rgba = toRgba(canvas)
  const at = (Math.round(y) * canvas.width + Math.round(x)) * 4
  return { r: rgba[at] ?? 0, g: rgba[at + 1] ?? 0, b: rgba[at + 2] ?? 0, a: rgba[at + 3] ?? 0 }
}

const hues = (scene: Scene, t: number) => {
  const canvas = makeCanvas(
    stripColumns(graphics, { dots: scene.dots, branches: scene.branches.length }) *
      graphics.cellWidth,
    H
  )
  drawRelease(canvas, scene, t)
  const rgba = toRgba(canvas)
  let red = 0
  let purpleAlpha = 0
  const counts = new Map<number, number>()
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b, a] = [rgba[i] ?? 0, rgba[i + 1] ?? 0, rgba[i + 2] ?? 0, rgba[i + 3] ?? 0]
    if (r > 200 && g < 120 && b < 120 && a > 200) red += 1
    if (b > 200 && r > 130 && r < 200 && g < 150) {
      purpleAlpha = Math.max(purpleAlpha, a)
      counts.set(a, (counts.get(a) ?? 0) + 1)
    }
  }
  const common = [...counts].toSorted((x, y) => y[1] - x[1])[0]?.[0] ?? 0
  return { red, purpleAlpha, common }
}

const merged: BranchState = { kind: 'merged', at: SETTLED_AT }
const lineStartX = 0.35 * H
const mainY = 0.7 * H

await claim('a fully merged scene ends with the main line green', () => {
  const scene: Scene = { dots: 2, branches: [merged, merged, merged] }
  const end = releaseEnd({
    dots: 2,
    branches: [
      { kind: 'merged', at: 100 },
      { kind: 'merged', at: 900 },
      { kind: 'merged', at: 1700 },
    ],
  })
  assert.ok(end > 1700 + 240 + 40 + 280)
  const finalFrame = pixel(
    { dots: 2, branches: [100, 900, 1700].map(at => ({ kind: 'merged', at })) },
    end,
    lineStartX,
    mainY
  )
  assert.ok(
    finalFrame.g > 140 && finalFrame.r < 110 && finalFrame.a > 200,
    JSON.stringify(finalFrame)
  )
  const beforeFinale = pixel(scene, 0, lineStartX, mainY)
  assert.ok(beforeFinale.g > 140 && beforeFinale.r < 110, JSON.stringify(beforeFinale))
  const waiting = pixel(
    { dots: 2, branches: [{ kind: 'waiting' }, merged, merged] },
    0,
    lineStartX,
    mainY
  )
  assert.ok(
    Math.abs(waiting.r - waiting.b) < 40 && waiting.a > 80 && waiting.a < 200,
    JSON.stringify(waiting)
  )
  assert.equal(hues(scene, 0).red, 0)
})

await claim('a failed branch is red and blocks the finale', () => {
  const states: BranchState[] = [
    { kind: 'merged', at: 100 },
    { kind: 'merged', at: 900 },
    { kind: 'failed', at: 1700 },
  ]
  const scene: Scene = { dots: 2, branches: states }
  const t = releaseEnd(scene) + 1000
  assert.ok(hues(scene, t).red > 50)
  const line = pixel(scene, t, lineStartX, mainY)
  assert.ok(Math.abs(line.r - line.b) < 40, JSON.stringify(line))
})

await claim('waiting branches are drawn at 0.6 opacity', () => {
  const scene: Scene = { dots: 0, branches: [{ kind: 'waiting' }, { kind: 'waiting' }] }
  const alpha = hues(scene, 0).common
  assert.ok(Math.abs(alpha - 0.6 * 255) <= 4, String(alpha))
  const active: Scene = { dots: 0, branches: [{ kind: 'active', since: 0 }, { kind: 'waiting' }] }
  assert.equal(hues(active, 10).purpleAlpha, 255)
})

await claim('the sweep settles to waiting branches and green dots', () => {
  const shape = { dots: 1, branches: 2 }
  const width = stripColumns(graphics, shape) * graphics.cellWidth
  const scanning = makeCanvas(width, H)
  drawSweep(scanning, 500)
  const settled = makeCanvas(width, H)
  drawSweep(settled, 2000 + settleDuration(shape), { shape, at: 2000 })
  const rgba = toRgba(settled)
  let green = 0
  let purple = 0
  for (let i = 0; i < rgba.length; i += 4) {
    if ((rgba[i + 1] ?? 0) > 150 && (rgba[i] ?? 0) < 110 && (rgba[i + 3] ?? 0) > 200) green += 1
    if ((rgba[i + 2] ?? 0) > 200 && (rgba[i] ?? 0) > 130 && (rgba[i + 3] ?? 0) > 100) purple += 1
  }
  assert.ok(green > 100 && purple > 100, `${green} ${purple}`)
  assert.notDeepEqual(toRgba(scanning), rgba)
})

await claim('a leaving strip retracts toward the left and fades to nothing', () => {
  const shape = { dots: 2, branches: 1 }
  const width = stripColumns(graphics, shape) * graphics.cellWidth
  const coverage = (elapsed: number) => {
    const canvas = makeCanvas(width, H)
    drawSweep(canvas, 1000 + settleDuration(shape), { shape, at: 1000 })
    fadeAway(canvas, elapsed)
    const rgba = toRgba(canvas)
    let alpha = 0
    let reach = 0
    for (let i = 3; i < rgba.length; i += 4) {
      alpha += rgba[i] ?? 0
      if ((rgba[i] ?? 0) > 0) reach = Math.max(reach, ((i - 3) / 4) % width)
    }
    return { alpha, reach }
  }
  const start = coverage(0)
  const middle = coverage(VANISH_MS / 3)
  assert.ok(start.alpha > 0)
  assert.ok(middle.alpha < start.alpha / 2, `${middle.alpha} ${start.alpha}`)
  assert.ok(middle.reach < start.reach, `${middle.reach} ${start.reach}`)
  assert.deepEqual(coverage(VANISH_MS), { alpha: 0, reach: 0 })
})

await claim(
  'kitty frames are chunked, placed without cursor movement and replace the previous',
  () => {
    const rgba = randomBytes(40_000)
    const text = encodeFrame({
      rgba,
      widthPx: 100,
      heightPx: 100,
      columns: 7,
      id: 55,
      previousId: 54,
      before: '<before>',
      after: '<after>',
    })
    assert.ok(text.startsWith('\x1b[?2026h<before>'))
    assert.ok(text.endsWith('<after>\x1b[?2026l'))
    const sequences = text
      .split('\x1b_G')
      .slice(1)
      .filter(part => !part.startsWith('a=d'))
      .map(part => {
        const body = part.slice(0, part.indexOf('\x1b\\'))
        return [body, body.slice(0, body.indexOf(';')), body.slice(body.indexOf(';') + 1)] as const
      })
    assert.ok(sequences.length > 2)
    sequences.forEach(([, keys, data], index) => {
      assert.ok(data.length <= 4096)
      assert.ok(keys.endsWith(index === sequences.length - 1 ? 'm=0' : 'm=1'), keys)
      if (index > 0) assert.equal(keys, keys.slice(keys.indexOf('m=')))
    })
    assert.deepEqual(
      inflateSync(Buffer.from(sequences.map(([, , data]) => data).join(''), 'base64')),
      rgba
    )
    const first = sequences[0]?.[1] ?? ''
    for (const key of [
      'a=T',
      'f=32',
      'o=z',
      's=100',
      'v=100',
      'i=55',
      'p=1',
      'c=7',
      'r=2',
      'C=1',
      'q=2',
    ])
      assert.ok(first.split(',').includes(key), `${key} in ${first}`)
    const remove = '\x1b_Ga=d,d=I,i=54,q=2\x1b\\'
    const lastChunk = sequences.at(-1)?.[0] ?? ''
    assert.ok(text.indexOf(remove) >= text.indexOf(lastChunk) + lastChunk.length + 2)
    assert.ok(text.indexOf(remove) < text.indexOf('<after>'))
    assert.ok(
      !encodeFrame({
        rgba,
        widthPx: 100,
        heightPx: 100,
        columns: 7,
        id: 1,
        before: '',
        after: '',
      }).includes('a=d')
    )
    const next = Buffer.from(rgba)
    const offset = (12 * 100 + 25) * 4
    next.writeUInt32LE((rgba.readUInt32LE(offset) ^ 0x11223344) >>> 0, offset)
    const delta = encodeFrameDelta({
      previous: rgba,
      rgba: next,
      widthPx: 100,
      heightPx: 100,
      id: 55,
      after: '<after>',
    })
    assert.ok(delta.startsWith('\x1b[?2026h\x1b_Ga=f,f=32,o=z,i=55,r=1,x=25,y=12,s=1,v=1,X=1,q=2'))
    assert.ok(delta.endsWith('<after>\x1b[?2026l'))
  }
)

const publish = (
  images: 'kitty' | 'iterm2' | null,
  cell: { readonly widthPx: number; readonly heightPx: number }
): void => {
  terminal = {
    getCapabilities: () => ({ images, trueColor: true, hyperlinks: true }),
    getCellDimensions: () => ({ ...cell }),
    allocateImageId: () => 7,
  }
}

await claim('graphics need a live terminal, kitty support and room for the strip', async () => {
  assert.equal(await load(), undefined)
  publish('kitty', { widthPx: 9, heightPx: 18 })
  assert.deepEqual(
    { ...(await load()), allocateImageId: undefined },
    {
      cellWidth: 9,
      cellHeight: 18,
      columns: 120,
      allocateImageId: undefined,
      hold: graphics.hold,
    }
  )
  assert.equal(await load(false), undefined)
  assert.equal((await load(true, undefined))?.columns, 80)
  assert.equal((await load(true, 0))?.columns, 80)
  publish('iterm2', { widthPx: 9, heightPx: 18 })
  assert.equal(await load(), undefined)
  publish(null, { widthPx: 9, heightPx: 18 })
  assert.equal(await load(), undefined)
  publish('kitty', { widthPx: 0, heightPx: 18 })
  assert.equal(await load(), undefined)
  assert.ok(fitsStrip(graphics, { dots: 1, branches: 1 }, 32))
  assert.ok(!fitsStrip({ ...graphics, columns: 40 }, { dots: 1, branches: 1 }, 32))
})

const sweepOutput = (
  style: ReturnType<typeof terminalStyle>,
  withGraphics: QuitGraphics | undefined,
  settle: SceneShape | undefined,
  sweepMs = 400,
  label = SUMMARY
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const out = collector(() => clock.currentTimeMillisUnsafe())
      yield* Effect.scoped(
        Effect.gen(function* () {
          const indicator = yield* sweepIndicator(style, out.stream, withGraphics)
          yield* TestClock.adjust(sweepMs)
          yield* indicator.sweepDone
          if (settle !== undefined) {
            const settling = yield* Effect.forkChild(indicator.settle(settle, label))
            yield* TestClock.adjust(3_000)
            yield* Fiber.join(settling)
          }
        })
      )
      return out
    }).pipe(Effect.provide(TestClock.layer()))
  )

const SUMMARY = '\x1b[32m✓ 1 worktree removed\x1b[0m\x1b[2m · 0.4s\x1b[0m'
const runSweep = (...args: Parameters<typeof sweepOutput>) =>
  sweepOutput(...args).then(out => out.text())

const imageIds = (text: string, command: string) =>
  text
    .split(`\x1b_G${command}`)
    .slice(1)
    .map(part =>
      part
        .slice(0, part.indexOf('\x1b'))
        .split(',')
        .find(key => key.startsWith('i='))
    )
const placedIds = (text: string) => imageIds(text, 'a=T,')
const deletedIds = (text: string) => imageIds(text, 'a=d,')
const empty: SceneShape = { dots: 0, branches: 0 }
const assertNothingLeft = (text: string) => {
  const placed = placedIds(text)
  assert.ok(placed.length > 0)
  assert.deepEqual(deletedIds(text).toSorted(), placed.toSorted())
  assert.ok(
    text.endsWith(
      `\x1b_Ga=d,d=I,${placed.at(-1)},q=2\x1b\\\x1b8\x1b[2K\x1b[1B\x1b[2K\x1b8\r\x1b[?25h`
    ),
    JSON.stringify(text.slice(-60))
  )
  assert.ok(!text.includes(`\x1b[${ROWS}B`))
  assert.equal(text.split('\x1b[?25h').length - 1, 1)
}
const found: SceneShape = { dots: 1, branches: 1 }

await claim('without graphics the sweep output is the text spinner as before', async () => {
  const plain = await runSweep(terminalStyle({ isTTY: false }, {}), graphics, found)
  assert.equal(plain, 'Cleaning up checkouts...\n')
  for (const unavailable of [undefined, { ...graphics, columns: 40 }]) {
    const text = await runSweep(live, unavailable, found)
    assert.ok(!text.includes('\x1b_G'), text)
    assert.ok(
      text.startsWith('\x1b]9;4;3\x07\r\x1b[2K\x1b[33m⠋\x1b[0m Cleaning up checkouts… \x1b[2m0.'),
      text
    )
    assert.ok(text.endsWith('\r\x1b[2K'), JSON.stringify(text))
    assert.equal(text.split('\r\x1b[2K').length - 1 > 1, true)
  }
})

await claim('the graphical sweep animates in place and always restores the terminal', async () => {
  const text = await runSweep(live, graphics, found)
  assert.ok(text.startsWith(`\n\n\x1b[${ROWS}A\x1b[?25l\x1b7`), JSON.stringify(text.slice(0, 40)))
  assert.ok(text.includes('\x1b_Ga=T,f=32,o=z'))
  assert.ok(text.includes('\x1b[2mCleaning up checkouts… 0.'))
  assertNothingLeft(text)
  const frames = text.split('\x1b[?2026h').length - 1
  assert.ok(frames >= 5, String(frames))
  assertNothingLeft(await runSweep(live, graphics, undefined))
})

const scanAt = (t: number) => {
  const canvas = makeCanvas(stripColumns(graphics, SCAN_SHAPE) * graphics.cellWidth, H)
  drawSweep(canvas, t)
  return toRgba(canvas)
}
const releaseAt = (scene: Scene, t: number) => {
  const canvas = makeCanvas(
    stripColumns(graphics, { dots: scene.dots, branches: scene.branches.length }) *
      graphics.cellWidth,
    H
  )
  drawRelease(canvas, scene, t)
  return toRgba(canvas)
}

await claim(
  'a settled scan and a release with a branch in progress repeat exactly, and a release with none stands still',
  () => {
    const active: Scene = {
      dots: 1,
      branches: [{ kind: 'merged', at: 100 }, { kind: 'active', since: 300 }, { kind: 'waiting' }],
    }
    const waiting: Scene = { dots: 0, branches: [{ kind: 'failed', at: 100 }, { kind: 'waiting' }] }
    assert.equal(releasePeriod(active), 820)
    assert.equal(releasePeriod(waiting), 0)
    for (const offset of [0, 137, 611]) {
      const t = SCAN_DRAW_MS + offset
      assert.ok(scanAt(t).equals(scanAt(t + SCAN_PERIOD)), `scan at +${offset}`)
      const settled = releaseEnd(active) + offset
      assert.ok(releaseAt(active, settled).equals(releaseAt(active, settled + 820)))
      const still = releaseEnd(waiting) + offset
      assert.ok(releaseAt(waiting, still).equals(releaseAt(waiting, still + 700)))
    }
    assert.ok(
      !scanAt(SCAN_DRAW_MS).equals(scanAt(SCAN_DRAW_MS + 400)),
      'the settled scan still moves'
    )
  }
)

const kittyCommandsSent = (text: string, command: string): number =>
  text.split(`\x1b_G${command}`).length - 1

const kittyCommands = (text: string): (readonly [string, string])[] =>
  text
    .split('\x1b_G')
    .slice(1)
    .map(part => {
      const body = part.slice(0, part.indexOf('\x1b\\'))
      const separator = body.indexOf(';')
      return separator === -1 ? [body, ''] : [body.slice(0, separator), body.slice(separator + 1)]
    })
const controlKeys = (control: string): Record<string, string> =>
  Object.fromEntries(control.split(',').map(pair => pair.split('=') as [string, string]))

await claim(
  'a sweep streams its opening via in-place frame edits, uploads its settled scan once, and leaves nothing behind',
  async () => {
    const out = collector()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const indicator = yield* sweepIndicator(live, out.stream, graphics)
          yield* TestClock.adjust(300)
          assert.equal(placedIds(out.text()).length, 1, 'the scan opening places one image')
          assert.ok(
            kittyCommands(out.text())
              .map(([control]) => controlKeys(control))
              .filter(keys => keys.a === 'f' && keys.r === '1').length > 1,
            'subsequent opening frames edit frame 1 in place'
          )
          assert.equal(
            kittyCommands(out.text())
              .map(([control]) => controlKeys(control))
              .filter(keys => keys.a === 'f' && keys.c !== undefined).length,
            0,
            'no loop frames during the opening'
          )
          yield* TestClock.adjust(550)
          assert.ok(
            kittyCommands(out.text())
              .map(([control]) => controlKeys(control))
              .some(keys => keys.a === 'f' && keys.c !== undefined),
            'the settled loop was uploaded'
          )
          const settled = out.chunks.length
          yield* TestClock.adjust(300)
          const whileSettled = out.chunks.slice(settled).join('')
          assert.ok(kittyCommandsSent(whileSettled, 'a=a,') > 1, 'dev selects frames')
          assert.ok(whileSettled.includes('\x1b[?2026h'), 'settled steps are synchronized')
          assert.equal(kittyCommandsSent(whileSettled, 'a=T,'), 0, 'no image while settled')
          assert.equal(kittyCommandsSent(whileSettled, 'a=f,'), 0, 'no frame while settled')
          assert.ok(whileSettled.includes('\x1b[2mCleaning up checkouts… '), 'the time still runs')
          const finish = yield* Effect.forkChild(indicator.settle(found, SUMMARY))
          yield* TestClock.adjust(2_000)
          yield* Fiber.join(finish)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    )
    assertNothingLeft(out.text())
  }
)

const playClip = (text: string, widthPx: number): Buffer[] => {
  const frames: Buffer[] = []
  let open: { readonly keys: Record<string, string>; data: string } | undefined
  for (const [control, data] of kittyCommands(text)) {
    const keys = controlKeys(control)
    if (keys.a === 'd' || keys.a === 'a') continue
    open = open === undefined ? { keys, data } : { keys: open.keys, data: open.data + data }
    if (keys.m === '1') continue
    const pixels = inflateSync(Buffer.from(open.data, 'base64'))
    if (open.keys.a === 'T') frames.push(pixels)
    else {
      assert.equal(open.keys.a, 'f')
      assert.equal(open.keys.X, '1', 'the changed pixels replace the old ones')
      const frame = Buffer.from(frames[Number(open.keys.c) - 1] as Buffer)
      const [x, y, width, height] = ['x', 'y', 's', 'v'].map(key => Number(open?.keys[key]))
      for (let row = 0; row < (height as number); row += 1)
        pixels.copy(
          frame,
          (((y as number) + row) * widthPx + (x as number)) * 4,
          row * (width as number) * 4,
          (row + 1) * (width as number) * 4
        )
      frames.push(frame)
    }
    open = undefined
  }
  return frames
}

await claim(
  'a loop is encoded as animation frames that carry only what changed, and a terminal rebuilds every frame from them',
  () => {
    const scene: Scene = {
      dots: 1,
      branches: [{ kind: 'active', since: 0 }, { kind: 'waiting' }],
    }
    const columns = stripColumns(graphics, { dots: 1, branches: 2 })
    const widthPx = columns * graphics.cellWidth
    const frames = Array.from({ length: 24 }, (_, index) =>
      releaseAt(scene, 2000 + (index * 820) / 24)
    )
    const text = encodeClip({
      frames,
      widthPx,
      heightPx: H,
      columns,
      id: 7,
      previousId: 6,
      before: '',
      after: '',
    })
    const rebuilt = playClip(text, widthPx)
    assert.equal(rebuilt.length, frames.length)
    for (const [index, frame] of frames.entries())
      assert.ok(frame.equals(rebuilt[index] as Buffer), `frame ${index + 1}`)
    const changed = kittyCommands(text)
      .map(([control]) => controlKeys(control))
      .filter(keys => keys.a === 'f' && keys.c !== undefined)
    assert.equal(changed.length, frames.length - 1)
    for (const keys of changed)
      assert.ok(Number(keys.s) * Number(keys.v) < (widthPx * H) / 4, JSON.stringify(keys))
    assert.ok(text.includes('\x1b_Ga=d,d=I,i=6,'), 'the image it replaces is removed')
  }
)

const beside = (columns: number) => `\x1b8\x1b[${ROWS - 1}B\x1b[K\x1b[${columns + 2}C`
const lastFrame = (text: string) => text.slice(text.lastIndexOf('\x1b[?2026h'))

await claim(
  'strip labels sit on the bottom row, level with the main line, and the summary stays through the fade',
  async () => {
    const scan = stripColumns(graphics, SCAN_SHAPE)
    const settled = Math.max(scan, stripColumns(graphics, found))
    const text = await runSweep(live, graphics, found)
    assert.ok(text.includes(`${beside(scan)}\x1b[2mCleaning up checkouts… 0.`))
    assert.ok(lastFrame(text).includes(`${beside(settled)}${SUMMARY}\x1b8`))
    const nothing = await runSweep(live, graphics, empty)
    assert.ok(lastFrame(nothing).includes(`${beside(scan)}${SUMMARY}\x1b8`))
  }
)

await claim('a label that does not fit beside the strip is left out', async () => {
  const wide = 'w'.repeat(graphics.columns)
  const text = await runSweep(live, graphics, found, 400, wide)
  assert.ok(text.includes('\x1b[2mCleaning up checkouts… 0.'))
  assert.ok(!text.includes(wide))
  assert.ok(lastFrame(text).includes(`\x1b8\x1b[${ROWS - 1}B\x1b[K\x1b8`))
  assertNothingLeft(text)
  const columns = Math.max(stripColumns(graphics, SCAN_SHAPE), stripColumns(graphics, found))
  const room = graphics.columns - columns - 2
  for (const [label, shown] of [
    ['e'.repeat(room), true],
    ['o'.repeat(room + 1), false],
    [`\x1b[32m${'c'.repeat(room)}\x1b[0m`, true],
  ] as const)
    assert.equal(
      lastFrame(await runSweep(live, graphics, found, 400, label)).includes(label),
      shown,
      `${label.length} characters`
    )
})

const heldSweep = async (sweepMs: number, shape: SceneShape) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const out = collector(() => clock.currentTimeMillisUnsafe())
      const holding: QuitGraphics = {
        ...graphics,
        hold: { begin: () => out.stream.write('<held>'), end: () => out.stream.write('<free>') },
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const indicator = yield* sweepIndicator(live, out.stream, holding)
          yield* TestClock.adjust(sweepMs)
          yield* indicator.sweepDone
          const settling = yield* Effect.forkChild(indicator.settle(shape, SUMMARY))
          yield* TestClock.adjust(3_000)
          yield* Fiber.join(settling)
        })
      )
      return out.text()
    }).pipe(Effect.provide(TestClock.layer()))
  )

await claim(
  'a strip holds other terminal output from its first frame until its rows are cleared',
  async () => {
    const text = await heldSweep(400, found)
    assert.ok(text.startsWith(`<held>\n\n\x1b[${ROWS}A`), JSON.stringify(text.slice(0, 40)))
    assert.ok(
      text.endsWith('\x1b8\x1b[2K\x1b[1B\x1b[2K\x1b8\r\x1b[?25h<free>'),
      JSON.stringify(text.slice(-40))
    )
    assert.equal(text.split('<held>').length - 1, 1)
    assert.equal(text.split('<free>').length - 1, 1)
    assert.equal(await heldSweep(20, empty), '')
  }
)

await claim('a sweep summary holds its final frame briefly, then fades out', async () => {
  assertHoldsThenLeaves((await sweepOutput(live, graphics, found)).frameTimes)
})

await claim('a sweep finishing within the indicator delay shows no progress or strip', async () => {
  for (const available of [graphics, undefined]) {
    assert.equal(await runSweep(live, available, empty, 20), '')
    assert.equal(await runSweep(live, available, undefined, 20), '')
    assert.equal(await runSweep(live, available, found, 20), '')
  }
})

await claim('a slow sweep with nothing to show deletes its strip and keeps no rows', async () => {
  for (const shape of [empty, { dots: 40, branches: 40 }]) {
    const text = await runSweep(live, graphics, shape)
    assert.ok(text.includes('\x1b[2mCleaning up checkouts… 0.'))
    assert.ok(placedIds(text).length >= 1)
    assert.ok(kittyCommandsSent(text, 'a=f,') >= 5)
    assertNothingLeft(text)
  }
})

const RESULT = '\x1b[32m✓ 1 worktree removed\x1b[0m'

await claim('release strips show progress and result, then leave nothing', async () => {
  const initial: Scene = { dots: 1, branches: [{ kind: 'waiting' }, { kind: 'waiting' }] }
  const run = async (
    style: ReturnType<typeof terminalStyle>,
    available: QuitGraphics | undefined,
    succeeds = true,
    finished = true
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock
        const out = collector(() => clock.currentTimeMillisUnsafe())
        const strip = yield* Effect.scoped(
          Effect.gen(function* () {
            const active = yield* releaseIndicator(style, out.stream, available, initial, 1)
            if (active === undefined) return false
            yield* active.begin(0)
            yield* TestClock.adjust(80)
            yield* active.end(0, succeeds)
            if (finished) {
              const finishing = yield* Effect.forkChild(active.finish(RESULT))
              yield* TestClock.adjust(3_000)
              yield* Fiber.join(finishing)
            }
            return true
          })
        )
        return { strip, text: out.text(), frameTimes: out.frameTimes }
      }).pipe(Effect.provide(TestClock.layer()))
    )
  const shown = await run(live, graphics)
  assert.ok(shown.strip)
  assert.ok(shown.text.includes('\x1b[2mReleasing 1 task… 0.'))
  assert.ok(lastFrame(shown.text).includes(RESULT), JSON.stringify(lastFrame(shown.text)))
  assert.ok(shown.text.includes('\x1b_Ga=T'))
  assertNothingLeft(shown.text)
  assert.equal(shown.text.split('\x1b[?25l').length - 1, 1)
  assertHoldsThenLeaves(shown.frameTimes)
  const failed = await run(live, graphics, false)
  assertNothingLeft(failed.text)
  assertHoldsThenLeaves(failed.frameTimes)
  assertNothingLeft((await run(live, graphics, true, false)).text)
  for (const [style, available] of [
    [terminalStyle({ isTTY: false }, {}), graphics],
    [live, undefined],
    [live, { ...graphics, columns: 40 }],
  ] as const) {
    const hidden = await run(style, available)
    assert.equal(hidden.strip, false)
    assert.equal(hidden.text, '')
  }
})

const counted = () => {
  const holds: string[] = []
  const held: QuitGraphics = {
    ...graphics,
    hold: { begin: () => holds.push('begin'), end: () => holds.push('end') },
  }
  return { holds, held }
}
const releaseLabels = (text: string) => text.split('Releasing 1 task… ').length - 1
const selectedFrames = (text: string) =>
  kittyCommands(text)
    .map(([control]) => controlKeys(control))
    .filter(keys => keys.a === 'a')
    .map(keys => Number(keys.c))

await claim(
  'a waiting release is held as one still image, a branch in progress replaces it with a moving loop, its end streams again, and nothing is left',
  async () => {
    const initial: Scene = { dots: 1, branches: [{ kind: 'waiting' }, { kind: 'waiting' }] }
    const out = collector()
    const { holds, held: holding } = counted()
    const since = (from: number) => out.chunks.slice(from).join('')
    const { loop: singleBranch, replacement: twoBranches } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const strip = yield* releaseIndicator(live, out.stream, holding, initial, 1)
          assert.ok(strip !== undefined)
          yield* TestClock.adjust(600)
          const waiting = out.text()
          assert.ok(releaseLabels(waiting) > 1, 'the label advances while waiting')
          assert.equal(placedIds(waiting).length, 1, 'one still image while waiting')
          assert.equal(kittyCommandsSent(waiting, 'a=f,'), 0)
          assert.deepEqual(selectedFrames(waiting), [], 'a still image needs no frame selection')
          const begun = out.chunks.length
          yield* strip.begin(0)
          yield* TestClock.adjust(300)
          const loop = since(begun)
          const joined = out.chunks.length
          yield* strip.begin(1)
          yield* TestClock.adjust(300)
          const replacement = since(joined)
          assert.ok(kittyCommandsSent(replacement, 'a=f,') > 0, 'a new loop for both branches')
          const ended = out.chunks.length
          yield* strip.end(0, true)
          yield* TestClock.adjust(250)
          const landing = since(ended)
          assert.equal(placedIds(landing).length, 1, 'the landing places one image')
          assert.ok(
            kittyCommands(landing)
              .map(([control]) => controlKeys(control))
              .filter(keys => keys.a === 'f' && keys.r === '1').length > 1,
            'the landing edits frame 1 in place'
          )
          assert.equal(
            kittyCommands(landing)
              .map(([control]) => controlKeys(control))
              .filter(keys => keys.a === 'f' && keys.c !== undefined).length,
            0,
            'no loop frames while the branch lands'
          )
          const finish = yield* Effect.forkChild(strip.finish(RESULT))
          yield* TestClock.adjust(2_000)
          yield* Fiber.join(finish)
          return { loop, replacement }
        })
      ).pipe(Effect.provide(TestClock.layer()))
    )
    const widthPx = stripColumns(graphics, { dots: 1, branches: 2 }) * graphics.cellWidth
    const held = (text: string) => playClip(text.slice(text.lastIndexOf('\x1b_Ga=T,')), widthPx)
    const frames = held(singleBranch)
    const shown = new Set(
      selectedFrames(singleBranch).map(frame => (frames[frame - 1] as Buffer).toString('latin1'))
    )
    assert.ok(shown.size >= 2, 'the frames shown differ')
    const secondHead = (Math.round(0.22 * H) * widthPx + Math.round(2.35 * H)) * 4 + 3
    const together = held(twoBranches)
    assert.equal(together.length, frames.length, 'the same period')
    assert.ok(
      frames.every(frame => (frame[secondHead] ?? 0) < 240),
      'the second branch waits in the first loop'
    )
    assert.ok(
      together.every(frame => frame[secondHead] === 255),
      'a branch that starts beside one in progress replaces the loop of the same period'
    )
    assertNothingLeft(out.text())
    assert.deepEqual(holds, ['begin', 'end'])
  }
)

await claim(
  'a sweep interrupted while its scan is held deletes the loop and frees the terminal',
  async () => {
    const out = collector()
    const { holds, held } = counted()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* sweepIndicator(live, out.stream, held)
          yield* TestClock.adjust(900)
          assert.ok(selectedFrames(out.text()).length > 1, 'the scan is selecting held frames')
        })
      ).pipe(Effect.provide(TestClock.layer()))
    )
    assertNothingLeft(out.text())
    assert.deepEqual(holds, ['begin', 'end'])
  }
)

await claim(
  'every reachable settled release scene has a combined period within 2000 ms and worst-case strip frame memory stays well under 128 MiB',
  () => {
    const branchStates: readonly BranchState[] = [
      { kind: 'waiting' },
      { kind: 'active', since: 0 },
      { kind: 'merged', at: 100 },
      { kind: 'failed', at: 100 },
    ]
    for (const first of branchStates) {
      for (const second of branchStates) {
        const scene: Scene = { dots: 1, branches: [first, second] }
        const period = releasePeriod(scene)
        const hasMovingBranch =
          first.kind === 'waiting' ||
          first.kind === 'active' ||
          second.kind === 'waiting' ||
          second.kind === 'active'
        if (hasMovingBranch) {
          assert.ok(period !== undefined && period <= 2000, `period=${String(period)}`)
        }
      }
    }
    const wideScene: Scene = {
      dots: 1,
      branches: Array.from({ length: 12 }, () => ({ kind: 'active', since: 0 }) as const),
    }
    const widePeriod = releasePeriod(wideScene)
    assert.ok(widePeriod !== undefined && widePeriod <= 2000, `widePeriod=${String(widePeriod)}`)
    const maxWidthPx = stripColumns(graphics, { dots: 1, branches: 12 }) * graphics.cellWidth
    const maxFrames = Math.ceil(widePeriod / (1000 / 60))
    const totalBytes = maxFrames * maxWidthPx * H * 4
    assert.ok(
      totalBytes < 64 * 1024 * 1024,
      `expected < 64 MiB (half of Rex's 128 MiB cap), got ${totalBytes} bytes`
    )
  }
)

process.stdout.write(`${JSON.stringify({ result: 'passed', checks: passed }, null, 2)}\n`)
