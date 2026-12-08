import { describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  tmpdir: () => '/tmp',
}))
import { makeFlow as makeClaudeFlow } from './claude'
import { makeFlow as makeCodexFlow } from './codex'
import { CLAUDE_GOLDENS, resumedSubagents } from './claude.goldens'
import { CODEX_GOLDENS } from './codex.goldens'
import type { HostEvent } from '../host-protocol'
import type { Item } from '../../server/tasks'
import { applyEvents } from './testTask'
import { driveFlow, FIXED_NOW, goldenInput, type Golden } from './testCtx'

const TASK_PROMPT = 'Task prompt.'
const LANDER_BIN = '/repo/bin/lander'
// A stub snapshot, so the compare depends on neither the host's git tree nor the
// clock. Both paths get the same one.
const GIT_STUB = () => 'GIT-SNAPSHOT-STUB'
const MINTED = 'minted-session-id'

const NO_PROJECT_DOC = () => undefined

function claudeFlow() {
  return makeClaudeFlow({
    landerBin: LANDER_BIN,
    taskPromptTemplate: TASK_PROMPT,
    gitContext: GIT_STUB,
    mint: () => MINTED,
    readProjectDoc: NO_PROJECT_DOC,
  })
}

// A stub git-common-dir probe, so codex's permission profile doesn't depend on
// the host's repo layout.
const GIT_DIRS_STUB = () => ['/repo/.git']

function codexFlow() {
  return makeCodexFlow({
    taskPromptTemplate: TASK_PROMPT,
    resolveGitDirs: GIT_DIRS_STUB,
    readProjectDoc: NO_PROJECT_DOC,
  })
}

const updatesOf = (events: HostEvent[]) =>
  events.filter(
    (e): e is Extract<HostEvent, { kind: 'update' }> => e.kind === 'update',
  )

const launchOf = (spawns: { command: string; args: string[]; cwd?: string; envDelta: Record<string, string> }[]) =>
  spawns.map((s) => ({
    command: s.command,
    args: s.args,
    cwd: s.cwd,
    envDelta: s.envDelta,
  }))

const doneOf = (events: HostEvent[]) => events.find((e) => e.kind === 'done')

// Captured from the production flows before removing the adapter executor.
// Keep the launch, wire updates, folded task, and outcome independently visible.
for (const [label, goldens, flow] of [
  ['claude', CLAUDE_GOLDENS, claudeFlow()],
  ['codex', CODEX_GOLDENS, codexFlow()],
] as const) {
  describe(`${label} transcript regressions`, () => {
    for (const g of goldens) {
      it(g.name, async () => {
        const result = await driveFlow(g, flow)
        expect({
          task: applyEvents(goldenInput(g).start, result.events),
          updates: updatesOf(result.events),
          launch: launchOf(result.spawns),
          done: doneOf(result.events),
        }).toMatchSnapshot()
      })
    }
  })
}

describe('a resumed session the CLI no longer has', () => {
  it('is reported lost by claude', async () => {
    const error = 'No conversation found with session ID: sess-gone'
    const g: Golden = {
      name: 'claude resume of a missing session',
      chunks: [[JSON.stringify({
        type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, errors: [error],
      })]],
      exitCode: 1,
      stderrChunks: [`${error}\n`],
      start: { flowState: { sessionId: 'sess-gone' } },
    }
    const flow = await driveFlow(g, claudeFlow())
    expect(doneOf(flow.events)).toEqual({ kind: 'done', exitCode: 1, stderr: error, cause: 'session-lost' })
  })

  it('is reported lost by codex', async () => {
    const error = 'Error: thread/resume: thread/resume failed: no rollout found for thread id thread-gone (code -32600)'
    const g: Golden = {
      name: 'codex resume of a missing thread',
      chunks: [],
      exitCode: 1,
      stderrChunks: [`${error}\n`],
      start: { flowState: { sessionId: 'thread-gone' } },
    }
    const flow = await driveFlow(g, codexFlow())
    expect(doneOf(flow.events)).toEqual({ kind: 'done', exitCode: 1, stderr: error, cause: 'session-lost' })
  })
})

describe('claude thread identity', () => {
  it('resumes a legacy top-level session rather than minting a fresh one', async () => {
    // The bug this exists to catch is silent: the flow would mint, the
    // conversation would restart with no error anywhere, and the correct id
    // would have ridden in unused on the wire.
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'legacy top-level session resumes without minting',
    )!
    const flow = await driveFlow(g, claudeFlow())
    const args = flow.spawns[0].args
    expect(args.slice(0, 2)).toEqual(['--resume', 'sess-legacy-only'])
    expect(args).not.toContain('--session-id')
    expect(args).not.toContain(MINTED)
  })

  it('lands a second ride’s state write above the server’s dedupe guard', async () => {
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'second ride seeded with a nonzero flowStateRev',
    )!
    const flow = await driveFlow(g, claudeFlow())
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
      flowStateRev?: number
    }
    // Seeded at 6; a producer restarting at 1 would have every batch dropped.
    expect(task.flowStateRev).toBeGreaterThan(6)
    expect(task.flowState?.sessionId).toBe(MINTED)
    // The pre-existing state survives the write rather than being replaced.
    expect(task.flowState?.phase).toBe('reviewing')
  })

  it('mints and persists a session for a fresh task', async () => {
    const g = CLAUDE_GOLDENS[0]
    const flow = await driveFlow(g, claudeFlow())
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
    }
    expect(task.flowState?.sessionId).toBe(MINTED)
    expect(flow.spawns[0].args.slice(0, 2)).toEqual(['--session-id', MINTED])
  })

  it('ends a subagent’s trace with its report, before the parent writes again', async () => {
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'subagent report closes its trace',
    )!
    const flow = await driveFlow(g, claudeFlow())
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      items: { id: string; kind: string; name?: string; text?: string; parentId?: string }[]
    }
    const agent = task.items.find((it) => it.name === 'Agent')!
    const rows = task.items
      .filter((it) => it.kind === 'tool' || (it.kind === 'message' && it.parentId !== undefined) || it.text === 'there are 2')
      .map((it) => `${it.parentId === agent.id ? '  ' : ''}${it.kind} ${it.name ?? it.text}`)
    expect(rows).toEqual(['tool Agent', '  tool Bash', '  message 2', 'message there are 2'])
  })

  it('nests resumed subagent reports under their respective SendMessage calls', async () => {
    const flow = await driveFlow(resumedSubagents, claudeFlow())
    const task = applyEvents(goldenInput(resumedSubagents).start, flow.events) as {
      items: Item[]
    }
    const sends = task.items.filter((item) => item.kind === 'tool').filter((item) => item.name === 'SendMessage')
    const messages = task.items.filter((item) => item.kind === 'message')
    expect(sends).toHaveLength(2)
    const parentInput = (text: string) => {
      const message = messages.find((item) => item.text === text)
      return sends.find((item) => item.id === message?.parentId)?.input
    }
    expect(parentInput('report a')).toContain('agent_a')
    expect(parentInput('report b')).toContain('agent_b')
    const parent = messages.find((item) => item.text === 'parent reply')
    expect(parent).toBeDefined()
    expect(parent?.parentId).toBeUndefined()
  })

  it('does not re-send an unchanged turn context', async () => {
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'unchanged turn context is not re-sent',
    )!
    const flow = await driveFlow(g, claudeFlow())
    expect(flow.spawns[0].args.at(-1)).toBe('do the thing')
  })

  it('charges a resumed turn only its share of the session’s running cost', async () => {
    // Claude's total_cost_usd spans every turn of a resumed session.
    const g: Golden = {
      name: 'resumed turn with recorded session totals',
      chunks: [
        [
          '{"type":"system","subtype":"init","model":"m"}',
          JSON.stringify({
            type: 'result',
            result: 'ok',
            usage: { input_tokens: 10, output_tokens: 40 },
            total_cost_usd: 92.14,
            modelUsage: { m: { inputTokens: 9010, outputTokens: 540 } },
          }),
        ],
      ],
      start: {
        flowState: {
          sessionId: 'sess-1',
          sessionTotals: { costUsd: 90.1, tokens: 9500 },
        },
      },
    }
    const flow = await driveFlow(g, claudeFlow())
    const usage = updatesOf(flow.events).at(-1)?.usage
    expect(usage?.costUsd).toBeCloseTo(2.04)
    expect(usage?.sessionCostUsd).toBe(92.14)
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
    }
    expect(task.flowState?.sessionTotals).toEqual({ costUsd: 92.14, tokens: 9550 })
  })

  it('counts every model turn when a background task wakes the model after the result', async () => {
    // The shape `claude -p` streams when a Monitor fires after the turn's result:
    // a second init and a second result, whose usage covers only the model turn
    // the notification started, while total_cost_usd keeps running.
    const result = (usage: Record<string, number>, cost: number, tokens: number) =>
      JSON.stringify({
        type: 'result',
        result: 'ok',
        usage,
        total_cost_usd: cost,
        modelUsage: { m: { inputTokens: tokens } },
      })
    const g: Golden = {
      name: 'background task wakes the model after the result',
      chunks: [
        [
          '{"type":"system","subtype":"init","model":"m"}',
          result({ input_tokens: 6, output_tokens: 293, cache_read_input_tokens: 57269 }, 0.1153, 57568),
        ],
        [
          '{"type":"system","subtype":"task_notification","status":"completed"}',
          '{"type":"system","subtype":"init","model":"m"}',
          result({ input_tokens: 4, output_tokens: 15, cache_read_input_tokens: 24391 }, 0.1235, 81978),
        ],
      ],
      start: {},
    }
    const flow = await driveFlow(g, claudeFlow())
    const usage = updatesOf(flow.events).at(-1)?.usage
    expect(usage).toMatchObject({ input: 10, output: 308, cacheRead: 81660 })
    expect(usage?.costUsd).toBeCloseTo(0.1235)
  })

  describe('background work the CLI waits on after the result', () => {
    const lines = {
      init: '{"type":"system","subtype":"init","model":"m"}',
      bash: JSON.stringify({
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep', run_in_background: true, timeout: 45_000 } }] },
      }),
      started: '{"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"tu1","task_type":"local_bash"}',
      live: '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"b1"}]}',
      done: '{"type":"system","subtype":"background_tasks_changed","tasks":[]}',
      result: '{"type":"result","result":"ok"}',
    }
    const waits = (events: HostEvent[]) =>
      events.flatMap((e) => (e.kind === 'waiting' ? [e.until] : []))
    const warning = (ending: string) =>
      `Background tasks still running ${ending} Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely.\n`

    it.each([
      ['10m after the last turn (subagent "RSpec fixes"); stopping them.', true],
      ['after 600s; terminating.', true],
      ['after the reply; waiting for them.', false],
    ])('resumes only on a shutdown warning: %s', async (ending, stopped) => {
      const g: Golden = {
        name: 'background work after a successful reply',
        chunks: [[lines.init, lines.result]],
        stderrChunks: [warning(ending)],
        later: [{ chunks: [[lines.init, '{"type":"result","result":"Recovered."}']] }],
        start: {},
      }
      const flow = await driveFlow(g, claudeFlow())
      const task = applyEvents(goldenInput(g).start, flow.events)
      expect(flow.spawns).toHaveLength(stopped ? 2 : 1)
      expect(flow.events.filter((e) => e.kind === 'done')).toHaveLength(1)
      expect(task.rides).toEqual([expect.objectContaining({ outcome: 'done' })])
      expect(task.items).toEqual([
        expect.objectContaining({ kind: 'message', text: 'ok' }),
        ...(stopped ? [
          expect.objectContaining({
            kind: 'reprompt', recoveryReason: 'background-wait-limit', text: flow.spawns[1].args.at(-1),
          }),
          expect.objectContaining({ kind: 'message', text: 'Recovered.' }),
        ] : []),
      ])
      if (stopped) expect(flow.spawns[1].args.slice(0, 2)).toEqual(['--resume', MINTED])
    })

    it('preserves usage across repeated wait-limit recoveries until the turn finishes', async () => {
      const result = (text: string, input: number, cumulativeCost: number, cumulativeTokens: number) =>
        JSON.stringify({
          type: 'result', result: text,
          usage: { input_tokens: input },
          total_cost_usd: cumulativeCost, modelUsage: { m: { inputTokens: cumulativeTokens } },
        })
      const stderrChunks = [warning('10m after the last turn (subagent "work"); stopping them.')]
      const g: Golden = {
        name: 'repeated background wait limit',
        chunks: [[lines.init, lines.bash, lines.started, lines.live, result('Waiting.', 10, 0.08, 105)]],
        stderrChunks,
        later: [
          { chunks: [[lines.init, result('Still waiting.', 15, 0.11, 120)]], stderrChunks },
          { chunks: [[lines.init, result('Finished.', 20, 0.14, 140)]] },
        ],
        start: { flowState: { sessionId: 'existing', sessionTotals: { costUsd: 0.05, tokens: 95 } } },
      }
      const flow = await driveFlow(g, claudeFlow())
      const task = applyEvents(goldenInput(g).start, flow.events)
      expect(flow.spawns.map((s) => s.args.slice(0, 2))).toEqual([
        ['--resume', 'existing'], ['--resume', 'existing'], ['--resume', 'existing'],
      ])
      expect(waits(flow.events)).toEqual([Date.parse(FIXED_NOW) + 45_000, null])
      expect(task.rides).toEqual([expect.objectContaining({
        outcome: 'done', usage: expect.objectContaining({ input: 45, costUsd: expect.closeTo(0.09), sessionCostUsd: 0.14 }),
      })])
      expect(task.items).toContainEqual(expect.objectContaining({ kind: 'message', text: 'Finished.' }))
      expect((task.items as { kind: string }[]).filter((it) => it.kind === 'reprompt')).toHaveLength(2)
    })

    it('reports the latest deadline while waiting, and clears it once the work ends', async () => {
      const g: Golden = {
        name: 'background command outlives the result',
        chunks: [
          [lines.init, lines.bash, lines.started, lines.live, lines.result],
          [lines.done],
          [lines.init, lines.result],
        ],
        start: {},
      }
      const flow = await driveFlow(g, claudeFlow())
      expect(waits(flow.events)).toEqual([Date.parse(FIXED_NOW) + 45_000, null])
    })

    it('reports no wait for background work that ends before the result', async () => {
      const g: Golden = {
        name: 'background command ends inside the turn',
        chunks: [[lines.init, lines.bash, lines.started, lines.live, lines.done, lines.result]],
        start: {},
      }
      const flow = await driveFlow(g, claudeFlow())
      expect(waits(flow.events)).toEqual([])
    })
  })

  it('always sends the full context block when it mints a fresh session', async () => {
    // flowState rides in ungated and a replayed patch can outlive a seal, so a
    // stale baseline must never be able to suppress a new session's context.
    const g: Golden = {
      name: 'fresh session with a stale baseline',
      chunks: [['{"type":"system","subtype":"init","model":"m"}']],
      start: {
        flowState: {
          turnContext: {
            git: 'sha256:358fae196c81fca8dd367c0e2b9268f085ba18c6d97afc97455428a73821cffc',
          },
        },
      },
    }
    const flow = await driveFlow(g, claudeFlow())
    expect(flow.spawns[0].args.at(-1)).toContain('<task-context>')
  })
})

describe('codex session and identity', () => {
  it('writes no session patch when a resumed turn re-emits thread.started', async () => {
    // Resuming an existing thread must not rewrite its identity.
    const g = CODEX_GOLDENS.find(
      (x) =>
        x.name ===
        'resumed turn re-emitting thread.started writes no duplicate session',
    )!
    const flow = await driveFlow(g, codexFlow())
    // Narrowed to sessionId ops: the flow also commits its deliver-once record
    // (`taskPrompt`) on a turn that produced output. This assertion is about
    // the session id only.
    const sessionOps = flow.events
      .filter((e) => e.kind === 'state-patch')
      .flatMap((e) => (e as { ops?: { path?: string[] }[] }).ops ?? [])
      .filter((op) => op.path?.[0] === 'sessionId')
    expect(sessionOps).toEqual([])
  })

  it('does not count a notice as the model consuming the turn', async () => {
    // The task prompt rides the user message once per thread; a turn that only
    // produced a Codex notice must leave it to be re-sent.
    const g = CODEX_GOLDENS.find(
      (x) => x.name === 'notice item before a failed turn',
    )!
    const flow = await driveFlow(g, codexFlow())
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
    }
    expect(task.flowState?.taskPrompt).toBeUndefined()
    expect(updatesOf(flow.events).flatMap((u) => u.steps.map((s) => s.tool))).toContain('error')
  })

  it('persists the thread id the stream reports on a fresh turn', async () => {
    const g = CODEX_GOLDENS[0]
    const flow = await driveFlow(g, codexFlow())
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
    }
    expect(task.flowState?.sessionId).toBe('thread-1')
  })

  it('keeps two rides that reuse the same local item ids distinct', async () => {
    const first = CODEX_GOLDENS.find(
      (x) => x.name === 'command execution started and completed in one chunk',
    )!
    const second = CODEX_GOLDENS.find(
      (x) => x.name === 'later ride reusing the same local item ids',
    )!
    const a = await driveFlow(first, codexFlow())
    const b = await driveFlow(second, codexFlow())
    const idsOf = (r: typeof a) =>
      updatesOf(r.events).flatMap((u) => u.steps.map((s) => s.toolUseId))
    // Both streams call their command `item-1`; the runtime's per-run minting is
    // what stops the second ride folding onto the first ride's item.
    const overlap = idsOf(a).filter((id) => id && idsOf(b).includes(id))
    expect(overlap).toEqual([])
  })

  // Codex's turn.completed usage is the thread's running total.
  const resumedTurn = (flowState: Record<string, unknown>): Golden => ({
    name: 'resumed turn reporting the thread total',
    chunks: [
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'item-0', type: 'agent_message', text: 'ok' },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 24388, cached_input_tokens: 21760, output_tokens: 60 },
        }),
      ],
    ],
    start: { flow: 'codex', flowState: { sessionId: 'thread-1', ...flowState } },
  })
  const TOTAL = { input: 2628, output: 60, cacheRead: 21760, cacheCreation: 0 }

  it('charges a resumed turn only its share of the thread’s running total', async () => {
    const g = resumedTurn({
      threadUsage: { input: 1886, output: 33, cacheRead: 10112, cacheCreation: 0 },
    })
    const flow = await driveFlow(g, codexFlow())
    expect(updatesOf(flow.events).at(-1)?.usage).toEqual({
      input: 742,
      output: 27,
      cacheRead: 11648,
      cacheCreation: 0,
    })
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
    }
    expect(task.flowState?.threadUsage).toEqual(TOTAL)
  })

  it('leaves a resumed turn with no saved total uncharged, and saves one', async () => {
    const g = resumedTurn({})
    const flow = await driveFlow(g, codexFlow())
    expect(updatesOf(flow.events).some((u) => u.usage)).toBe(false)
    const task = applyEvents(goldenInput(g).start, flow.events) as {
      flowState?: Record<string, unknown>
    }
    expect(task.flowState?.threadUsage).toEqual(TOTAL)
  })

  it('reports no project-grant support, with a reason to show the user', async () => {
    const { meta } = codexFlow()
    expect(meta.capabilities.grants).toEqual({ task: false, project: false })
    expect(meta.projectGrantsUnsupportedReason).toBe(
      'Project permission grants are not supported for Codex tasks yet.',
    )
  })
})

// Parity proves the two paths agree; these prove they agree on the right thing —
// the notice actually reaches the child, as a prompt part rather than as part of
// the delta-compared context block.
describe('the revival notice reaches the prompt', () => {
  // Found by content rather than position so this reads the same on both
  // providers. (Codex's flags used to trail the positional prompt on a fresh
  // `exec`; since the `--` terminator landed they precede it on both paths.)
  const promptOf = (args: string[]) =>
    args.find((a) => a.includes('do the thing')) as string

  it('rides claude’s prompt, outside the task-context block', async () => {
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'revival notice rides the prompt of the reviving turn',
    )!
    const flow = await driveFlow(g, claudeFlow())
    const prompt = promptOf(flow.spawns[0].args)
    expect(prompt).toContain(
      '<task-revived>\nYou were wedged when this message arrived; the message ' +
        'changed your status to riding.\n</task-revived>',
    )
    // Not inside the context block: that block is compared against a stored
    // baseline, so a one-turn line in it costs a spurious resend next turn.
    expect(
      prompt.slice(prompt.indexOf('<task-context>')),
    ).not.toContain('<task-revived>')
  })

  it('rides codex’s prompt, which has no context block at all', async () => {
    const g = CODEX_GOLDENS.find(
      (x) => x.name === 'revival notice rides the prompt of the reviving turn',
    )!
    const flow = await driveFlow(g, codexFlow())
    expect(promptOf(flow.spawns[0].args)).toContain(
      '<task-revived>\nYou were landed when this message arrived; the message ' +
        'changed your status to riding.\n</task-revived>',
    )
  })

  // The cleared-ride half travels the same wire as the wedged/landed half, so
  // this is really about the marker being an object now: an early revival that
  // crossed no notable status still has something to say.
  it('carries a cleared scheduled ride, with the time and the way back', async () => {
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'revival notice names a cleared scheduled ride',
    )!
    const flow = await driveFlow(g, claudeFlow())
    expect(promptOf(flow.spawns[0].args)).toContain(
      '<task-revived>\nYou were waiting until 3:00:00 PM when this message ' +
        'arrived; the message changed your status to riding and cleared the ' +
        'ride you had scheduled for then. Schedule it again with `lander ride` ' +
        'if you still want it.\n</task-revived>',
    )
  })

  it('is absent from a turn that did not revive anything', async () => {
    const flow = await driveFlow(CLAUDE_GOLDENS[0], claudeFlow())
    expect(promptOf(flow.spawns[0].args)).not.toContain('<task-revived>')
  })
})

describe('the scheduled-ride reminder reaches the prompt', () => {
  const promptOf = (args: string[]) =>
    args.find((a) => a.includes('do the thing')) as string
  const name = 'a turn with a ride still scheduled is reminded of it'

  it('rides claude’s prompt, outside the task-context block', async () => {
    const g = CLAUDE_GOLDENS.find((x) => x.name === name)!
    const prompt = promptOf((await driveFlow(g, claudeFlow())).spawns[0].args)
    expect(prompt).toContain(
      '<ride-scheduled>\nYou have a ride scheduled for 3:00:00 PM or when ' +
        'sibling-1 lands, whichever comes first.',
    )
    expect(
      prompt.slice(prompt.indexOf('<task-context>')),
    ).not.toContain('<ride-scheduled>')
  })

  it('rides codex’s prompt', async () => {
    const g = CODEX_GOLDENS.find((x) => x.name === name)!
    const flow = await driveFlow(g, codexFlow())
    expect(promptOf(flow.spawns[0].args)).toContain(
      '<ride-scheduled>\nYou have a ride scheduled for 3:00:00 PM.',
    )
  })

  it('is absent from a turn with no ride scheduled', async () => {
    const flow = await driveFlow(CLAUDE_GOLDENS[0], claudeFlow())
    expect(promptOf(flow.spawns[0].args)).not.toContain('<ride-scheduled>')
  })
})

describe('claude flush cadence', () => {
  it('emits one update per stdout chunk, not per line', async () => {
    const g = CLAUDE_GOLDENS.find(
      (x) => x.name === 'single tool call and result in one chunk',
    )!
    const flow = await driveFlow(g, claudeFlow())
    // The first chunk holds three lines and must still be one update. A runtime
    // that flushed per line would pass a line-fed golden and be chattier live.
    expect(updatesOf(flow.events)).toHaveLength(2)
    expect(updatesOf(flow.events).length).toBeLessThan(g.chunks.flat().length)
  })
})
