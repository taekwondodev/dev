export type SemanticVersion = readonly [number, number, number]

export const parseVersion = (text: string): SemanticVersion | undefined => {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(text)
  if (match === null) return undefined
  const value = [Number(match[1]), Number(match[2]), Number(match[3])] as const
  return value.every(Number.isSafeInteger) ? value : undefined
}

export const compareVersion = (left: SemanticVersion, right: SemanticVersion): number =>
  left[0] - right[0] || left[1] - right[1] || left[2] - right[2]

export const walResetSafe = (text: string): boolean => {
  const version = parseVersion(text)
  if (version === undefined) return false
  if (version[0] > 3) return true
  if (version[0] < 3) return false
  return (
    version[1] > 51 ||
    (version[1] === 51 && version[2] >= 3) ||
    (version[1] === 50 && version[2] >= 7) ||
    (version[1] === 44 && version[2] >= 6)
  )
}
