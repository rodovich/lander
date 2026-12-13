import { beforeAll, describe, expect, it } from 'vitest'
import { makeFlow } from '../daemon/flows/claude'
import type { Item } from '../server/tasks'
import {
  INERT_ENV,
  TASK_PROMPT,
  cliVersion,
  driveLive,
  landerStub,
  modelIt,
  replyText,
  runJsonl,
  scratchDir,
  type LiveTurn,
  type StubCall,
} from './live'

const VERSION = cliVersion('claude')

describe.skipIf(!VERSION)(`claude contract (${VERSION})`, () => {
  const lander = landerStub()
  const flow = makeFlow({
    landerBin: lander.bin,
    taskPromptTemplate: TASK_PROMPT,
    readProjectDoc: () => undefined,
  })

  // One two-turn session, shared by the session, hook and cost checks below.
  let root: string
  let first: LiveTurn
  let second: LiveTurn
  let sessionCalls: StubCall[]
  beforeAll(async () => {
    root = scratchDir({ git: true })
    first = await driveLive(flow, {
      root,
      prompt: 'Remember the codeword PLUM-7. Reply with exactly: ok. Use no tools.',
    })
    second = await driveLive(flow, {
      root,
      prior: first.task,
      prompt: 'What codeword did I give you? Reply with just the codeword. Use no tools.',
    })
    sessionCalls = lander.calls()
  }, 360_000)

  it('resumes the session it minted, with the earlier turn in context', () => {
    expect(first.result.exitCode).toBe(0)
    expect(second.result.exitCode).toBe(0)
    const sessionId = first.task.flowState?.sessionId
    expect(typeof sessionId).toBe('string')
    expect(second.task.flowState?.sessionId).toBe(sessionId)
    expect(replyText(second)).toContain('PLUM-7')
  })

  // bin/lander's record-cwd reads `cwd` from the hook's stdin and posts it with
  // the task's LANDER_* env.
  it("runs lander's Stop hook at the end of each turn, with the session's cwd on stdin", () => {
    const hooks = sessionCalls.filter((c) => c.argv[0] === 'record-cwd')
    expect(hooks.length).toBeGreaterThanOrEqual(2)
    for (const call of hooks) {
      expect(call.argv).toEqual(['record-cwd'])
      expect(JSON.parse(call.stdin).cwd).toBe(root)
      expect(call.env).toMatchObject(INERT_ENV)
    }
  })

  modelIt('nests a resumed subagent’s reply under the current SendMessage call', async () => {
    const root = scratchDir({ git: true })
    const started = await driveLive(flow, {
      root,
      allow: ['Agent'],
      prompt: 'Call Agent once to start a foreground general-purpose subagent. Ask it to reply ' +
        'FIRST_WORKER_MARKER and use no tools. After it finishes, report only WORKER_ID=<its actual agent ID>.',
    })
    expect(started.result.exitCode, started.result.stderr).toBe(0)
    const workerId = replyText(started).match(/WORKER_ID\s*=\s*[`'"]?([\w-]+)/)?.[1]
    expect(workerId).toBeDefined()

    const resumed = await driveLive(flow, {
      root,
      prior: started.task,
      allow: ['ToolSearch', 'SendMessage'],
      prompt: `Resume subagent ${workerId} with SendMessage. Ask it to join the three words ` +
        'RESUMED, WORKER, and MARKER with underscores and reply with that alone. Wait for it to finish. ' +
        'In your own response say only PARENT_DONE. Do not launch a new agent or repeat the worker output.',
    })
    expect(resumed.result.exitCode, resumed.result.stderr).toBe(0)
    const items = resumed.task.items as Item[]
    const send = items.find((item) => item.kind === 'tool' && item.name === 'SendMessage')
    expect(send).toBeDefined()
    const messages = items.filter((item) => item.kind === 'message').filter((item) => item.role === 'flow')
    const reports = messages.filter((item) => /\bRESUMED_WORKER_MARKER\b/.test(item.text))
    expect(reports.map((item) => item.parentId)).toEqual([send?.id])
    expect(messages.some((item) => /\bPARENT_DONE\b/.test(item.text) && !item.parentId)).toBe(true)
  })

  it('reports the session lost when asked to resume one the CLI does not have', async () => {
    const turn = await driveLive(flow, {
      root: scratchDir({ git: true }),
      prior: { flowState: { sessionId: '00000000-1111-2222-3333-444444444444' } },
      prompt: 'Reply with exactly: ok. Use no tools.',
    })
    expect(turn.result).toMatchObject({ exitCode: 1, cause: 'session-lost' })
  })

  modelIt('resumes the session when the CLI stops its background work', async () => {
    const turn = await driveLive(flow, {
      root: scratchDir({ git: true }),
      allow: ['Agent', 'Bash(sleep *)'],
      env: { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '3000' },
      prompt:
        'Start one background Agent with run_in_background=true. Tell it to run Bash sleep 90 ' +
        'and then report that it finished. Once the Agent launches, reply with exactly ' +
        '"Background work started." and end your turn without waiting or using any other tools. ' +
        'If Lander resumes you because it stopped, reply with exactly "Recovery reached." and use no tools.',
    })
    expect(turn.result.exitCode, turn.result.stderr).toBe(0)
    expect(turn.ride.outcome).toBe('done')
    expect(replyText(turn)).toContain('Background work started.')
    expect(replyText(turn)).toContain('Recovery reached.')
    expect(turn.task.items).toContainEqual(expect.objectContaining({
      kind: 'reprompt',
      recoveryReason: 'background-wait-limit',
      rideId: turn.ride.id,
    }))
  })

  // Since CLI 2.1.278, total_cost_usd and modelUsage are the session's running
  // totals across --resume, while result.usage is the turn's own; the flow
  // charges each turn the difference (flow/claude-stream.ts sessionCost).
  it("charges each turn its own share of the session's running cost", () => {
    const a = first.ride.usage!
    const b = second.ride.usage!
    expect(a.costUsd).toBeGreaterThan(0)
    expect(a.costUsd).toBeCloseTo(a.sessionCostUsd!, 10)
    expect(b.sessionCostUsd!).toBeGreaterThan(a.sessionCostUsd!)
    expect(b.costUsd).toBeCloseTo(b.sessionCostUsd! - a.sessionCostUsd!, 10)
  })

  it("reports running session tokens that grow by exactly the turn's own usage", () => {
    const totals = (t: LiveTurn) =>
      t.task.flowState?.sessionTotals as { costUsd: number; tokens: number }
    const own = second.ride.usage!
    const turnTokens = own.input + own.output + own.cacheRead + own.cacheCreation
    // A tool-free turn has no side-model calls, so modelUsage and usage agree.
    expect(totals(second).tokens - totals(first).tokens).toBe(turnTokens)
  })

  // The grant flow end to end: a refused call is folded as blocked with the rule
  // the UI offers, and a task holding that rule gets the same call through.
  modelIt('blocks a refused call, and the rule it offers lets the call through', async () => {
    // In some 2.1.327 sessions the main agent has no WebFetch tool and fetches
    // through the web-fetch subagent, whose WebFetch call folds as its own item.
    const prompt =
      'Fetch url "https://example.com/" exactly once and report the page title: with the ' +
      'WebFetch tool if you have one, otherwise with the web-fetch agent. Use no other tool. ' +
      'If the fetch is refused, reply DENIED.'
    const fetches = (turn: LiveTurn) =>
      (turn.task.items as {
        kind: string
        name?: string
        status?: string
        rule?: string
        output?: string
      }[])
        .filter((it) => it.kind === 'tool' && it.name === 'WebFetch')

    const refused = await driveLive(flow, { root: scratchDir({ git: true }), prompt })
    const blocked = fetches(refused)
    expect(blocked.length).toBeGreaterThan(0)
    expect(blocked.every((it) => it.status === 'blocked')).toBe(true)
    const rule = blocked[0].rule
    expect(rule).toBeTruthy()

    const granted = await driveLive(flow, {
      root: scratchDir({ git: true }),
      prompt,
      allow: [rule!],
    })
    // Permission is the contract. A malformed call (the model omitting a
    // parameter) is rejected before the permission check, so it proves nothing
    // either way; require no refusal and at least one call that reached the
    // check and ran. A fetch that ran can still fail on the network.
    const calls = fetches(granted)
      .map((it) => ({ rule, status: it.status, output: it.output }))
      .filter((it) => !it.output?.includes('InputValidationError'))
    expect(calls.filter((it) => it.status === 'blocked')).toEqual([])
    expect(calls.length, 'no well-formed WebFetch call to judge').toBeGreaterThan(0)
  })

  it('fails a turn on an unusable model with a non-zero exit', () => {
    const r = runJsonl(
      'claude',
      ['-p', '--model', 'definitely-not-a-model', '--output-format', 'json', '--', 'say ok'],
      { cwd: scratchDir({ git: true }) },
    )
    // The flow detects a failed turn by exit code alone.
    expect(r.exit).not.toBe(0)
    expect(r.lines.find((l) => l.type === 'result')?.is_error).toBe(true)
  })
})
