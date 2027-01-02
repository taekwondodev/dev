import { performance } from 'node:perf_hooks'
import { deflateSync } from 'node:zlib'
import type { Component, TUI, TerminalColors } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import {
  BACKLIT_ACTORS,
  BACKLIT_PERIOD_S,
  type BacklitActor,
  backlitActorPositions,
  backlitSpriteWidth,
  paintBacklitActor,
  paintBacklitBackdrop,
} from './scene/backlit.ts'
import { Canvas, type Rect, type Rgb } from './scene/paint.ts'

export const HUSH_WORKING_SCENE_WIDGET_KEY = 'dev-hush-working-scene'
export const HUSH_WORKING_SCENE_ROWS = 4
const TICKS_PER_SECOND = 60
const FRAME_INTERVAL_MS = 1000 / TICKS_PER_SECOND
export const HUSH_WORKING_SCENE_TICK_MS = Math.round(FRAME_INTERVAL_MS)
export const HUSH_WORKING_SCENE_LOOP_TICKS = BACKLIT_PERIOD_S * TICKS_PER_SECOND
const TICKS_PER_POSE = TICKS_PER_SECOND / 12
const MAX_CATCHUP_TICKS = TICKS_PER_SECOND
const FRAME_STORAGE_BUDGET = 96 * 1024 * 1024

const ESC = String.fromCharCode(0x1b)
const KITTY_CHUNK = 4096
const SYNC_BEGIN = `${ESC}[?2026h`
const SYNC_END = `${ESC}[?2026l`
const DELETE_ALL_PLACEMENTS = `${ESC}_Ga=d,d=a,q=2${ESC}\\`
const DELETE_ALL_IMAGES = `${ESC}_Ga=d,d=A,q=2${ESC}\\`
const ERASE_DISPLAY = `${ESC}[2J`
const BACKGROUND_QUERY_MS = 300
const FALLBACK_BACKGROUND: Rgb = [0, 0, 0]

export interface HushWorkingSceneAnimation {
  render(width: number): string[]
  hasBackground(): boolean
  setBackground(reported: Rgb | undefined): boolean
  tick(steps?: number): string | undefined
  isActive(): boolean
  placements(): string
  forgetPlacements(): void
  forgetActors(): void
  hide(): string
  release(): string
  reset(): void
  ticks(): number
  backdropId(): number
}

interface Band {
  readonly width: number
  readonly widthPx: number
  readonly heightPx: number
  readonly pxPerPoint: number
  readonly cellPx: number
  readonly lines: string[]
}

interface CachedDelta {
  readonly rect: Rect
  readonly base64: string
}

interface Sprite {
  readonly actor: BacklitActor
  readonly id: number
  readonly canvas: Canvas
  readonly scratchRgba: Buffer
  readonly tControl: string
  readonly fPrefix: string
  readonly aPrefix: string
  readonly pPrefix: string
  readonly pSuffix: string
  readonly ticksPerPose: number
  readonly phaseOffset: number
  readonly frames: Map<number, number>
  readonly cachedFull: Map<number, string>
  readonly cachedDelta: Map<number, CachedDelta>
  shown: number | undefined
  lastColumn: number | undefined
  lastOffset: number | undefined
  lastPlacement: string
}

export const hushWorkingSceneSupported = (tui: TerminalModule): boolean =>
  tui.getCapabilities().images === 'kitty'

const kitty = (controls: string): string => `${ESC}_G${controls}${ESC}\\`

const kittyChunks = (controls: string, continuation: string, base64: string): string => {
  const len = base64.length
  if (len <= KITTY_CHUNK) {
    return `${ESC}_G${controls},f=32,o=z,q=2,m=0;${base64}${ESC}\\`
  }
  let sequence = ''
  for (let offset = 0; offset < len; offset += KITTY_CHUNK) {
    const more = offset + KITTY_CHUNK < len ? 1 : 0
    const head = offset === 0 ? `${controls},f=32,o=z,q=2,m=${more}` : `${continuation}m=${more}`
    sequence += `${ESC}_G${head};${base64.slice(offset, offset + KITTY_CHUNK)}${ESC}\\`
  }
  return sequence
}

const compressRGBA = (pixels: Buffer): string =>
  deflateSync(pixels, { level: 1 }).toString('base64')

const sharedTicksPerPose = (backdropBytes: number, canvases: readonly Canvas[]): number => {
  const perPoseBytes = canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0)
  const budget = Math.max(perPoseBytes, FRAME_STORAGE_BUDGET - backdropBytes)
  let ticks = TICKS_PER_POSE
  while (Math.ceil(HUSH_WORKING_SCENE_LOOP_TICKS / ticks) * perPoseBytes > budget) ticks *= 2
  return ticks
}

export const createHushWorkingSceneAnimation = (tui: TerminalModule): HushWorkingSceneAnimation => {
  const backdropImageId = tui.allocateImageId()
  const actorIds = BACKLIT_ACTORS.map(() => tui.allocateImageId())
  const hideCommands = [backdropImageId, ...actorIds]
    .map(id => kitty(`a=d,d=i,i=${id},q=2`))
    .join('')
  const releaseCommands = [backdropImageId, ...actorIds]
    .map(id => kitty(`a=d,d=I,i=${id},q=2`))
    .join('')
  const positionsScratch: Record<BacklitActor, number> = { 'wall-e': 0, eve: 0 }
  let ticks = 0
  let background: Rgb | undefined
  let band: Band | undefined
  let active = false
  let sprites: Sprite[] = []
  let spriteSizeKey = ''

  const renderBand = (width: number, bg: Rgb): Band => {
    const cell = tui.getCellDimensions()
    const pxPerPoint = cell.heightPx < 24 ? 2 : 1
    const widthPx = width * cell.widthPx * pxPerPoint
    const heightPx = HUSH_WORKING_SCENE_ROWS * cell.heightPx * pxPerPoint
    if (
      band !== undefined &&
      band.width === width &&
      band.widthPx === widthPx &&
      band.heightPx === heightPx
    )
      return band
    const backdrop = new Canvas(widthPx, heightPx)
    paintBacklitBackdrop(backdrop, bg)
    const rendered = tui.renderImage(
      backdrop.toPNG(1).toString('base64'),
      { widthPx, heightPx },
      {
        maxWidthCells: width,
        maxHeightCells: HUSH_WORKING_SCENE_ROWS,
        imageId: backdropImageId,
        moveCursor: false,
      }
    )
    const lines = [rendered?.sequence ?? '']
    for (let row = 1; row < HUSH_WORKING_SCENE_ROWS; row += 1) lines.push('')
    const nextSizeKey = `${widthPx}x${heightPx}`
    if (nextSizeKey !== spriteSizeKey || sprites.length === 0) {
      spriteSizeKey = nextSizeKey
      const canvases = BACKLIT_ACTORS.map(
        actor => new Canvas(backlitSpriteWidth(actor, heightPx), heightPx, true)
      )
      const poseTicks = sharedTicksPerPose(widthPx * heightPx * 4, canvases)
      sprites = BACKLIT_ACTORS.flatMap((actor, index) => {
        const canvas = canvases[index]
        const id = actorIds[index]
        if (canvas === undefined || id === undefined) return []
        return [
          {
            actor,
            id,
            canvas,
            scratchRgba: Buffer.allocUnsafe(canvas.width * canvas.height * 4),
            tControl: `a=t,i=${id},s=${canvas.width},v=${canvas.height}`,
            fPrefix: `a=f,i=${id},x=`,
            aPrefix: `${ESC}_Ga=a,i=${id},c=`,
            pPrefix: `${ESC}_Ga=p,i=${id},p=1,P=${backdropImageId},H=`,
            pSuffix: `,r=${HUSH_WORKING_SCENE_ROWS},z=${index + 1},C=1,q=2${ESC}\\`,
            ticksPerPose: poseTicks,
            phaseOffset: Math.floor((index * poseTicks) / BACKLIT_ACTORS.length),
            frames: new Map(),
            cachedFull: new Map(),
            cachedDelta: new Map(),
            shown: undefined,
            lastColumn: undefined,
            lastOffset: undefined,
            lastPlacement: '',
          },
        ]
      })
    } else {
      for (const sprite of sprites) {
        sprite.lastColumn = undefined
        sprite.lastOffset = undefined
        sprite.lastPlacement = ''
      }
    }
    return { width, widthPx, heightPx, pxPerPoint, cellPx: widthPx / width, lines }
  }

  return {
    ticks: () => ticks,
    backdropId: () => backdropImageId,
    hasBackground: () => background !== undefined,
    isActive: () => active && band !== undefined,

    tick(steps = 1): string | undefined {
      const on = band
      if (!active || on === undefined) return undefined
      ticks += steps > 1 ? steps : 1
      const tick = ticks % HUSH_WORKING_SCENE_LOOP_TICKS
      const positions = backlitActorPositions(
        tick / TICKS_PER_SECOND,
        on.widthPx,
        on.heightPx,
        positionsScratch
      )
      let uploads = ''
      let updates = ''
      const { cellPx, pxPerPoint } = on

      for (const sprite of sprites) {
        const { actor, canvas, frames, cachedFull, cachedDelta } = sprite
        const shifted = (tick + sprite.phaseOffset) % HUSH_WORKING_SCENE_LOOP_TICKS
        const pose = Math.floor(shifted / sprite.ticksPerPose)
        let frame = frames.get(pose)
        if (frame === undefined) {
          frame = frames.size + 1
          frames.set(pose, frame)
          const poseTime = (pose * sprite.ticksPerPose) / TICKS_PER_SECOND
          if (frame === 1) {
            let base64 = cachedFull.get(pose)
            if (base64 === undefined) {
              canvas.clear()
              paintBacklitActor(canvas, actor, poseTime, on.widthPx, on.heightPx)
              const whole = { x: 0, y: 0, width: canvas.width, height: canvas.height }
              base64 = compressRGBA(canvas.toRGBA(whole, sprite.scratchRgba))
              cachedFull.set(pose, base64)
            }
            uploads += kittyChunks(sprite.tControl, '', base64)
            sprite.shown = 1
            sprite.lastColumn = undefined
            sprite.lastOffset = undefined
          } else {
            let cached = cachedDelta.get(pose)
            if (cached === undefined) {
              canvas.clear()
              paintBacklitActor(canvas, actor, poseTime, on.widthPx, on.heightPx)
              const rect = canvas.coveredRect() ?? { x: 0, y: 0, width: 1, height: 1 }
              cached = { rect, base64: compressRGBA(canvas.toRGBA(rect, sprite.scratchRgba)) }
              cachedDelta.set(pose, cached)
            }
            const { rect, base64 } = cached
            uploads += kittyChunks(
              `${sprite.fPrefix}${rect.x},y=${rect.y},s=${rect.width},v=${rect.height}`,
              'a=f,',
              base64
            )
          }
        }
        if (sprite.shown !== frame) {
          updates += `${sprite.aPrefix}${frame},q=2${ESC}\\`
          sprite.shown = frame
        }
        const left = Math.round(positions[actor] - canvas.width * 0.5)
        const column = Math.floor(left / cellPx)
        const offset = Math.floor((left - column * cellPx) / pxPerPoint)
        if (column !== sprite.lastColumn || offset !== sprite.lastOffset) {
          const placement = `${sprite.pPrefix}${column},X=${offset}${sprite.pSuffix}`
          sprite.lastColumn = column
          sprite.lastOffset = offset
          sprite.lastPlacement = placement
          updates += placement
        }
      }
      if (!uploads && !updates) return undefined
      return updates ? `${uploads}${SYNC_BEGIN}${updates}${SYNC_END}` : uploads
    },

    placements(): string {
      if (!active || band === undefined) return ''
      let out = ''
      for (const sprite of sprites) {
        if (sprite.shown !== undefined && sprite.lastPlacement) out += sprite.lastPlacement
      }
      return out
    },

    forgetPlacements(): void {
      for (const sprite of sprites) {
        sprite.lastColumn = undefined
        sprite.lastOffset = undefined
      }
    },

    setBackground(reported: Rgb | undefined): boolean {
      const next = reported ?? background ?? FALLBACK_BACKGROUND
      if (
        background !== undefined &&
        background[0] === next[0] &&
        background[1] === next[1] &&
        background[2] === next[2]
      )
        return false
      background = next
      band = undefined
      return true
    },

    forgetActors(): void {
      for (const sprite of sprites) {
        sprite.frames.clear()
        sprite.shown = undefined
        sprite.lastColumn = undefined
        sprite.lastOffset = undefined
        sprite.lastPlacement = ''
      }
    },

    hide(): string {
      active = false
      for (const sprite of sprites) {
        sprite.lastColumn = undefined
        sprite.lastOffset = undefined
      }
      return hideCommands
    },

    release(): string {
      active = false
      band = undefined
      for (const sprite of sprites) {
        sprite.frames.clear()
        sprite.shown = undefined
        sprite.lastColumn = undefined
        sprite.lastOffset = undefined
        sprite.lastPlacement = ''
      }
      return releaseCommands
    },

    reset(): void {
      ticks = 0
    },

    render(width: number): string[] {
      if (width < 2 || !hushWorkingSceneSupported(tui)) {
        active = false
        return []
      }
      if (background === undefined) return Array.from({ length: HUSH_WORKING_SCENE_ROWS }, () => '')
      active = true
      band = renderBand(width, background)
      return band.lines
    },
  }
}

interface FullscreenUploadState {
  readonly uploadedKittyImages?: Map<number, unknown>
}

const containsBackdropId = (data: string, backdropId: number): boolean => {
  const needle = `i=${backdropId}`
  let cursor = 0
  for (;;) {
    const hit = data.indexOf(needle, cursor)
    if (hit === -1) return false
    const before = hit === 0 ? '' : data.charAt(hit - 1)
    const after = data.charAt(hit + needle.length)
    if ((hit === 0 || before === ',') && (after === ',' || after === ';' || after === ESC))
      return true
    cursor = hit + needle.length
  }
}

export const createHushWorkingSceneWidget = (
  tuiModule: TerminalModule,
  tui: TUI,
  animation: HushWorkingSceneAnimation = createHushWorkingSceneAnimation(tuiModule)
): Component & { dispose(): void } => {
  let disposed = false
  let { fullRedraws } = tui
  const viewport = tuiModule.isViewportTUI(tui)
  const backdropId = animation.backdropId()

  if (viewport) {
    const uploaded = (tui as unknown as FullscreenUploadState).uploadedKittyImages
    if (uploaded !== undefined && !uploaded.has(backdropId)) {
      animation.forgetActors()
    }
  }

  const { terminal } = tui
  const rawWrite = terminal.write
  const interceptedWrite = (data: string): void => {
    if (!disposed) {
      if (data.includes(DELETE_ALL_IMAGES) || data.includes(ERASE_DISPLAY)) {
        animation.forgetActors()
      } else if (data.includes(DELETE_ALL_PLACEMENTS)) {
        if (containsBackdropId(data, backdropId) && data.endsWith(SYNC_END)) {
          const restore = animation.placements()
          if (restore) {
            rawWrite.call(terminal, `${data.slice(0, -SYNC_END.length)}${restore}${SYNC_END}`)
            return
          }
        }
        animation.forgetPlacements()
      }
    }
    rawWrite.call(terminal, data)
  }
  terminal.write = interceptedWrite

  let timer: NodeJS.Timeout | undefined
  let clockOrigin = performance.now()
  let emittedSteps = 0

  const scheduleTick = (): void => {
    if (disposed) return
    const targetAt = clockOrigin + (emittedSteps + 1) * FRAME_INTERVAL_MS
    const delay = Math.max(1, Math.floor(targetAt - performance.now()))
    timer = setTimeout(() => {
      timer = undefined
      if (disposed) return
      const now = performance.now()
      if (tui.fullRedraws !== fullRedraws) {
        ;({ fullRedraws } = tui)
        if (viewport) {
          const uploaded = (tui as unknown as FullscreenUploadState).uploadedKittyImages
          if (uploaded === undefined || !uploaded.has(backdropId)) {
            animation.forgetActors()
          }
        } else {
          animation.forgetActors()
        }
      }
      if (!animation.isActive()) {
        clockOrigin = now
        emittedSteps = 0
        scheduleTick()
        return
      }
      const targetSteps = Math.floor((now - clockOrigin) / FRAME_INTERVAL_MS)
      let steps = targetSteps - emittedSteps
      if (steps <= 0) {
        steps = 1
        emittedSteps += 1
      } else if (steps > MAX_CATCHUP_TICKS) {
        clockOrigin = now
        emittedSteps = 0
        steps = 1
      } else {
        emittedSteps = targetSteps
      }
      const commands = animation.tick(steps)
      if (commands !== undefined) rawWrite.call(terminal, commands)
      scheduleTick()
    }, delay)
    timer.unref()
  }
  scheduleTick()

  const applyColors = ({ background }: TerminalColors): void => {
    if (disposed) return
    if (
      animation.setBackground(
        background === undefined ? undefined : [background.r, background.g, background.b]
      )
    )
      tui.requestRender()
  }
  const queryColors = (): void => {
    void tui
      .queryTerminalColors({ timeoutMs: BACKGROUND_QUERY_MS, onLateReply: applyColors })
      .then(applyColors)
  }
  if (!animation.hasBackground()) queryColors()
  const unsubscribeColorScheme = tui.onTerminalColorSchemeChange(() => {
    if (!disposed) queryColors()
  })

  return {
    render: width => (disposed ? [] : animation.render(width)),
    invalidate: () => {},
    dispose: () => {
      if (disposed) return
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      unsubscribeColorScheme?.()
      if (terminal.write === interceptedWrite) terminal.write = rawWrite
      rawWrite.call(terminal, viewport ? animation.hide() : animation.release())
    },
  }
}
