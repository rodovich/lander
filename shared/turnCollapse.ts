import type { Item } from '../src/types'

// The subset of a ride item the collapse reads: whether it carries assistant
// prose (a flow `message`) and how much, whether it's a tool call (the
// separator that splits text sequences), which inference produced it, and
// whether it belongs to a subagent rather than the main thread. A
// ToolItem/MessageItem satisfies this structurally, so callers pass a ride's
// items straight through.
type CollapsibleItem = {
  kind: Item['kind']
  text?: string
  groupId?: string
  parentId?: string
}

// One agent turn's items split into its main thread and its subagents' items.
// A subagent item (parentId set) belongs to the spawning tool chip, which nests
// it, so it never opens a main-thread group nor feeds the collapse. The links
// go arbitrarily deep: a child's own children are keyed under its id in turn.
export function turnThreads(items: readonly { parentId?: string }[]): {
  mainIdxs: number[]
  childrenByParent: Map<string, number[]>
} {
  const mainIdxs: number[] = []
  const childrenByParent = new Map<string, number[]>()
  items.forEach((it, j) => {
    if (!it.parentId) return void mainIdxs.push(j)
    const sibs = childrenByParent.get(it.parentId)
    if (sibs) sibs.push(j)
    else childrenByParent.set(it.parentId, [j])
  })
  return { mainIdxs, childrenByParent }
}

// Notices sit at the foot of a turn rather than among its steps, so they never
// fold away with them.
export function splitNotices<T extends { kind: string }>(
  items: T[],
): { trace: Exclude<T, { kind: 'notice' }>[]; notices: Extract<T, { kind: 'notice' }>[] } {
  const isNotice = (it: T): it is Extract<T, { kind: 'notice' }> => it.kind === 'notice'
  return {
    trace: items.filter((it): it is Exclude<T, { kind: 'notice' }> => !isNotice(it)),
    notices: items.filter(isNotice),
  }
}

// A run of items that either stays visible or folds away together. The plan is
// an ordered partition of the trace, so a turn can carry several fold regions.
export type TurnCollapseSegment = {
  hidden: boolean
  indices: number[]
}

export type TurnCollapsePlan = {
  segments: TurnCollapseSegment[]
}

// A note that marks a point in the turn rather than a step of it, so it stands
// in its own group and never folds away.
const isMarker = (kind: string | undefined) => kind === 'context'

// Not every flow records which inference produced an item, so an item without
// a groupId is taken to continue whatever inference is beside it.
const sameInference = (a: string | undefined, b: string | undefined) =>
  !a || !b || a === b

export function groupInferences(
  items: readonly { groupId?: string; kind?: string }[],
  idxs: readonly number[],
): number[][] {
  const groups: number[][] = []
  let last: string | undefined
  let afterMarker = false
  for (const j of idxs) {
    const it = items[j]
    if (
      groups.length === 0 ||
      isMarker(it.kind) ||
      afterMarker ||
      !sameInference(last, it.groupId)
    )
      groups.push([])
    groups[groups.length - 1].push(j)
    afterMarker = isMarker(it.kind)
    if (it.groupId) last = it.groupId
  }
  return groups
}

// The label a fold shows in place of the stretch it hides, on screen and in
// every text rendering of the conversation.
export function foldSummary(
  items: readonly { kind: string; groupId?: string }[],
  idxs: readonly number[],
): string {
  const steps = groupInferences(items, idxs).length
  const tools = idxs.filter((j) => items[j].kind === 'tool').length
  return (
    `${steps} step${steps === 1 ? '' : 's'}` +
    (tools > 0 ? `, ${tools} tool${tools === 1 ? '' : 's'}` : '') +
    '…'
  )
}

const textLength = (item: CollapsibleItem) =>
  item.kind === 'message' ? (item.text?.length ?? 0) : 0

const isFoldable = (item: CollapsibleItem) =>
  item.kind !== 'message' || textLength(item) > 0

// Codex emits a message per paragraph, so adjacent same-inference flow
// messages belong to one answer; an agent woken by a background task's
// notification speaks again without calling a tool, so a change of inference
// splits sequences. Whether an unsettled turn folds at all is the caller's
// call.
export function planTurnCollapse(
  items: readonly CollapsibleItem[],
): TurnCollapsePlan {
  const indices = turnThreads(items).mainIdxs
  const n = indices.length
  const isText = (pos: number) => textLength(items[indices[pos]]) > 0

  // Maximal runs of consecutive text items, each a list of positions into
  // `indices`. A tool (or any non-text item) between two texts splits the run.
  const sequences: number[][] = []
  for (let pos = 0; pos < n; pos++) {
    if (!isText(pos)) continue
    if (
      pos > 0 &&
      isText(pos - 1) &&
      sameInference(items[indices[pos - 1]].groupId, items[indices[pos]].groupId)
    )
      sequences[sequences.length - 1].push(pos)
    else sequences.push([pos])
  }

  const all: TurnCollapsePlan = {
    segments: [{ hidden: false, indices: [...indices] }],
  }

  const visible = new Array<boolean>(n).fill(false)
  if (sequences.length > 0) {
    const seqLength = (seq: number[]) =>
      seq.reduce((sum, pos) => sum + textLength(items[indices[pos]]), 0)

    const firstToolUsePos = indices.findIndex((j) => items[j].kind === 'tool')

    // Keep the opening sequence only when it precedes the first tool call.
    const openingSeq =
      firstToolUsePos === -1 || sequences[0][0] < firstToolUsePos
        ? sequences[0]
        : null
    const longestSeq = sequences.reduce((best, seq) =>
      seqLength(seq) > seqLength(best) ? seq : best,
    )
    const lastSeq = sequences[sequences.length - 1]

    const mark = (seq: number[]) => seq.forEach((pos) => (visible[pos] = true))
    if (openingSeq) mark(openingSeq)
    mark(longestSeq)
    mark(lastSeq)
  }
  for (let pos = 0; pos < n; pos++)
    if (isMarker(items[indices[pos]].kind)) visible[pos] = true

  const segments: TurnCollapseSegment[] = []
  for (let pos = 0; pos < n; ) {
    const start = pos
    const wantHidden = !visible[pos]
    while (pos < n && !visible[pos] === wantHidden) pos++
    const run = indices.slice(start, pos)
    const hidden = wantHidden && run.some((j) => isFoldable(items[j]))
    const tail = segments[segments.length - 1]
    if (tail && tail.hidden === hidden) tail.indices.push(...run)
    else segments.push({ hidden, indices: run })
  }

  return segments.some((seg) => seg.hidden) ? { segments } : all
}
