import { describe, it, expect } from 'vitest'
import { applyUpdate, applyDone, type ApplyTask, type ApplyUpdate } from './apply'
import type { Step, Usage } from '../shared/stream'
import type { Item, MessageItem, ToolItem, Ride } from './tasks'

const AT = '2026-01-01T00:00:00.000Z'

// A minimal riding task with the opening user item and an open ride the run is
// streaming into (the state runTurn leaves before the first batch lands).
const task = (over: Partial<ApplyTask> = {}): ApplyTask => ({
  id: 'task-1',
  status: 'riding',
  title: 't',
  items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'do it' }],
  rides: [{ id: 'r1', startedAt: AT }],
  updatedAt: AT,
  runId: 'r1',
  runCursor: 0,
  ...over,
})

const step = (over: Partial<Step>): Step => ({
  kind: 'text',
  createdAt: AT,
  ...over,
})

const update = (over: Partial<ApplyUpdate>): ApplyUpdate => ({
  steps: [],
  usageChanged: false,
  cursor: 0,
  ...over,
})

const rideItems = (t: ApplyTask, rideId = 'r1') =>
  (t.items ?? []).filter((it) => it.rideId === rideId)

describe('applyUpdate', () => {
  it('records ordered context completions while keeping progress off the item log', () => {
    const t = task()
    const context = (phase: 'started' | 'completed' | 'idle'): Step => step({
      kind: 'context', context: { action: 'compaction', phase },
    })
    applyUpdate(t, update({ steps: [context('started'), context('started')], cursor: 1 }))
    expect(t.rides![0].compacting).toBe(true)
    expect(rideItems(t)).toEqual([])
    expect(t.runCursor).toBe(1)
    applyUpdate(t, update({ steps: [context('idle')], cursor: 2 }))
    expect(t.rides![0].compacting).toBeUndefined()
    applyUpdate(t, update({ steps: [step({ text: 'Before' }), context('completed'), step({ text: 'After' })] }))
    expect(rideItems(t).map((it) => it.kind)).toEqual(['message', 'context', 'message'])
    expect(rideItems(t)[1]).toMatchObject({ kind: 'context', action: 'compaction', rideId: 'r1', at: AT })
    expect(t.rides![0].compacting).toBeUndefined()
    applyUpdate(t, update({ steps: [context('started')] }))
    applyDone(t, { exitCode: 0, interrupted: true }, { at: AT, askId: 'ask-stop' })
    expect(t.rides![0].compacting).toBeUndefined()
    expect(rideItems(t).filter((it) => it.kind === 'context')).toHaveLength(1)
  })

  it('records a notice as its own item that the reply text never overwrites', () => {
    const t = task()
    applyUpdate(t, update({
      steps: [step({ kind: 'notice', text: 'A call was denied.' })],
      finalText: 'Reply',
    }))
    expect(rideItems(t).map((it) => [it.kind, 'text' in it ? it.text : undefined])).toEqual([
      ['notice', 'A call was denied.'],
      ['message', 'Reply'],
    ])
  })
  it('records a reprompt and its optional reason between the surrounding prose', () => {
    const t = task()
    applyUpdate(t, update({
      steps: [
        step({ text: 'Before' }),
        step({ kind: 'reprompt', text: 'Background work stopped.', recoveryReason: 'background-wait-limit' }),
        step({ kind: 'reprompt', text: 'Your call was refused.' }),
        step({ text: 'After' }),
      ],
    }))
    expect(rideItems(t).map((it) => [it.kind, 'text' in it ? it.text : undefined])).toEqual([
      ['message', 'Before'],
      ['reprompt', 'Background work stopped.'],
      ['reprompt', 'Your call was refused.'],
      ['message', 'After'],
    ])
    expect(rideItems(t)[1]).toHaveProperty('recoveryReason', 'background-wait-limit')
    expect(rideItems(t)[2]).not.toHaveProperty('recoveryReason')
  })
  it('appends a flow item for a text step to the open ride, creating no message array', () => {
    const t = task()
    applyUpdate(t, update({ steps: [step({ text: 'hi' })], cursor: 10 }))
    const flow = rideItems(t)[0] as MessageItem
    expect(flow).toMatchObject({ kind: 'message', role: 'flow', text: 'hi', rideId: 'r1' })
    // Begins the ride, so updatedAt jumps to the first item's `at` and cursor advances.
    expect(t.updatedAt).toBe(AT)
    expect(t.runCursor).toBe(10)

    // A second batch appends rather than replacing, and does not re-bump updatedAt.
    const before = t.updatedAt
    applyUpdate(t, update({ steps: [step({ text: 'more', createdAt: '2026-01-01T00:01:00.000Z' })], cursor: 20 }))
    expect(rideItems(t).map((i) => (i.kind === 'message' ? i.text : ''))).toEqual(['hi', 'more'])
    expect(t.updatedAt).toBe(before)
    expect(t.runCursor).toBe(20)
  })

  it('folds a tool_use + tool_result into one tool item by id', () => {
    const t = task()
    applyUpdate(
      t,
      update({
        steps: [
          step({ kind: 'tool_use', tool: 'Bash', input: 'ls', toolUseId: 'call_1', rule: 'Bash(ls)' }),
          step({ kind: 'tool_result', toolUseId: 'call_1', text: 'a\nb' }),
        ],
        cursor: 1,
      }),
    )
    const tools = rideItems(t).filter((i) => i.kind === 'tool') as ToolItem[]
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({
      id: 'call_1',
      name: 'Bash',
      input: 'ls',
      rule: 'Bash(ls)',
      output: 'a\nb',
      status: 'ok',
    })
  })

  it('folds a reused tool id only within the current ride', () => {
    const prior: ToolItem = {
      id: 'item_1',
      at: AT,
      rideId: 'r0',
      kind: 'tool',
      name: 'Bash',
      input: 'old command',
      output: 'old output',
      status: 'ok',
    }
    const t = task({
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'do it' },
        prior,
      ],
      rides: [
        { id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'r1', startedAt: AT },
      ],
    })

    applyUpdate(
      t,
      update({
        steps: [
          step({ kind: 'tool_use', tool: 'Bash', input: 'new command', toolUseId: 'item_1' }),
          step({ kind: 'tool_result', toolUseId: 'item_1', text: 'new output' }),
        ],
        cursor: 1,
      }),
    )

    expect(prior).toMatchObject({ output: 'old output', status: 'ok' })
    expect(rideItems(t, 'r1').filter((i) => i.kind === 'tool')).toEqual([
      expect.objectContaining({
        id: 'item_1',
        input: 'new command',
        output: 'new output',
        status: 'ok',
      }),
    ])
  })

  it('keeps a result-only reused id as an orphan in the current ride', () => {
    const prior: ToolItem = {
      id: 'item_2',
      at: AT,
      rideId: 'r0',
      kind: 'tool',
      name: 'Read',
      input: 'old input',
      output: 'old output',
      status: 'ok',
    }
    const t = task({
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'do it' },
        prior,
      ],
      rides: [
        { id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'r1', startedAt: AT },
      ],
    })

    applyUpdate(
      t,
      update({
        steps: [
          step({ kind: 'tool_result', toolUseId: 'item_2', text: 'failed', isError: true }),
        ],
        cursor: 1,
      }),
    )

    expect(prior).toMatchObject({ output: 'old output', status: 'ok' })
    expect(rideItems(t, 'r1').filter((i) => i.kind === 'tool')).toEqual([
      expect.objectContaining({
        id: 'item_2',
        output: 'failed',
        status: 'failed',
      }),
    ])
  })

  it('reconciles blocked tool calls via blockedIds across the whole ride', () => {
    const t = task()
    applyUpdate(
      t,
      update({
        steps: [
          step({ kind: 'tool_use', tool: 'Bash', toolUseId: 'call_1' }),
          step({ kind: 'tool_result', toolUseId: 'call_1' }),
          step({ kind: 'tool_use', tool: 'Read', toolUseId: 'call_2' }),
          step({ kind: 'tool_result', toolUseId: 'call_2' }),
        ],
        cursor: 1,
      }),
    )
    applyUpdate(t, update({ blockedIds: ['call_1'], cursor: 2 }))
    const byId = (id: string) =>
      rideItems(t).find((i) => i.kind === 'tool' && i.id === id) as ToolItem
    expect(byId('call_1').status).toBe('blocked')
    expect(byId('call_2').status).toBe('ok')
  })

  it('accumulates unknownBlocked onto the open ride', () => {
    const t = task()
    applyUpdate(t, update({ unknownBlocked: 1, cursor: 1 }))
    applyUpdate(t, update({ unknownBlocked: 2, cursor: 2 }))
    expect(t.rides?.[0]?.unknownBlocked).toBe(3)
  })

  it('updates the ride’s last flow item in place from finalText', () => {
    const t = task()
    applyUpdate(t, update({ steps: [step({ text: 'streamed' })], finalText: 'streamed', cursor: 1 }))
    applyUpdate(t, update({ finalText: 'streamed final', cursor: 2 }))
    const flow = rideItems(t).filter((i) => i.kind === 'message') as MessageItem[]
    expect(flow).toHaveLength(1)
    expect(flow[0].text).toBe('streamed final')
  })

  it('creates a flow item from finalText when the turn streamed no prose', () => {
    const t = task()
    applyUpdate(t, update({ finalText: 'answer', cursor: 1 }))
    const flow = rideItems(t).filter((i) => i.kind === 'message') as MessageItem[]
    expect(flow.map((f) => f.text)).toEqual(['answer'])
  })

  it('records model and effort without usage and preserves them on a usage update', () => {
    const t = task()
    const usage: Usage = { input: 1, output: 2, cacheRead: 3, cacheCreation: 4, model: 'sub-model' }
    const newer = '2026-01-01T01:00:00.000Z'
    t.updatedAt = newer
    applyUpdate(t, update({ drivingModel: 'main-model', reasoningEffort: 'high', cursor: 1 }))
    expect(t.rides![0]).toMatchObject({ model: 'main-model', effort: 'high' })
    expect(t.rides![0].usage).toBeUndefined()
    expect(rideItems(t)).toHaveLength(0)
    applyUpdate(t, update({ usage, usageChanged: true, cursor: 2 }))
    expect(t.rides![0]).toMatchObject({
      usage: { ...usage, model: 'main-model', effort: 'high' },
      model: 'main-model',
      effort: 'high',
    })
    expect(t.updatedAt).toBe(newer)
  })

  it('records the agent CLI version on the ride', () => {
    const t = task()
    applyUpdate(t, update({ finalText: 'answer', cliVersion: '1.4.6', cursor: 1 }))
    expect(t.rides![0].cliVersion).toBe('1.4.6')
  })

  it('advances the cursor even when nothing else changed', () => {
    const t = task()
    applyUpdate(t, update({ cursor: 99 }))
    expect(rideItems(t)).toHaveLength(0)
    expect(t.runCursor).toBe(99)
    expect(t.updatedAt).toBe(AT)
  })
})

describe('applyDone', () => {
  const done = (over: Partial<Parameters<typeof applyDone>[1]> = {}) => ({
    exitCode: 0,
    interrupted: false,
    stderr: '',
    ...over,
  })

  it('closes the ride done and lands the streamed reply cleanly', () => {
    const t = task()
    applyUpdate(t, update({ steps: [step({ text: 'hello' })], finalText: 'hello', cursor: 1 }))
    const at = '2026-01-01T00:05:00.000Z'
    applyDone(t, done(), { at, askId: 'ask-x-0' })
    expect(t.rides![0]).toMatchObject({ endedAt: at, outcome: 'done' })
    expect(t.status).toBe('riding')
    expect(t.retry).toBeUndefined()
    expect(t.items!.some((i) => i.kind === 'ask')).toBe(false)
    expect('runId' in t).toBe(false)
    expect('runCursor' in t).toBe(false)
  })

  it('wedges, stashes a retry, and raises the usage-limit ask with a reset time', () => {
    const t = task()
    const at = '2026-01-01T00:05:00.000Z'
    applyDone(
      t,
      done({ exitCode: 1, stderr: 'boom' }),
      { at, rateLimitResetsAt: '2026-01-01T01:00:00.000Z', askId: 'ask-x-0' },
    )
    // Error text is recorded as the ride's flow item; the ride closes error.
    const flow = rideItems(t).find((i) => i.kind === 'message') as MessageItem
    expect(flow.text).toBe('error running assistant: exited 1\nboom')
    expect(t.rides![0]).toMatchObject({ outcome: 'error', endedAt: at })
    expect(t.status).toBe('wedged')
    expect(t.retry).toEqual({
      committed: false,
      prompts: ['do it'],
      resetsAt: '2026-01-01T01:00:00.000Z',
    })
    expect(t.items!.some((i) => i.kind === 'event' && i.eventKind === 'wedged')).toBe(true)
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(ask).toMatchObject({ id: 'ask-x-0', origin: 'retry', blocking: 'task' })
    expect(ask.kind === 'ask' && ask.form.options.map((o) => o.id)).toEqual([
      'retry-now',
      'retry-at-reset',
    ])
  })

  it('offers no same-flow relaunch when the flow’s usage limit stopped the run', () => {
    const t = task()
    applyDone(t, done({ exitCode: 1 }), {
      at: AT,
      askId: 'ask-x-0',
      rateLimitResetsAt: '2026-01-01T01:00:00.000Z',
      otherFlows: ['codex'],
    })
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(
      ask.kind === 'ask' && ask.form.options.filter((o) => o.menu).map((o) => o.id),
    ).toEqual(['relaunch-retry:codex'])
  })

  it('offers to relaunch the retry in the task’s flow and in each other one', () => {
    const t = task()
    applyDone(t, done({ exitCode: 1 }), { at: AT, askId: 'ask-x-0', otherFlows: ['codex'] })
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(ask.kind === 'ask' && ask.form.options.filter((o) => o.menu)).toEqual([
      { id: 'relaunch-retry', label: 'Relaunch and retry', menu: true },
      { id: 'relaunch-retry:codex', label: 'Relaunch in Codex and retry', menu: true },
    ])
  })

  it('records the daemon-measured working time on the ride', () => {
    const t = task()
    applyDone(t, done({ durationMs: 92_000 }), {
      at: '2026-01-01T00:30:00.000Z',
      askId: 'ask-x-0',
    })
    // Stored as measured, not as `endedAt - startedAt` — the ride was open for
    // thirty minutes and the run worked for ninety-two seconds of it.
    expect(t.rides![0].durationMs).toBe(92_000)
  })

  it('leaves a ride untimed when the done carries no measurement', () => {
    const t = task()
    applyDone(t, done(), { at: AT, askId: 'ask-x-0' })
    // A pre-duration daemon, or a done the daemon synthesized before it ever
    // spawned a host. The ride closes with no time rather than a derived one.
    expect(t.rides![0]).not.toHaveProperty('durationMs')
  })

  it('records working time for an interrupted run too', () => {
    const t = task()
    applyDone(t, done({ exitCode: 137, interrupted: true, durationMs: 4_000 }), {
      at: AT,
      askId: 'ask-x-0',
    })
    expect(t.rides![0]).toMatchObject({ outcome: 'interrupted', durationMs: 4_000 })
  })

  it('marks committed true when a reply had begun (a tool ran)', () => {
    const t = task()
    applyUpdate(t, update({ steps: [step({ kind: 'tool_use', tool: 'Bash', toolUseId: 'c1' })], cursor: 1 }))
    applyDone(t, done({ exitCode: 1 }), { at: AT, askId: 'ask-x-0' })
    expect(t.status).toBe('wedged')
    expect(t.retry?.committed).toBe(true)
  })

  it('marks committed true when the flow reported it, though nothing streamed', () => {
    const t = task()
    applyUpdate(t, update({ steps: [], committed: true, cursor: 1 }))
    applyDone(t, done({ exitCode: 1 }), { at: AT, askId: 'ask-x-0' })
    expect(t.retry?.committed).toBe(true)
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(
      ask.kind === 'ask' && ask.form.options.filter((o) => !o.menu).map((o) => o.label),
    ).toEqual(['Try again'])
  })

  it('keeps an interrupted run unwedged, recording the stop, and closes it interrupted', () => {
    const t = task()
    applyDone(t, done({ exitCode: 137, interrupted: true }), { at: AT, askId: 'ask-x-0' })
    const flow = rideItems(t).find((i) => i.kind === 'message') as MessageItem
    expect(flow.text).toBe('_(interrupted)_')
    expect(t.status).toBe('riding')
    expect(t.retry).toBeUndefined()
    expect(t.rides![0]).toMatchObject({ outcome: 'interrupted' })
    expect(t.items!.some((i) => i.kind === 'ask')).toBe(false)
  })

  it('raises no ask when the agent had already wedged itself', () => {
    const t = task({ status: 'wedged' })
    applyDone(t, done({ exitCode: 1 }), { at: AT, askId: 'ask-x-0' })
    expect(t.retry).toBeUndefined()
    expect(t.items!.some((i) => i.kind === 'ask')).toBe(false)
  })

  it('relaunches instead of asking when the agent’s session could not be found', () => {
    const t = { ...task(), flowState: { sessionId: 'gone' } }
    const at = '2026-01-01T00:05:00.000Z'
    applyDone(
      t,
      done({ exitCode: 1, cause: 'session-lost', stderr: 'No conversation found with session ID: gone' }),
      { at, askId: 'ask-x-0' },
    )
    expect(t.status).toBe('riding')
    expect(t.items!.some((i) => i.kind === 'ask')).toBe(false)
    expect(t.flowState).toBeUndefined()
    expect(t.queued).toEqual([expect.stringContaining('lander view task-1 --messages all')])
    expect(t.items!.find((i) => i.kind === 'event')).toMatchObject({
      eventKind: 'relaunched',
      reason: "the agent's session could not be found",
    })
    expect(t.rides![0]).toMatchObject({ outcome: 'error', error: { cause: 'session-lost' } })
  })

  it('leaves a lost session to the agent’s own relaunch when one already sealed the run', () => {
    const t = task({ sealedRunId: 'r1', queued: ['the agent’s relaunch'] })
    applyDone(t, done({ exitCode: 1, cause: 'session-lost' }), { at: AT, askId: 'ask-x-0' })
    expect(t.queued).toEqual(['the agent’s relaunch'])
    expect(t.items!.some((i) => i.kind === 'event')).toBe(false)
  })

  it('names an idle kill in the retry ask and stashes the cause on the ride', () => {
    const t = task()
    // The turn had streamed (a flow message) — the old behavior dropped every
    // diagnostic in exactly this case.
    applyUpdate(t, update({ steps: [step({ text: 'surveying…' })], cursor: 1 }))
    applyDone(
      t,
      done({ exitCode: 1, cause: 'idle-timeout', idleMs: 10 * 60_000 }),
      { at: AT, askId: 'ask-x-0' },
    )
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(ask.kind === 'ask' && ask.prompt).toBe(
      'The assistant went silent for 10 minutes and was stopped.',
    )
    expect(t.rides![0].error).toEqual({
      exitCode: 1,
      cause: 'idle-timeout',
      idleMs: 10 * 60_000,
    })
  })

  it('names a host crash and a daemon shutdown in the retry ask', () => {
    for (const [cause, prompt] of [
      ['host-crash', 'The assistant process died without reporting a result.'],
      ['daemon-shutdown', 'The daemon shut down and stopped the run.'],
    ] as const) {
      const t = task()
      applyDone(t, done({ exitCode: 1, cause }), { at: AT, askId: 'ask-x-0' })
      const ask = t.items!.find((i) => i.kind === 'ask')!
      expect(ask.kind === 'ask' && ask.prompt).toBe(prompt)
      expect(t.rides![0].error).toEqual({ exitCode: 1, cause })
    }
  })

  it('names a natural failure by its error rather than stderr, and keeps both on the ride', () => {
    const t = task()
    // A tool ran, so the run had streamed output — the diagnostics must survive anyway.
    applyUpdate(t, update({ steps: [step({ kind: 'tool_use', tool: 'Bash', toolUseId: 'c1' })], cursor: 1 }))
    applyDone(
      t,
      done({
        exitCode: 1,
        stderr: '\nReading additional input from stdin. Close stdin to start the turn.\nWARNING: approvals\n',
        error: 'Your workspace is out of credits.',
      }),
      { at: AT, askId: 'ask-x-0' },
    )
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(ask.kind === 'ask' && ask.prompt).toBe(
      'The assistant run failed: Your workspace is out of credits.',
    )
    expect(t.rides![0].error).toEqual({
      exitCode: 1,
      message: 'Your workspace is out of credits.',
      stderr: 'Reading additional input from stdin. Close stdin to start the turn.\nWARNING: approvals',
    })
  })

  it('quotes no stderr line in the retry ask of a failure without an error', () => {
    const t = task()
    applyDone(t, done({ exitCode: 1, stderr: 'WARNING: approvals\nReconnecting... 2/5' }), {
      at: AT,
      askId: 'ask-x-0',
    })
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(ask.kind === 'ask' && ask.prompt).toBe('The assistant run failed.')
    expect(t.items).toContainEqual(
      expect.objectContaining({
        text: 'error running assistant: exited 1\nWARNING: approvals\nReconnecting... 2/5',
      }),
    )
  })

  it('keeps the usage-limit wording when a reset time is present', () => {
    const t = task()
    applyDone(
      t,
      done({ exitCode: 1, cause: 'host-crash' }),
      { at: AT, rateLimitResetsAt: '2026-01-01T01:00:00.000Z', askId: 'ask-x-0' },
    )
    const ask = t.items!.find((i) => i.kind === 'ask')!
    expect(ask.kind === 'ask' && ask.prompt).toBe('Usage limit reached.')
  })

  it('relays the agent’s own error, and offers a retry when usage resets, for a used-up flow', () => {
    const t = task()
    applyDone(
      t,
      done({
        exitCode: 1,
        error: 'Your workspace is out of credits.',
        usageFullUntil: '2026-01-01T05:00:00.000Z',
      }),
      { at: AT, askId: 'ask-x-0' },
    )
    const ask = t.items!.find((i) => i.kind === 'ask')!
    if (ask.kind !== 'ask') throw new Error('no ask')
    expect(ask.prompt).toBe('The assistant run failed: Your workspace is out of credits.')
    expect(ask.form.options.map((o) => [o.label, o.at])).toEqual([
      ['Resend', undefined],
      ['Retry when usage resets', '2026-01-01T05:00:00.000Z'],
      ['Relaunch and retry', undefined],
    ])
  })

  it('records no error detail on a clean or interrupted ride', () => {
    const t = task()
    applyDone(t, done(), { at: AT, askId: 'ask-x-0' })
    expect(t.rides![0].error).toBeUndefined()

    const t2 = task()
    applyDone(t2, done({ exitCode: 137, interrupted: true }), { at: AT, askId: 'ask-x-0' })
    expect(t2.rides![0].error).toBeUndefined()
  })
})

// A tool's result routinely arrives in a *later* batch than its use (the tool was
// still running when the previous batch was flushed). The result must fold onto the
// item the earlier batch created rather than minting a second one.
// The `ride-ended` half of the trigger funnel, at the site that produces almost
// all of them. What the outcome is decides both whether a fire is recorded and
// which principal it names.
describe('applyDone records the ride-ended fire', () => {
  const done = (t: ApplyTask, exitCode = 0, interrupted = false) =>
    applyDone(t, { exitCode, interrupted, stderr: '' }, { at: AT, askId: 'ask-0' })
  const fires = (t: ApplyTask) =>
    (t.pendingHooks ?? []).map((f) => `${f.trigger}/${f.by}`)

  it('records a clean turn as by=agent, naming the ride that closed', () => {
    const t = task()
    done(t)
    expect(fires(t)).toEqual(['ride-ended/agent'])
    expect(t.pendingHooks![0]).toMatchObject({ rideId: 'r1', outcome: 'done' })
  })

  // An assistant error is the platform's doing, not the agent's — and it is the
  // "wedged for mechanical reasons" case supervision was motivated by, so it
  // must produce a fire alongside the wedge.
  it('records a failed turn as by=system, alongside the wedge fire', () => {
    const t = task()
    done(t, 1)
    expect(fires(t)).toEqual(['wedged/system', 'ride-ended/system'])
  })

  // A deliberate stop by a human or a sibling. The interrupt already recorded
  // its own crossing with the right principal; supervising here would nudge the
  // task back to work and undo it.
  it('records nothing for a deliberate interrupt', () => {
    const t = task()
    done(t, 0, true)
    expect(fires(t)).toEqual([])
  })

  // A run that predates rides, or a late done for a ride another path already
  // closed. closeRide no-ops here, so the funnel must too — otherwise the fire
  // names a ride that ended for another reason at another time.
  it('records nothing when no ride was open', () => {
    const t = task({ rides: [{ id: 'r1', startedAt: AT, endedAt: AT, outcome: 'interrupted' }] })
    done(t)
    expect(fires(t)).toEqual([])
  })
})

// `--await` rides the same signal as the ride-ended fire, so the cases that
// decide the fire's principal decide whether the launcher is woken.
describe('applyDone arms the one-shot notify', () => {
  const done = (t: ApplyTask, exitCode = 0, interrupted = false) =>
    applyDone(t, { exitCode, interrupted, stderr: '' }, { at: AT, askId: 'ask-0' })

  it('arms on a clean turn, naming each waiter and the ride that closed', () => {
    const t = task({ notify: ['parent-1', 'sender-2'] })
    done(t)
    expect(t.pendingNotify).toEqual([
      { to: 'parent-1', at: AT, rideId: 'r1' },
      { to: 'sender-2', at: AT, rideId: 'r1' },
    ])
  })

  // A task armed before several waiters were possible stored the launcher's id
  // bare, and can still be on disk unfired.
  it('arms from a bare launcher id', () => {
    const t = task({ notify: 'parent-1' })
    done(t)
    expect(t.pendingNotify).toEqual([{ to: 'parent-1', at: AT, rideId: 'r1' }])
  })

  // The sweep holds delivery until the drain ends, so a later turn in the same
  // drain can fire while an earlier one's notification still waits.
  it('keeps an undelivered notification from an earlier turn', () => {
    const t = task({
      notify: ['sender-2'],
      pendingNotify: { to: 'parent-1', at: AT, rideId: 'r0' },
    })
    done(t)
    expect(t.pendingNotify).toEqual([
      { to: 'parent-1', at: AT, rideId: 'r0' },
      { to: 'sender-2', at: AT, rideId: 'r1' },
    ])
  })

  // One-shot: the arming is consumed here, not at delivery, so a child that
  // rides ten more times wakes its launcher exactly once.
  it('consumes the arming, so a second clean turn notifies nobody', () => {
    const t = task({ notify: ['parent-1'] })
    done(t)
    expect(t.notify).toBeUndefined()
    delete t.pendingNotify
    t.rides!.push({ id: 'r2', startedAt: AT })
    t.status = 'riding'
    done(t)
    expect(t.pendingNotify).toBeUndefined()
  })

  // An interrupt is a human or a sibling stopping the turn; an error is the
  // platform's. Neither produced a reply, so reporting one would be a lie — and
  // the arming must survive so the turn that DOES finish still notifies.
  it('does not arm on an interrupt, and keeps the arming for a later turn', () => {
    const t = task({ notify: ['parent-1'] })
    done(t, 0, true)
    expect(t.pendingNotify).toBeUndefined()
    expect(t.notify).toEqual(['parent-1'])
  })

  it('does not arm on an assistant error', () => {
    const t = task({ notify: ['parent-1'] })
    done(t, 1)
    expect(t.pendingNotify).toBeUndefined()
    expect(t.notify).toEqual(['parent-1'])
  })

  it('arms nothing on a task launched without the flag', () => {
    const t = task()
    done(t)
    expect(t.pendingNotify).toBeUndefined()
  })
})

describe('continuation across batches', () => {
  it('folds a later batch’s result onto an already-running tool item and finishes', () => {
    const t = task({
      runId: 'live',
      runCursor: 3,
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        { id: 'f0', at: AT, rideId: 'live', kind: 'message', role: 'flow', text: 'working' },
        {
          id: 'call_1',
          at: AT,
          rideId: 'live',
          kind: 'tool',
          name: 'Bash',
          input: 'ls',
          status: 'running',
        },
      ],
      rides: [{ id: 'live', startedAt: AT }],
    })
    // Sanity: an open ride keyed by runId, with a running tool item.
    expect(t.rides!.find((r: Ride) => r.id === 'live' && !r.endedAt)).toBeTruthy()
    const runningTool = (t.items as Item[]).find(
      (i) => i.kind === 'tool' && i.id === 'call_1',
    ) as ToolItem
    expect(runningTool.status).toBe('running')

    // The daemon streams the tool_result for that same call in the next batch.
    applyUpdate(
      t,
      update({
        steps: [{ kind: 'tool_result', toolUseId: 'call_1', text: 'done', createdAt: AT }],
        finalText: 'all set',
        cursor: 4,
      }),
    )
    // The result folded onto the converter's item — not a new one.
    expect((t.items as ToolItem[]).filter((i) => i.kind === 'tool')).toHaveLength(1)
    expect((t.items!.find((i) => i.kind === 'tool') as ToolItem).output).toBe('done')

    applyDone(t, { exitCode: 0, interrupted: false, stderr: '' }, { at: '2026-01-01T00:05:00.000Z', askId: 'ask-x-0' })
    expect(t.rides!.find((r: Ride) => r.id === 'live')!.outcome).toBe('done')
    expect('runId' in t).toBe(false)
  })
})
