import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { UsageExport } from './usage-export.ts'

const decodeExport = Schema.decodeUnknownEffect(Schema.fromJsonString(UsageExport))

export const percent = (share: number): string =>
  share > 0 && share < 0.0005 ? '<0.1%' : `${(share * 100).toFixed(1)}%`

export const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`

export const size = (bytes: number): string => {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export const orUnavailable = <A>(value: A | null, format: (value: A) => string): string =>
  value === null ? 'n/a' : format(value)

const isXmlCharacter = (character: string): boolean =>
  character === '\t' ||
  character === '\n' ||
  character === '\r' ||
  (character >= ' ' && character < '\uFFFE')

const escape = (text: string): string =>
  [...text]
    .filter(isXmlCharacter)
    .join('')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const DISPLAY = 'SF Pro Display, Helvetica Neue, sans-serif'
const TEXT = 'SF Pro Text, Helvetica Neue, sans-serif'
const PRIMARY = '#F5F5F5'
const SECONDARY = '#8E8E93'

const text = (
  x: number,
  y: number,
  content: string,
  options: {
    readonly fill: string
    readonly size: number
    readonly font?: string
    readonly anchor?: 'start' | 'middle' | 'end'
  }
): string =>
  `  <text x="${x}" y="${y}" text-anchor="${options.anchor ?? 'middle'}" fill="${options.fill}" font-family="${options.font ?? TEXT}" font-size="${options.size}">${escape(content)}</text>\n`

const dateRange = ({ sample: { firstDate, lastDate } }: UsageExport): string =>
  firstDate === lastDate ? firstDate : `${firstDate} to ${lastDate}`

const frame = (width: number, height: number, title: string, subtitle: string): string =>
  [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">\n`,
    `  <title>${escape(`${title}: ${subtitle}`)}</title>\n`,
    `  <rect width="${width}" height="${height}" rx="28" fill="#111111"/>\n`,
    text(width / 2, 48, title, { fill: PRIMARY, size: 20, font: DISPLAY }),
    text(width / 2, 74, subtitle, { fill: SECONDARY, size: 13 }),
  ].join('')

interface Tile {
  readonly label: string
  readonly value: string
  readonly caption: string
  readonly color: string
}

const TILE_WIDTH = 180
const TILE_GAP = 24
const TILE_MARGIN = 42
const BODY_TOP = 100

const renderUsage = (usage: UsageExport): string => {
  const { lead, operations, scripts } = usage
  const completedOps = operations.ok + operations.error
  const opPercent = (count: number): string =>
    completedOps === 0 ? 'n/a' : percent(count / completedOps)
  const tiles: readonly Tile[] = [
    {
      label: 'Cache-read share',
      value: orUnavailable(usage.usage.byRole.lead.cacheReadShare, percent),
      caption: 'lead prompt tokens',
      color: '#7DFFB3',
    },
    {
      label: 'Operation success',
      value: opPercent(operations.ok),
      caption:
        completedOps === 0 ? 'no completed ops' : `${opPercent(operations.error)} with error`,
      color: '#64D2FF',
    },
    {
      label: 'Children',
      value: orUnavailable(lead?.children.meanPerSession ?? null, mean => mean.toFixed(2)),
      caption: 'mean per lead session',
      color: '#FFD60A',
    },
    {
      label: 'Model latency',
      value: orUnavailable(lead?.latency.p50Ms ?? null, seconds),
      caption: 'p50 per lead request',
      color: '#FF9F0A',
    },
    {
      label: 'Ops per script',
      value: orUnavailable(scripts.meanOpsPerRecordedScript, mean => mean.toFixed(1)),
      caption:
        scripts.output.cutShare === null
          ? 'mean in codemode'
          : `${percent(scripts.output.cutShare)} output cut`,
      color: '#BF5AF2',
    },
  ]
  const width = TILE_MARGIN * 2 + tiles.length * TILE_WIDTH + (tiles.length - 1) * TILE_GAP
  const body = tiles
    .map((tile, index) => {
      const x = TILE_MARGIN + index * (TILE_WIDTH + TILE_GAP)
      const center = x + TILE_WIDTH / 2
      return [
        `  <rect x="${x}" y="${BODY_TOP}" width="${TILE_WIDTH}" height="160" rx="20" fill="#1C1C1E"/>\n`,
        text(center, BODY_TOP + 44, tile.label, { fill: SECONDARY, size: 13 }),
        text(center, BODY_TOP + 92, tile.value, { fill: tile.color, size: 28, font: DISPLAY }),
        text(center, BODY_TOP + 122, tile.caption, { fill: SECONDARY, size: 12 }),
      ].join('')
    })
    .join('')
  return `${frame(
    width,
    BODY_TOP + 200,
    'dev in real use',
    `${usage.sample.leadSessions} lead and ${usage.sample.childSessions} child sessions, ${dateRange(usage)}`
  )}${body}</svg>\n`
}

export const renderUsageChart = (exportJson: string): Effect.Effect<string, Schema.SchemaError> =>
  decodeExport(exportJson, { onExcessProperty: 'error' }).pipe(Effect.map(renderUsage))
