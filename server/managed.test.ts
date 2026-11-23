import { describe, expect, it } from 'vitest'
import {
  REPLIES_MAX_CHARS,
  RESULTS_WAIT_MS,
  childResults,
  settled,
  unsettledChildren,
  wakeDue,
  type Family,
  type FamilyTask,
} from './managed'

const AT = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()

let seq = 0
type RideSpec = { from?: object | null; text?: string; open?: boolean; outcome?: string }

function task(id: string, rides: RideSpec[] = [], over: Partial<FamilyTask> = {}): FamilyTask {
  const items: FamilyTask['items'] = []
  const built = rides.map((r) => {
    const rideId = `r${++seq}`
    const at = AT(seq)
    if (r.from !== undefined)
      items.push({
        id: `u${seq}`,
        at,
        kind: 'message',
        role: 'user',
        text: 'go',
        deliveredIn: rideId,
        ...(r.from ? { from: r.from } : {}),
      } as never)
    if (r.text)
      items.push({ id: `f${seq}`, at, rideId, kind: 'message', role: 'flow', text: r.text } as never)
    return {
      id: rideId,
      startedAt: at,
      ...(r.open ? {} : { endedAt: at, outcome: r.outcome ?? 'done' }),
    }
  })
  return { id, status: 'riding', rides: built as never, items, ...over }
}

const endOf = (t: FamilyTask) => Date.parse(t.rides!.at(-1)!.endedAt!)

const fromParent = { task: 'P', via: 'launch' }
const fromSibling = { task: 'B', via: 'send' }

function family(tasks: FamilyTask[], edges: Record<string, string[]>, over: Partial<Family> = {}): Family {
  return {
    tasks: new Map(tasks.map((t) => [t.id, t])),
    childrenOf: (id) => edges[id] ?? [],
    driving: () => false,
    awaitingAnswer: new Set(),
    ...over,
  }
}

describe('childResults', () => {
  const results = (parent: FamilyTask, children: FamilyTask[]) =>
    childResults(parent.id, family([parent, ...children], { [parent.id]: children.map((c) => c.id) }))

  it('includes rides the parent started plus the last, each labelled with what started it', () => {
    const a = task('A', [{ from: fromParent, text: 'joke' }, { from: fromSibling, text: 'iguana' }], {
      title: 'Tell a joke',
    })
    const r = results(task('P'), [a])!
    expect(r.text).toContain('From A (Tell a joke), now paced.\nIts reply to your message:\njoke')
    expect(r.text).toContain('Its reply to a message from B:\niguana')
  })

  it("labels a reply to the user's message", () => {
    const a = task('A', [{ from: fromParent, text: 'joke' }, { from: null, text: 'for you' }])
    expect(results(task('P'), [a])!.text).toContain("Its reply to the user's message:\nfor you")
  })

  it('notes rides left out between them', () => {
    const a = task('A', [
      { from: fromParent, text: 'joke' },
      { from: fromSibling, text: 'skipped' },
      { from: fromSibling, text: 'last' },
    ])
    const r = results(task('P'), [a])!
    expect(r.text).not.toContain('skipped')
    expect(r.text).toContain('1 other turn not shown')
  })

  it('leaves out rides the parent has seen, and records what it delivers', () => {
    const a = task('A', [{ from: fromParent, text: 'old' }, { from: fromParent, text: 'new' }])
    const parent = task('P', [], { childrenSeen: { A: a.rides![0].endedAt! } })
    const r = results(parent, [a])!
    expect(r.text).not.toContain('old')
    expect(r.seen).toEqual({ A: a.rides![1].endedAt })
    expect(results(task('P', [], { childrenSeen: r.seen }), [a])).toBeUndefined()
  })

  it('names a ride that ended without a reply', () => {
    const a = task('A', [{ from: fromParent, outcome: 'error' }])
    expect(results(task('P'), [a])!.text).toContain('ended without a reply: error')
  })

  it('marks a partial reply from a ride that was cut short', () => {
    const a = task('A', [{ from: fromParent, text: 'Let me start by', outcome: 'interrupted' }])
    expect(results(task('P'), [a])!.text).toContain('cut short: interrupted')
  })

  it('names a wedged child as wedged', () => {
    const a = task('A', [{ from: fromParent, text: 'stuck' }], { status: 'wedged' })
    expect(results(task('P'), [a])!.text).toContain('From A, now wedged.')
  })

  it('counts unread messages in place of replies too long to include', () => {
    const long = 'x'.repeat(REPLIES_MAX_CHARS)
    const a = task('A', [
      { from: fromParent, text: 'seen' },
      { from: null, text: 'by the user' },
      { from: fromParent, text: long },
    ])
    const b = task('B', [{ from: fromParent, text: 'short' }], { title: 'Short one' })
    const parent = task('P', [], { childrenSeen: { A: a.rides![0].endedAt! } })
    const r = results(parent, [a, b])!
    expect(r.text).not.toContain(long)
    expect(r.text).toContain('lander view <id> --messages <N>')
    expect(r.text).toMatch(/^A, now paced: 4 messages, [\d,]+ characters$/m)
    expect(r.text).toMatch(/^B \(Short one\), now paced: 1 message, 5 characters$/m)
    expect(r.seen).toEqual({ A: a.rides![2].endedAt, B: b.rides![0].endedAt })
  })

  it('names the children still working, after the results, however long they are', () => {
    const a = task('A', [{ from: fromParent, text: 'done' }])
    const w = task('W', [{ from: fromParent, open: true }], { title: 'Slow one' })
    const tail = '\n\nStill working: W (Slow one). Lander will wake you with their results.'
    expect(results(task('P'), [a, w])!.text.endsWith(tail)).toBe(true)
    const long = task('L', [{ from: fromParent, text: 'x'.repeat(REPLIES_MAX_CHARS) }])
    expect(results(task('P'), [long, w])!.text.endsWith(tail)).toBe(true)
    expect(results(task('P'), [a])!.text).not.toContain('Still working')
  })

  it('leaves out a ride still running', () => {
    expect(results(task('P'), [task('A', [{ from: fromParent, open: true }])])).toBeUndefined()
  })
})

describe('wakeDue', () => {
  const done = () => task('A', [{ from: fromParent, text: 'done' }])
  const riding = () => task('B', [{ from: fromParent, open: true }])

  it('wakes an idle parent once its children have settled', () => {
    const a = done()
    expect(wakeDue('P', family([task('P'), a], { P: ['A'] }), endOf(a))).toBe(true)
  })

  it('waits for a child still riding', () => {
    const a = done()
    expect(wakeDue('P', family([task('P'), a, riding()], { P: ['A', 'B'] }), endOf(a))).toBe(false)
  })

  it('stops waiting for a child still riding once a settled child has waited long enough', () => {
    const a = done()
    const f = family([task('P'), a, riding()], { P: ['A', 'B'] })
    expect(wakeDue('P', f, endOf(a) + RESULTS_WAIT_MS - 1)).toBe(false)
    expect(wakeDue('P', f, endOf(a) + RESULTS_WAIT_MS)).toBe(true)
  })

  it('times a child from its last unread ride, not its first', () => {
    const a = task('A', [{ from: fromParent, text: 'first' }, { from: fromSibling, text: 'again' }])
    const f = family([task('P'), a, riding()], { P: ['A', 'B'] })
    expect(wakeDue('P', f, Date.parse(a.rides![0].endedAt!) + RESULTS_WAIT_MS)).toBe(false)
    expect(wakeDue('P', f, endOf(a) + RESULTS_WAIT_MS)).toBe(true)
  })

  it('does not wake for a child whose own child is still riding', () => {
    const a = done()
    const g = task('G', [{ from: { task: 'A', via: 'launch' }, open: true }])
    const f = family([task('P'), a, g, riding()], { P: ['A', 'B'], A: ['G'] })
    expect(wakeDue('P', f, endOf(a) + RESULTS_WAIT_MS)).toBe(false)
  })

  it('does not wake for a ride only the user started', () => {
    const a = task('A', [{ from: null, text: 'for the user' }])
    expect(wakeDue('P', family([task('P'), a], { P: ['A'] }), endOf(a))).toBe(false)
  })

  it('treats a resumed ride as started by whoever started the ride before it', () => {
    const resumed = { from: { lander: 'restart' }, text: 'resumed' }
    const seenFirst = (a: FamilyTask) => task('P', [], { childrenSeen: { A: a.rides![0].endedAt! } })
    const forParent = task('A', [{ from: fromParent, text: 'first' }, resumed])
    expect(wakeDue('P', family([seenFirst(forParent), forParent], { P: ['A'] }), endOf(forParent))).toBe(true)
    const forUser = task('A', [{ from: null, text: 'first' }, resumed])
    expect(wakeDue('P', family([seenFirst(forUser), forUser], { P: ['A'] }), endOf(forUser))).toBe(false)
  })

  it.each(['wedged', 'landed'])('leaves a %s parent alone', (status) => {
    const a = done()
    expect(wakeDue('P', family([task('P', [], { status }), a], { P: ['A'] }), endOf(a))).toBe(false)
  })

  it('leaves a parent mid-turn alone', () => {
    const a = done()
    expect(
      wakeDue('P', family([task('P'), a], { P: ['A'] }, { driving: (id) => id === 'P' }), endOf(a)),
    ).toBe(false)
  })

  it('leaves children the parent is waiting to see land out of the barrier', () => {
    const a = done()
    const f = family([task('P', [], { waitingFor: ['B'] }), a, riding()], { P: ['A', 'B'] })
    expect(wakeDue('P', f, endOf(a))).toBe(true)
  })

  it('stops once everything is seen', () => {
    const a = done()
    const f = family([task('P', [], { childrenSeen: { A: a.rides![0].endedAt! } }), a], { P: ['A'] })
    expect(wakeDue('P', f, endOf(a) + RESULTS_WAIT_MS)).toBe(false)
  })
})

describe('settled', () => {
  const quiet = (over: Partial<FamilyTask> = {}) => task('A', [{ from: fromParent, text: 'done' }], over)

  it('is true of an idle child, and of a wedged one', () => {
    expect(settled('A', family([quiet()], {}))).toBe(true)
    expect(settled('A', family([quiet({ status: 'wedged' })], {}))).toBe(true)
  })

  it('is false with a message about to run', () => {
    expect(settled('A', family([quiet({ queued: ['next'] })], {}))).toBe(false)
  })

  it('is true of a deferred launch that has not started', () => {
    const deferred = task('A', [], { queued: ['opening'], scheduledFor: AT(99) })
    expect(settled('A', family([deferred], {}))).toBe(true)
  })

  it('is true of a deferred launch landed before it started', () => {
    expect(settled('A', family([task('A', [], { status: 'landed', queued: ['opening'] })], {}))).toBe(true)
  })

  it('is false with a wake still to deliver, or while awaiting an answer', () => {
    expect(settled('A', family([quiet({ pendingNotify: [{ to: 'B' }] })], {}))).toBe(false)
    expect(settled('A', family([quiet()], {}, { awaitingAnswer: new Set(['A']) }))).toBe(false)
  })

  it('is false while a grandchild runs, and until its result reaches the child', () => {
    const running = task('G', [{ from: { task: 'A', via: 'launch' }, open: true }])
    expect(settled('A', family([quiet(), running], { A: ['G'] }))).toBe(false)
    const finished = task('G', [{ from: { task: 'A', via: 'launch' }, text: 'ported' }])
    expect(settled('A', family([quiet(), finished], { A: ['G'] }))).toBe(false)
    const seen = quiet({ childrenSeen: { G: finished.rides![0].endedAt! } })
    expect(settled('A', family([seen, finished], { A: ['G'] }))).toBe(true)
  })
})

describe('unsettledChildren', () => {
  it('names the children still working or with results not yet read', () => {
    const working = task('W', [{ from: fromParent, open: true }])
    const unread = task('U', [{ from: fromParent, text: 'done' }])
    const read = task('R', [{ from: fromParent, text: 'done' }])
    const parent = task('P', [], { childrenSeen: { R: read.rides![0].endedAt! } })
    expect(
      unsettledChildren('P', family([parent, working, unread, read], { P: ['W', 'U', 'R'] })),
    ).toEqual(['W', 'U'])
  })

  it('does not hold a parent on a landed child, whatever that child left unread', () => {
    const child = task('C', [{ from: fromParent, text: 'done' }], { status: 'landed' })
    const grandchild = task('G', [{ from: { task: 'C', via: 'launch' }, text: 'ported' }])
    const parent = task('P', [], { childrenSeen: { C: child.rides![0].endedAt! } })
    expect(
      unsettledChildren('P', family([parent, child, grandchild], { P: ['C'], C: ['G'] })),
    ).toEqual([])
  })

  it('holds a parent on a landed child while that child’s own child still runs', () => {
    const child = task('C', [{ from: fromParent, text: 'done' }], { status: 'landed' })
    const grandchild = task('G', [{ from: { task: 'C', via: 'launch' }, open: true }])
    const parent = task('P', [], { childrenSeen: { C: child.rides![0].endedAt! } })
    expect(
      unsettledChildren('P', family([parent, child, grandchild], { P: ['C'], C: ['G'] })),
    ).toEqual(['C'])
  })
})
