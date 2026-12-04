import { describe, expect, it } from 'vitest'
import { planTurnCollapse, groupInferences, foldSummary } from './turnCollapse'

// The collapse reads a ride's main-thread items: flow `message` items carry the
// prose it folds by, `tool` items are the separators between text sequences.
type TestItem = {
  kind: 'message' | 'tool' | 'event' | 'ask'
  text?: string
  groupId?: string
  parentId?: string
}

const text = (value: string, groupId?: string): TestItem => ({ kind: 'message', text: value, groupId })
const tool = (groupId?: string): TestItem => ({ kind: 'tool', groupId })

const plan = (items: TestItem[]) => planTurnCollapse(items)

describe('planTurnCollapse', () => {
  it('keeps context markers visible within collapsed activity and separates surrounding inference groups', () => {
    const items = [text('intro'), tool(), text('progress'), { kind: 'context' as const },
      tool(), text('more'), tool(), text('the longest final answer')]
    const segments = planTurnCollapse(items).segments
    expect(segments.filter((s) => !s.hidden).flatMap((s) => s.indices)).toContain(3)
    expect(segments.filter((s) => s.hidden).flatMap((s) => s.indices)).toEqual([1, 2, 4, 5, 6])
    expect(groupInferences([
      { kind: 'message', groupId: 'a' }, { kind: 'context' }, { kind: 'message', groupId: 'b' },
    ], [0, 1, 2])).toEqual([[0], [1], [2]])
    expect(foldSummary(items, [1, 2])).toBe('1 step, 1 tool…')
  })
  it('keeps opening text before tools and folds both middle and trailing tools', () => {
    const items = [
      text('intro'),
      tool(),
      text('progress update'),
      tool(),
      text('the longest final assistant message'),
      tool(),
    ]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: false, indices: [0] },
        { hidden: true, indices: [1, 2, 3] },
        { hidden: false, indices: [4] },
        { hidden: true, indices: [5] },
      ],
    })
  })

  it('groups adjacent flow messages into one sequence and folds the middle and the tail before the last', () => {
    const items = [
      text('opening paragraph one'),
      text('opening paragraph two — the longest concatenated sequence overall'),
      tool(),
      text('a progress note in the middle'),
      tool(),
      text('closing line'),
    ]

    // Items 0 and 1 form the opening sequence (also the longest); the middle
    // tool and the stray progress text fold; the last sequence stays open.
    expect(plan(items)).toEqual({
      segments: [
        { hidden: false, indices: [0, 1] },
        { hidden: true, indices: [2, 3, 4] },
        { hidden: false, indices: [5] },
      ],
    })
  })

  it('folds separately between the opening, longest, and last sequences', () => {
    const items = [
      text('intro'),
      tool(),
      text('the substantially longer longest assistant message here'),
      tool(),
      text('mid'),
      tool(),
      text('final'),
    ]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: false, indices: [0] },
        { hidden: true, indices: [1] },
        { hidden: false, indices: [2] },
        { hidden: true, indices: [3, 4, 5] },
        { hidden: false, indices: [6] },
      ],
    })
  })

  it('does not preserve a first message that follows tool calls', () => {
    const items = [
      tool(),
      text('short progress'),
      tool(),
      text('substantially longer final answer'),
    ]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: true, indices: [0, 1, 2] },
        { hidden: false, indices: [3] },
      ],
    })
  })

  it('shows an uninterrupted text-only trace in full', () => {
    const items = [
      text('intro'),
      text('middle progress'),
      text('the longest final assistant message'),
    ]

    // No tools split the run, so it is a single sequence — nothing to fold.
    expect(plan(items)).toEqual({
      segments: [{ hidden: false, indices: [0, 1, 2] }],
    })
  })

  it('splits adjacent messages from different inferences into separate sequences', () => {
    const items = [
      tool('g0'),
      text('Waiting on the reviewers.', 'g1'),
      text('One reviewer is back.', 'g2'),
      text('Still waiting on the last reviewer.', 'g3'),
      text('The review found two problems, both now fixed and committed.', 'g4'),
    ]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: true, indices: [0, 1, 2, 3] },
        { hidden: false, indices: [4] },
      ],
    })
  })

  it('keeps adjacent messages from one inference in one sequence', () => {
    const items = [
      tool(),
      text('progress', 'g1'),
      tool(),
      text('first paragraph of the answer', 'g2'),
      text('second paragraph', 'g2'),
    ]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: true, indices: [0, 1, 2] },
        { hidden: false, indices: [3, 4] },
      ],
    })
  })

  it('folds trailing tools after the last message', () => {
    const items = [text('long final answer'), tool()]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: false, indices: [0] },
        { hidden: true, indices: [1] },
      ],
    })
  })

  it('plans over the main thread, leaving subagent items out of every segment', () => {
    const items = [
      text('intro'),
      {
        ...text('nested subagent text that should not drive the main collapse'),
        parentId: 'agent-1',
      },
      tool(),
      text('final answer'),
    ]

    expect(plan(items)).toEqual({
      segments: [
        { hidden: false, indices: [0] },
        { hidden: true, indices: [2] },
        { hidden: false, indices: [3] },
      ],
    })
  })

  it('folds a trace without flow messages', () => {
    const items = [tool(), tool()]

    expect(plan(items)).toEqual({
      segments: [{ hidden: true, indices: [0, 1] }],
    })
  })

  it('does not fold empty messages with no tools', () => {
    expect(plan([text('')])).toEqual({
      segments: [{ hidden: false, indices: [0] }],
    })
    expect(plan([text('answer'), text('')])).toEqual({
      segments: [{ hidden: false, indices: [0, 1] }],
    })
  })
})
