import type { ToolItem } from './types'

// Which detail a tool chip can reveal. The input counts when the server
// captured an untruncated copy, or when the raw input is multi-line — either way
// there's more to see than the one-line chip shows. A plain single-line input
// has nothing extra (older items predate inputFull; a codex command is the
// multi-line case there). A subagent spawner reveals the nested trace; an edit
// reveals its diff; everything else reveals its captured output (if any — a
// still-running call has none yet). The trace subsumes the call's result text
// (it ends with the subagent's final reply), and the diff wins over an Edit's
// noisy confirmation. The full input, when present, rides above whichever of
// these the chip has.
export function toolDetail(item: ToolItem, hasChildren: boolean) {
  const hasInput = !!item.inputFull || item.input.includes('\n')
  const hasDiff = !!item.edits && item.edits.length > 0
  const hasResult = !hasDiff && !hasChildren && !!item.output
  return {
    hasInput,
    hasDiff,
    hasChildren,
    hasResult,
    hasDetail: hasInput || hasDiff || hasChildren || hasResult,
  }
}
