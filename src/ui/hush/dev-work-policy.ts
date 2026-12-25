import { isObject } from '../shared.ts'

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const ESC = String.fromCharCode(0x1b)

const failedAgents = (items: readonly unknown[]): string[] => {
  let out: string[] | undefined
  let seen: Set<string> | undefined
  for (const item of items) {
    if (
      !isObject(item) ||
      item.kind !== 'agent' ||
      item.status !== 'failed' ||
      typeof item.id !== 'string' ||
      !UUID_RE.test(item.id)
    ) {
      continue
    }
    if (out === undefined) {
      out = [item.id]
    } else if (out.length === 1) {
      if (out[0] !== item.id) out.push(item.id)
    } else {
      seen ??= new Set(out)
      if (!seen.has(item.id)) {
        seen.add(item.id)
        out.push(item.id)
      }
    }
  }
  return out ?? []
}

export const failedDevWorkAgents = (details: unknown): string[] => {
  if (!isObject(details)) return []
  switch (details.kind) {
    case 'run':
      return failedAgents([details.run])
    case 'inspection':
      return isObject(details.inspection) ? failedAgents([details.inspection.run]) : []
    case 'runs':
      return isObject(details.runs) && Array.isArray(details.runs.records)
        ? failedAgents(details.runs.records)
        : []
    default:
      return []
  }
}

export const failedDevWorkResultAgents = (details: unknown): string[] =>
  isObject(details) && Array.isArray(details.outcomes) ? failedAgents(details.outcomes) : []

export const hushAgentFailureNotice = (ids: readonly string[]): string =>
  ids.map(id => `${ESC}[31mAgent failed: ${id}. Use /hush to show details.${ESC}[39m`).join('\n')
