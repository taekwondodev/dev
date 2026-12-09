import { stripVTControlCharacters } from 'node:util'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import type * as Scope from 'effect/Scope'
import {
  type BranchState,
  type Canvas,
  type OrbScene,
  type OrbStartScene,
  type EncodedClipFrame,
  type QuitGraphics,
  type Scene,
  type SceneShape,
  type TerminalHold,
  ORB_SHAPE,
  ROWS,
  SCAN_DRAW_MS,
  SCAN_PERIOD,
  SCAN_SHAPE,
  VANISH_MS,
  assembleClip,
  clearCanvas,
  deleteImage,
  drawOrb,
  drawOrbStart,
  drawRelease,
  drawSweep,
  encodeClipFrameData,
  encodeClipStep,
  encodeFrame,
  encodeFrameDelta,
  fadeAway,
  fitsStrip,
  makeCanvas,
  orbEnd,
  orbPeriod,
  orbStartEnd,
  orbStartPeriod,
  releaseEnd,
  releasePeriod,
  settleDuration,
  stripColumns,
  toRgba,
} from './quit-scene.ts'
import type { TerminalModule } from '../core/terminal-module.ts'

export type QuitTerminal = Pick<
  TerminalModule,
  'getCapabilities' | 'getCellDimensions' | 'allocateImageId'
>

const FRAME_INTERVAL_MS = 1000 / 60
const CLIP_FRAMES_PER_TICK = 4
export const HOLD_MS = 80
const NOTHING: SceneShape = { dots: 0, branches: 0 }
const DEFAULT_COLUMNS = 80
const PROGRESS_ACTIVE = '\x1b]9;4;3\x07'
const PROGRESS_KEEPALIVE_FRAMES = 60
const BOTTOM_ROW = `\x1b[${ROWS - 1}B`
const RESERVE_ROWS = `${'\n'.repeat(ROWS)}\x1b[${ROWS}A`
const CLEAR_ROWS = `\x1b8${Array.from({ length: ROWS }, () => '\x1b[2K').join('\x1b[1B')}\x1b8\r`

const sleepUntil = (deadline: number): Effect.Effect<void> =>
  Effect.flatMap(Clock.currentTimeMillis, now =>
    Effect.sleep(Math.max(1, Math.ceil(deadline - now)))
  )

export const loadQuitGraphics = (
  live: boolean,
  columns: number | undefined,
  hold: TerminalHold,
  terminal: QuitTerminal | undefined
): Effect.Effect<QuitGraphics | undefined> =>
  Effect.sync(() => {
    if (!live || terminal?.getCapabilities().images !== 'kitty') return undefined
    const cell = terminal.getCellDimensions()
    const cellWidth = Math.round(cell.widthPx)
    const cellHeight = Math.round(cell.heightPx)
    if (!(cellWidth > 0 && cellHeight > 0)) return undefined
    return {
      cellWidth,
      cellHeight,
      columns: columns || DEFAULT_COLUMNS,
      allocateImageId: terminal.allocateImageId,
      hold,
    }
  })

export const stripFits = (
  graphics: QuitGraphics | undefined,
  shape: SceneShape,
  labelColumns: number
): graphics is QuitGraphics => graphics !== undefined && fitsStrip(graphics, shape, labelColumns)

interface Strip {
  readonly note: (text: string) => void
  readonly widthPx: (columns: number) => number
  readonly heightPx: number
  readonly rasterInto: (columns: number, draw: (canvas: Canvas) => void, target?: Buffer) => Buffer
  readonly clip: (
    columns: number,
    frames: readonly EncodedClipFrame[],
    frame: number,
    label: string
  ) => Effect.Effect<void>
  readonly frame: (
    columns: number,
    draw: (canvas: Canvas) => void,
    label: string
  ) => Effect.Effect<void>
  readonly leave: (
    columns: number,
    draw: (canvas: Canvas) => void,
    holdMs: number,
    label: string
  ) => Effect.Effect<void>
}

const openStrip = Effect.fnUntraced(function* (
  out: NodeJS.WritableStream,
  graphics: QuitGraphics
): Effect.fn.Return<Strip, never, Scope.Scope> {
  const heightPx = ROWS * graphics.cellHeight
  let previousId: number | undefined
  let opened = false
  let finished = false
  let scratchCanvas: Canvas | undefined
  let streamed:
    | {
        readonly id: number
        readonly columns: number
        rgba: Buffer
        scratch: Buffer
      }
    | undefined
  let held:
    | {
        readonly frames: readonly EncodedClipFrame[]
        readonly id: number
        shown: number
        label?: string
      }
    | undefined
  const close = Effect.sync(() => {
    if (finished) return
    finished = true
    if (!opened) return
    out.write(`${previousId === undefined ? '' : deleteImage(previousId)}${CLEAR_ROWS}\x1b[?25h`)
    graphics.hold.end()
  })
  yield* Effect.addFinalizer(() => close)
  const open = (): void => {
    if (opened) return
    opened = true
    graphics.hold.begin()
    out.write(`${RESERVE_ROWS}\x1b[?25l\x1b7`)
  }
  const beside = (columns: number, label: string): string => {
    const shown =
      columns + 2 + stripVTControlCharacters(label).length <= graphics.columns ? label : ''
    return `\x1b8${BOTTOM_ROW}\x1b[K${shown.length === 0 ? '' : `\x1b[${columns + 2}C${shown}`}\x1b8`
  }
  const canvasFor = (columns: number): Canvas => {
    const widthPx = columns * graphics.cellWidth
    if (scratchCanvas === undefined || scratchCanvas.width !== widthPx)
      scratchCanvas = makeCanvas(widthPx, heightPx)
    else clearCanvas(scratchCanvas)
    return scratchCanvas
  }
  const rasterInto: Strip['rasterInto'] = (columns, draw, target) => {
    const canvas = canvasFor(columns)
    draw(canvas)
    return toRgba(canvas, target)
  }
  const frame: Strip['frame'] = (columns, draw, label) =>
    Effect.sync(() => {
      if (finished) return
      open()
      held = undefined
      const widthPx = columns * graphics.cellWidth
      if (streamed !== undefined && streamed.columns === columns) {
        const next = rasterInto(columns, draw, streamed.scratch)
        out.write(
          encodeFrameDelta({
            previous: streamed.rgba,
            rgba: next,
            widthPx,
            heightPx,
            id: streamed.id,
            after: beside(columns, label),
          })
        )
        streamed.scratch = streamed.rgba
        streamed.rgba = next
        return
      }
      const id = graphics.allocateImageId()
      const rgba = rasterInto(columns, draw)
      out.write(
        encodeFrame({
          rgba,
          widthPx,
          heightPx,
          columns,
          id,
          ...(previousId === undefined ? {} : { previousId }),
          before: '\x1b8',
          after: beside(columns, label),
        })
      )
      previousId = id
      streamed = { id, columns, rgba, scratch: Buffer.allocUnsafe(rgba.length) }
    })
  const clip: Strip['clip'] = (columns, frames, shown, label) =>
    Effect.sync(() => {
      if (finished) return
      open()
      streamed = undefined
      if (held?.frames !== frames) {
        const id = graphics.allocateImageId()
        out.write(
          assembleClip({
            frames,
            widthPx: columns * graphics.cellWidth,
            heightPx,
            columns,
            id,
            ...(previousId === undefined ? {} : { previousId }),
            before: '\x1b8',
            after: '\x1b8',
          })
        )
        previousId = id
        held = { frames, id, shown: 1 }
      }
      const text = beside(columns, label)
      const step = encodeClipStep(
        held.id,
        held.shown === shown ? undefined : shown,
        held.label === text ? '' : text
      )
      if (step.length > 0) out.write(step)
      held.shown = shown
      held.label = text
    })
  const note: Strip['note'] = text => {
    if (finished || !opened) {
      out.write(`${text}\n`)
      return
    }
    out.write(
      `${previousId === undefined ? '' : deleteImage(previousId)}${CLEAR_ROWS}${text}\n${RESERVE_ROWS}\x1b7`
    )
    previousId = undefined
    streamed = undefined
    held = undefined
  }
  const leave: Strip['leave'] = Effect.fnUntraced(function* (columns, draw, holdMs, label) {
    if (opened) {
      yield* Effect.sleep(holdMs)
      const begun = yield* Clock.currentTimeMillis
      let nextTick = begun
      for (;;) {
        const now = yield* Clock.currentTimeMillis
        const elapsed = Math.min(now - begun, VANISH_MS)
        yield* frame(
          columns,
          canvas => {
            draw(canvas)
            fadeAway(canvas, elapsed)
          },
          label
        )
        if (elapsed >= VANISH_MS) break
        nextTick = Math.max(now, nextTick) + FRAME_INTERVAL_MS
        yield* sleepUntil(nextTick)
      }
    }
    yield* close
  })
  return {
    note,
    widthPx: columns => columns * graphics.cellWidth,
    heightPx,
    rasterInto,
    clip,
    frame,
    leave,
  }
})

interface Settled {
  readonly key: unknown
  readonly period: number
}

interface Loop extends Settled {
  readonly from: number
  readonly count: number
  readonly frames: EncodedClipFrame[]
  lastFrame: Buffer | undefined
  nextFrame: Buffer | undefined
}

const loopPlayer = (strip: Strip, columns: number) => {
  let loop: Loop | undefined
  const widthPx = strip.widthPx(columns)
  const frameBytes = widthPx * strip.heightPx * 4
  const held = (t: number, settled: Settled): Loop =>
    loop !== undefined && loop.key === settled.key && loop.period === settled.period
      ? loop
      : {
          ...settled,
          from: t,
          count: Math.max(1, Math.round(settled.period / FRAME_INTERVAL_MS)),
          frames: [],
          lastFrame: undefined,
          nextFrame: undefined,
        }
  return (
    t: number,
    settled: Settled | undefined,
    draw: (canvas: Canvas, at: number) => void,
    label: string
  ): Effect.Effect<void> => {
    loop = settled === undefined ? undefined : held(t, settled)
    if (loop === undefined) return strip.frame(columns, canvas => draw(canvas, t), label)
    const { from, period, count, frames } = loop
    for (let made = 0; frames.length < count && made < CLIP_FRAMES_PER_TICK; made += 1) {
      const index = frames.length
      const moment = from + (index * period) / count
      const target = loop.nextFrame ?? Buffer.allocUnsafe(frameBytes)
      const rgba = strip.rasterInto(columns, canvas => draw(canvas, moment), target)
      frames.push(encodeClipFrameData(loop.lastFrame, rgba, index, widthPx, strip.heightPx))
      if (index + 1 < count) {
        const recycled = loop.lastFrame
        loop.lastFrame = rgba
        loop.nextFrame = recycled
      } else {
        loop.lastFrame = undefined
        loop.nextFrame = undefined
      }
    }
    if (frames.length < count) return strip.frame(columns, canvas => draw(canvas, t), label)
    const turn = period === 0 ? 0 : ((t - from) % period) / period
    return strip.clip(columns, frames, (Math.floor(turn * count) % count) + 1, label)
  }
}
export interface SweepStrip {
  readonly settle: (shape: SceneShape, label: string) => Effect.Effect<void>
}

export const sweepStrip = Effect.fnUntraced(function* (
  out: NodeJS.WritableStream,
  graphics: QuitGraphics,
  delayMs: number,
  progress: (elapsedMs: number) => string
): Effect.fn.Return<SweepStrip, never, Scope.Scope> {
  const started = yield* Clock.currentTimeMillis
  const strip = yield* openStrip(out, graphics)
  const scanColumns = stripColumns(graphics, SCAN_SHAPE)
  const play = loopPlayer(strip, scanColumns)
  let origin: number | undefined
  const scan = yield* Effect.forkScoped(
    Effect.gen(function* () {
      yield* Effect.sleep(delayMs)
      const shown = yield* Clock.currentTimeMillis
      origin = shown
      let nextTick = shown
      for (let index = 0; ; index += 1) {
        const now = yield* Clock.currentTimeMillis
        const t = now - shown
        yield* play(
          t,
          t < SCAN_DRAW_MS ? undefined : { key: SCAN_SHAPE, period: SCAN_PERIOD },
          drawSweep,
          progress(now - started)
        )
        if (index % PROGRESS_KEEPALIVE_FRAMES === 0)
          yield* Effect.sync(() => {
            out.write(PROGRESS_ACTIVE)
          })
        nextTick = Math.max(now, nextTick) + FRAME_INTERVAL_MS
        yield* sleepUntil(nextTick)
      }
    }),
    { uninterruptible: false }
  )
  const animate = Effect.fnUntraced(function* (
    columns: number,
    duration: number,
    draw: (canvas: Canvas, at: number, t: number) => void,
    label: string
  ) {
    const begun = origin ?? (yield* Clock.currentTimeMillis)
    const at = (yield* Clock.currentTimeMillis) - begun
    let nextTick = begun + at
    for (;;) {
      const now = yield* Clock.currentTimeMillis
      const t = Math.min(now - begun, at + duration)
      yield* strip.frame(columns, canvas => draw(canvas, at, t), label)
      if (t >= at + duration) break
      nextTick = Math.max(now, nextTick) + FRAME_INTERVAL_MS
      yield* sleepUntil(nextTick)
    }
    return at
  })
  const settle = Effect.fnUntraced(function* (requested: SceneShape, label: string) {
    yield* Fiber.interrupt(scan)
    if (origin === undefined) return
    if (requested.dots + requested.branches === 0 || !fitsStrip(graphics, requested, 0)) {
      const at = (yield* Clock.currentTimeMillis) - origin
      yield* strip.leave(
        scanColumns,
        canvas => drawSweep(canvas, at, { shape: NOTHING, at }),
        0,
        label
      )
      return
    }
    const columns = Math.max(scanColumns, stripColumns(graphics, requested))
    const duration = settleDuration(requested)
    const draw = (canvas: Canvas, at: number, t: number) =>
      drawSweep(canvas, t, { shape: requested, at })
    const at = yield* animate(columns, duration, draw, label)
    yield* strip.leave(columns, canvas => draw(canvas, at, at + duration), HOLD_MS, label)
  })
  return { settle }
})

interface SceneStrip<S> {
  readonly update: (change: (scene: S, t: number) => S) => Effect.Effect<void>
  readonly note: (text: string) => void
  readonly finish: (summary: string, holdMs?: number) => Effect.Effect<void>
}

interface SceneStripOptions<S> {
  readonly out: NodeJS.WritableStream
  readonly graphics: QuitGraphics
  readonly shape: SceneShape
  readonly initial: S
  readonly draw: (canvas: Canvas, scene: S, t: number) => void
  readonly end: (scene: S) => number
  readonly label: (elapsedMs: number) => string
  readonly progress: boolean
  readonly period: (scene: S) => number | undefined
  readonly origin?: number
}

const sceneStrip = Effect.fnUntraced(function* <S>(
  options: SceneStripOptions<S>
): Effect.fn.Return<SceneStrip<S>, never, Scope.Scope> {
  const { out, graphics, draw, end, label, progress, period } = options
  const started = options.origin ?? (yield* Clock.currentTimeMillis)
  const strip = yield* openStrip(out, graphics)
  const columns = stripColumns(graphics, options.shape)
  let scene = options.initial
  let result: string | undefined
  const play = loopPlayer(strip, columns)
  const render = (t: number) => {
    const cycle = t < end(scene) ? undefined : period(scene)
    return play(
      t,
      cycle === undefined ? undefined : { key: scene, period: cycle },
      (canvas, at) => draw(canvas, scene, at),
      result ?? label(t)
    )
  }
  const loopFiber = yield* Effect.forkScoped(
    Effect.gen(function* () {
      let nextTick = yield* Clock.currentTimeMillis
      for (let index = 0; ; index += 1) {
        const now = yield* Clock.currentTimeMillis
        yield* render(now - started)
        if (progress && index % PROGRESS_KEEPALIVE_FRAMES === 0)
          yield* Effect.sync(() => {
            out.write(PROGRESS_ACTIVE)
          })
        nextTick = Math.max(now, nextTick) + FRAME_INTERVAL_MS
        yield* sleepUntil(nextTick)
      }
    }),
    { uninterruptible: false }
  )
  const update: SceneStrip<S>['update'] = change =>
    Effect.map(Clock.currentTimeMillis, now => {
      scene = change(scene, now - started)
    })
  const finish: SceneStrip<S>['finish'] = Effect.fnUntraced(function* (summary, holdMs = HOLD_MS) {
    result = summary
    let nextTick = yield* Clock.currentTimeMillis
    for (;;) {
      const now = yield* Clock.currentTimeMillis
      if (now - started >= end(scene)) break
      nextTick = Math.max(now, nextTick) + FRAME_INTERVAL_MS
      yield* sleepUntil(nextTick)
    }
    yield* Fiber.interrupt(loopFiber)
    const last = Math.max((yield* Clock.currentTimeMillis) - started, end(scene))
    yield* render(last)
    yield* strip.leave(columns, canvas => draw(canvas, scene, last), holdMs, summary)
  })
  return { update, note: strip.note, finish }
})

export interface ReleaseStrip {
  readonly begin: (index: number) => Effect.Effect<void>
  readonly end: (index: number, merged: boolean) => Effect.Effect<void>
  readonly finish: (label: string) => Effect.Effect<void>
}

export const releaseStrip = Effect.fnUntraced(function* (
  out: NodeJS.WritableStream,
  graphics: QuitGraphics,
  initial: Scene,
  label: (elapsedMs: number) => string
): Effect.fn.Return<ReleaseStrip, never, Scope.Scope> {
  const strip = yield* sceneStrip({
    out,
    graphics,
    shape: { dots: initial.dots, branches: initial.branches.length },
    initial,
    draw: drawRelease,
    end: releaseEnd,
    period: releasePeriod,
    label,
    progress: false,
  })
  const mark = (index: number, next: (t: number) => BranchState) =>
    strip.update((scene, t) => ({
      dots: scene.dots,
      branches: scene.branches.map((state, i) => (i === index ? next(t) : state)),
    }))
  return {
    begin: index => mark(index, since => ({ kind: 'active', since })),
    end: (index, merged) => mark(index, at => ({ kind: merged ? 'merged' : 'failed', at })),
    finish: strip.finish,
  }
})

export type OrbStrip = SceneStrip<OrbScene>

export const orbStrip = (
  out: NodeJS.WritableStream,
  graphics: QuitGraphics,
  spare: boolean,
  label: (elapsedMs: number) => string
): Effect.Effect<OrbStrip, never, Scope.Scope> =>
  sceneStrip<OrbScene>({
    out,
    graphics,
    shape: ORB_SHAPE,
    initial: { work: { kind: 'returning', since: 0 }, fate: { kind: 'present' }, spare },
    draw: drawOrb,
    end: orbEnd,
    period: orbPeriod,
    label,
    progress: true,
  })

export type OrbStartStrip = SceneStrip<OrbStartScene>

export const orbStartStrip = (
  out: NodeJS.WritableStream,
  graphics: QuitGraphics,
  scene: OrbStartScene,
  origin: number,
  label: (elapsedMs: number) => string
): Effect.Effect<OrbStartStrip, never, Scope.Scope> =>
  sceneStrip({
    out,
    graphics,
    shape: ORB_SHAPE,
    initial: scene,
    draw: drawOrbStart,
    end: orbStartEnd,
    label,
    progress: true,
    origin,
    period: orbStartPeriod,
  })
