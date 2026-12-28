const TRAILER_BLOCK_PATTERN =
  /\n*<(compaction-archive|read-files|modified-files)>[\s\S]*?<\/\1>\n*/g

export const stripCompactionTrailer = (text: string): string =>
  text.replace(TRAILER_BLOCK_PATTERN, '\n\n').trim()

export const formatCompactionArchive = (
  sessionFile: string | undefined,
  activeTools: readonly string[]
): string => {
  const trimmed = sessionFile?.trim()
  if (!trimmed) return ''
  if (activeTools.includes('bash')) {
    return `\n\n<compaction-archive>\nPre-compaction session log (JSONL, one JSON event per line; lines can exceed 100 KB): ${trimmed}\nOnly query this file if a needed detail is missing from the summary above. Avoid printing raw JSONL lines directly; use \`rg -n --max-columns 250\` or a short \`python3\` snippet to extract only matching text fields.\n</compaction-archive>`
  }
  if (activeTools.includes('grep')) {
    return `\n\n<compaction-archive>\nPre-compaction session log (JSONL, one JSON event per line; lines can exceed 100 KB): ${trimmed}\nOnly query this file if a needed detail is missing from the summary above. Use \`grep\` on this file to locate matching snippets rather than reading full raw lines.\n</compaction-archive>`
  }
  return ''
}
