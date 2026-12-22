import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  agyLogRefusals,
  agyUsageBody,
  agyProjectFile,
  agyProjectId,
  makeFlow,
  meta,
  onGrant,
  onStatus,
  agyRepromptMessage,
  resolveLaunchDir,
} from './agy'
import { announcedFlows, buildFlows, FLOW_MODULES, providerCaps } from './index'
import { driveFlow, goldenInput, type Golden } from './testCtx'
import { applyEvents } from './testTask'
import { blockedRequests, type BlockedItem } from '../../src/permissions'
import { deliveryDigest, projectDocBlock } from 'lander/flow'

let geminiConfigDir: string

beforeEach(() => {
  geminiConfigDir = mkdtempSync(path.join(tmpdir(), 'lander-agy-test-'))
})

afterEach(() => {
  rmSync(geminiConfigDir, { recursive: true, force: true })
})

const flow = (doc: string | undefined = 'Project instructions', log?: string) => makeFlow({
  taskPromptTemplate: 'Task {{id}}.',
  readProjectDoc: () => doc,
  geminiConfigDir,
  readAgyLog: () => log,
})
const glogStamp = (at: Date) => {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(at.getMonth() + 1)}${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.${pad(at.getMilliseconds(), 3)}000`
}
const refusalLine = (conversation: string, step: number, at = new Date(2026, 9, 19, 11, 3, 49, 944)) =>
  `I${glogStamp(at)}     920 server.go:2611] Tool confirmation for conversation ${conversation} step ${step} (type=*gemini_coder_go_proto.Step_Generic approved=false)\n`
const fixture = (
  chunks: string[][] = [],
  flowState?: Record<string, unknown>,
): Golden => ({
  name: 'agy', chunks,
  start: { flow: 'agy', task: {}, ...(flowState ? { flowState } : {}) },
})
const event = (name: string, data: object) => JSON.stringify({ event: name, [name]: data })
const init = (conversation_id: string, data: object = {}) =>
  JSON.stringify({ event: 'init', conversation_id, init: data })
const result = (data: object = {}) => event('result', { status: 'SUCCESS', response: 'Done', ...data })
const toolStep = (
  step_index: number,
  tool_name: string,
  parameters?: object,
  extra: object = {},
) =>
  event('step_update', {
    step_index,
    step_type: 'tool',
    state: 'DONE',
    tool_name,
    tool_info: { ...(parameters ? { parameters } : {}) },
    ...extra,
  })
const response = (step_index: number, text_delta?: string) =>
  event('step_update', {
    step_index,
    step_type: 'agent_response',
    state: 'DONE',
    ...(text_delta ? { text_delta } : {}),
  })
const patches = (events: Awaited<ReturnType<typeof driveFlow>>['events']) =>
  events.flatMap((e) => e.kind === 'state-patch' ? e.ops : [])
const steps = (events: Awaited<ReturnType<typeof driveFlow>>['events']) =>
  events.flatMap((e) => e.kind === 'update' ? e.steps ?? [] : [])
const commandRunning = (events: Awaited<ReturnType<typeof driveFlow>>['events']) =>
  events.flatMap((e) => e.kind === 'command-running' ? [e.running] : [])

it('registers an executable driver and its capabilities', () => {
  expect(announcedFlows()).toContainEqual({ scope: 'bundled', meta })
  expect(providerCaps().agy).toMatchObject({ projectGrants: true, usageSnapshot: true })
  expect(FLOW_MODULES.agy.onGrant).toBe(onGrant)
  expect(FLOW_MODULES.agy.onStatus).toBe(onStatus)
  expect(buildFlows({ root: process.cwd(), env: {} }).agy.meta).toEqual(meta)
  expect(resolveLaunchDir({ root: '/repo', recordedCwd: '/repo/sub', isDir: () => true })).toEqual({ cwd: '/repo/sub' })
  expect(resolveLaunchDir({ root: '/repo', recordedCwd: '/gone', isDir: () => false })).toEqual({ cwd: '/repo' })
})

it('reads the Gemini group of /usage as used percentages', () => {
  const bucket = (id: string, remaining_fraction: number, reset_time: string) =>
    ({ id, window: id.endsWith('5h') ? '5h' : 'weekly', remaining_fraction, reset_time })
  const output = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [
            bucket('gemini-weekly', 0.75, '2026-10-23T22:23:42Z'),
            bucket('gemini-5h', 0.25, '2026-10-19T20:30:14Z'),
          ] },
          { name: 'Claude and GPT models', buckets: [
            bucket('3p-weekly', 1, '2026-10-26T19:45:43Z'),
            bucket('3p-5h', 1, '2026-10-20T00:45:43Z'),
          ] },
        ],
      },
    },
  }
  expect(agyUsageBody(output)).toEqual({
    session: { utilization: 75, resetsAt: '2026-10-19T20:30:14Z' },
    weekly: { utilization: 25, resetsAt: '2026-10-23T22:23:42Z' },
  })
  expect(agyUsageBody({ command: { name: 'usage', data: { groups: [] } } })).toBeNull()
})

it('pairs completed checkpoints with surrounding response usage in stream order', async () => {
  const checkpoint = (state: string) => event('step_update', {
    step_index: 2, step_type: 'checkpoint', state, duration_seconds: 0.53,
    usage: { input_tokens: 120, output_tokens: 8 },
  })
  const g = fixture([
    [init('checkpoint-session'), event('step_update', {
      step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'Before',
      usage: { input_tokens: 7925, cache_read_tokens: 7620, output_tokens: 132 },
    }), checkpoint('ACTIVE')],
    [checkpoint('DONE'), checkpoint('DONE')],
    [event('step_update', {
      step_index: 3, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Af',
    })],
    [event('step_update', {
      step_index: 3, step_type: 'agent_response', state: 'DONE', text_delta: 'ter',
      usage: { input_tokens: 8124, cache_read_tokens: 0, output_tokens: 12 },
    }), result({ response: 'After' })],
  ])
  const driven = await driveFlow(g, flow())
  expect(steps(driven.events).map((s) => s.kind)).toEqual(['text', 'context', 'text'])
  expect(steps(driven.events)[1].context).toEqual({
    action: 'checkpoint', phase: 'completed', durationMs: 530,
    beforeTokens: 15545, afterTokens: 8124,
  })
  const task = applyEvents(goldenInput(g).start, driven.events)
  expect(task.items).toEqual([
    expect.objectContaining({ kind: 'message', text: 'Before' }),
    expect.objectContaining({ kind: 'context', action: 'checkpoint', durationMs: 530,
      beforeTokens: 15545, afterTokens: 8124 }),
    expect.objectContaining({ kind: 'message', text: 'After' }),
  ])
})

it('remembers the last response context size when compaction starts on a resumed turn', async () => {
  const first = fixture([[init('resumed-checkpoint'), event('step_update', {
    step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'Before',
    usage: { input_tokens: 900, cache_read_tokens: 600, output_tokens: 10 },
  }), result()]])
  const driven = await driveFlow(first, flow())
  const prior = applyEvents(goldenInput(first).start, driven.events)
  const second = fixture([[
    init('resumed-checkpoint'),
    event('step_update', { step_index: 3, step_type: 'checkpoint', state: 'DONE' }),
  ], [event('step_update', {
    step_index: 4, step_type: 'agent_response', state: 'DONE', text_delta: 'After',
    usage: { input_tokens: 200, cache_read_tokens: 100, output_tokens: 10 },
  }), result()]], prior.flowState as Record<string, unknown>)
  const resumed = await driveFlow(second, flow())
  expect(steps(resumed.events).filter(s => s.kind === 'context')).toEqual([
    expect.objectContaining({ context: {
      action: 'checkpoint', phase: 'completed', beforeTokens: 1500, afterTokens: 300,
    } }),
  ])
})

it('keeps a checkpoint when the stream ends before the next response', async () => {
  const g = fixture([[init('interrupted-checkpoint'), event('step_update', {
    step_index: 2, step_type: 'checkpoint', state: 'DONE', duration_seconds: 1,
  })]], { sessionId: 'interrupted-checkpoint', contextTokens: 1500 })
  g.exitCode = 1
  const driven = await driveFlow(g, flow())
  const task = applyEvents(goldenInput(g).start, driven.events)
  const items = (task.items ?? []) as { kind: string; afterTokens?: number }[]
  expect(items.filter(item => item.kind === 'context')).toEqual([
    expect.objectContaining({ kind: 'context', action: 'checkpoint', beforeTokens: 1500, durationMs: 1000 }),
  ])
  expect(items[0]).not.toHaveProperty('afterTokens')
  expect(task.flowState).not.toHaveProperty('contextTokens')
})

it('does not use old context sizes when a task with no conversation starts one', async () => {
  const g = fixture([[init('fresh-checkpoint'),
    event('step_update', { step_index: 0, step_type: 'checkpoint', state: 'DONE' }),
    event('step_update', {
      step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'After',
      usage: { input_tokens: 200, cache_read_tokens: 100, output_tokens: 10 },
    }), result({ usage: { input_tokens: 200, cache_read_tokens: 100, output_tokens: 10 } }),
  ]], {
    contextTokens: 1500,
    threadUsage: { input: 100, cacheRead: 50, output: 5, cacheCreation: 0 },
  })
  const driven = await driveFlow(g, flow())
  expect(steps(driven.events).filter(s => s.kind === 'context')).toEqual([
    expect.objectContaining({ context: { action: 'checkpoint', phase: 'completed', afterTokens: 300 } }),
  ])
  const task = applyEvents(goldenInput(g).start, driven.events)
  expect(task).toMatchObject({
    flowState: { sessionId: 'fresh-checkpoint', contextTokens: 300 },
    rides: [{ usage: { input: 200, cacheRead: 100, output: 10, cacheCreation: 0 } }],
  })
})

it('reports the session lost when agy cannot find the conversation to resume', async () => {
  const error = 'conversation "lost-conversation" not found'
  const flowState = {
    sessionId: 'lost-conversation',
    threadUsage: { input: 100, cacheRead: 50, output: 5, cacheCreation: 0 },
  }
  const g = fixture([[result({
    conversation_id: 'lost-conversation', status: 'ERROR', response: '', error, num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    finished_reason: 'error',
  })]], flowState)
  g.stderrChunks = [`error: ${error}\n`]
  g.exitCode = 1
  const driven = await driveFlow(g, flow())
  expect(driven.spawns).toHaveLength(1)
  expect(driven.spawns[0].args).toEqual(expect.arrayContaining(['--conversation', 'lost-conversation']))
  expect(driven.result).toEqual({ exitCode: 1, stderr: `error: ${error}`, cause: 'session-lost' })
  expect(steps(driven.events)).toEqual([])
  expect(applyEvents(goldenInput(g).start, driven.events).flowState).toEqual(flowState)
})

it('groups each response with the tool calls it made', async () => {
  const g = fixture([[
    init('group-session'),
    response(1),
    toolStep(2, 'read_file', { Path: 'a' }),
    toolStep(3, 'read_file', { Path: 'b' }),
    response(4, 'Read both.'),
    toolStep(5, 'read_file', { Path: 'c' }),
    response(6, 'Done'),
    result(),
  ]])
  const items = (applyEvents(goldenInput(g).start, (await driveFlow(g, flow())).events).items ?? []) as
    { kind: string; rideId?: string; groupId?: string }[]
  const groups = items
    .filter((it) => it.rideId && (it.kind === 'tool' || it.kind === 'message'))
    .map((it) => it.groupId)
  expect(groups).toEqual([
    groups[0], groups[0],
    groups[2], groups[2],
    groups[4],
  ])
  expect(new Set(groups).size).toBe(3)
  expect(groups[0]).toBeDefined()
})

it('reduces the recorded Antigravity stream into a session, tool lifecycle, usage, and reply', async () => {
  const lines = readFileSync(new URL('./fixtures/agy.jsonl', import.meta.url), 'utf8').trim().split('\n')
  const g = fixture([lines])
  const driven = await driveFlow(g, flow())
  const task = applyEvents(goldenInput(g).start, driven.events)
  expect(task).toMatchObject({
    flowState: {
      sessionId: JSON.parse(lines[0]).conversation_id,
      threadUsage: { input: 14767, output: 94, cacheRead: 10502, cacheCreation: 0 },
    },
    rides: [
      expect.objectContaining({
        usage: { input: 14767, output: 94, cacheRead: 10502, cacheCreation: 0 },
      }),
    ],
  })
  expect(steps(driven.events)).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'run_command',
      input: 'printf agy-golden',
      rule: 'command(printf agy-golden)',
    }),
    expect.objectContaining({ kind: 'tool_result', text: 'agy-golden' }),
    expect.objectContaining({ kind: 'text', text: 'Golden complete.\n' }),
  ]))
  expect(driven.events).toContainEqual(expect.objectContaining({ kind: 'update', finalText: 'Golden complete.\n' }))
  expect(driven.result.exitCode).toBe(0)
})

it('shows a command\'s output without agy\'s exit-code header, and fails it on a non-zero exit or termination', async () => {
  const done = (step: number, output: string) =>
    toolStep(step, 'run_command', undefined, { tool_info: { output } })
  const g = fixture([[
    done(1, 'Command exited with code 0.\n\nCommand output:\nlander-ok\r\n'),
    done(2, 'Command exited with code 3.\n\nCommand output:\nout\r\nerr\r\n'),
    done(3, 'Command exited with code 0.\n\nNo output from the command.'),
    done(4, 'The tool\'s output was truncated due to being too long. You can find the full output in a file at file:///brain/c/.system_generated/steps/6/output.txt.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 0.\n\nCommand output:\n1\r\n2\r\n3\r\n4\r\n\n<truncated 19049 of 28939 bytes from the middle of the output>\n\n5000\r\n'),
    // agy 1.5.5 and later
    done(5, 'Created At: 2026-11-10T13:06:08-06:00\nCompleted At: 2026-11-10T13:06:10-06:00\nCommand exited with code 3.\n\nCommand output:\nexit-probe\r\n'),
    done(6, 'Created At: 2026-11-10T13:06:18-06:00\nCompleted At: 2026-11-10T13:06:18-06:00\nCommand exited with code 0.\n\nNo output from the command.'),
    done(7, 'The tool\'s output was truncated due to being too long. You can find the full output in a file at file:///brain/c/.system_generated/steps/6/output.txt.\n\nHere is a preview with the middle of the output truncated:\nCreated At: 2026-11-10T13:06:24-06:00\nCompleted At: 2026-11-10T13:06:25-06:00\nCommand exited with code 0.\n\nCommand output:\n1\r\n2\r\n3\r\n4\r\n\n<truncated 19049 of 28939 bytes from the middle of the output>\n\n5000\r\n'),
    // a command killed after it moved to the background
    done(8, 'Command was terminated by signal or canceled.\n\nNo output from the command.'),
    done(9, 'Command was terminated by signal or canceled.\n\nCommand output:\npartial\r\n'),
    result(),
  ]])
  const driven = await driveFlow(g, flow())
  const items = (applyEvents(goldenInput(g).start, driven.events).items ?? []) as { kind: string; status?: string; output?: string }[]
  const tools = items.filter((it) => it.kind === 'tool')
  expect(tools.map((it) => [it.status, it.output])).toEqual([
    ['ok', 'lander-ok'],
    ['failed', 'Exit code 3\nout\r\nerr'],
    ['ok', undefined],
    ['ok', expect.stringMatching(/^1\r\n2\r\n/)],
    ['failed', 'Exit code 3\nexit-probe'],
    ['ok', undefined],
    ['ok', expect.stringMatching(/^1\r\n2\r\n/)],
    ['failed', 'Terminated'],
    ['failed', 'Terminated\npartial'],
  ])
})

it('reports a command running from its start until the last one ends', async () => {
  const g = fixture([[
    toolStep(1, 'run_command', { CommandLine: 'bun run build' }, { state: 'ACTIVE' }),
    toolStep(2, 'run_command', { CommandLine: 'bun run bench' }, { state: 'ACTIVE' }),
    toolStep(3, 'view_file', { AbsolutePath: '/repo/a.ts' }, { state: 'ACTIVE' }),
    toolStep(1, 'run_command'),
    toolStep(2, 'run_command'),
    toolStep(4, 'run_command', { CommandLine: 'sleep 999' }, { state: 'ACTIVE' }),
    result(),
  ]])
  const driven = await driveFlow(g, flow())
  expect(commandRunning(driven.events)).toEqual([true, false, true, false])
})

// agy 1.6.2's step for a subagent launch: done once the subagent is running.
const subagentStep = (step_index: number, state: 'ACTIVE' | 'DONE' = 'DONE') =>
  event('step_update', {
    step_index, step_type: 'subagent', state, tool_name: 'invoke_subagent',
    subagent_info: { subagents: [{
      type_name: 'research', role: 'Marker Reporter', initial_prompt: 'Reply WORKER_MARKER.',
      ...(state === 'DONE' ? { conversation_id: 'sub-conv' } : {}),
    }] },
  })

it('shows a subagent launch, and lets the run go quiet from then until agy exits', async () => {
  const g = fixture([[
    init('conv-sub'),
    subagentStep(2, 'ACTIVE'),
    subagentStep(2),
    toolStep(4, 'run_command', { CommandLine: 'git status' }, { state: 'ACTIVE' }),
    toolStep(4, 'run_command'),
    response(5, 'Done'),
    result(),
  ]])
  const driven = await driveFlow(g, flow())
  const items = applyEvents(goldenInput(g).start, driven.events).items as { kind: string }[]
  expect(items.filter((it) => it.kind === 'tool')[0]).toMatchObject({
    name: 'invoke_subagent',
    input: 'research: Marker Reporter',
    inputFull: 'research: Marker Reporter\n\nReply WORKER_MARKER.',
    status: 'ok',
    output: 'Started',
  })
  expect(commandRunning(driven.events)).toEqual([true, false])
})

it('reads the path of agy 1.6 file tools into the row and its permission rule', async () => {
  const driven = await driveFlow(fixture([[
    toolStep(1, 'read_file', { Path: '/repo/a.ts', StartLine: 1 }),
    toolStep(2, 'write_file', { Path: '/repo/b.ts' }),
    toolStep(3, 'edit_file', { Path: '/repo/c.ts' }),
    result(),
  ]]), flow())
  const uses = steps(driven.events).filter((s) => s.kind === 'tool_use')
  expect(uses.map((s) => [s.tool, s.input, s.rule])).toEqual([
    ['read_file', '/repo/a.ts', 'read_file(/repo/a.ts)'],
    ['write_file', '/repo/b.ts', 'write_file(/repo/b.ts)'],
    ['edit_file', '/repo/c.ts', 'write_file(/repo/c.ts)'],
  ])
})

it('formats tool inputs, permission rules, file-edit diffs, subagent summaries, and truncated outputs', async () => {
  const g = fixture([[
    toolStep(1, 'run_command', { CommandLine: 'npm test\nnpm run typecheck' }, { state: 'ACTIVE' }),
    toolStep(1, 'run_command', undefined, { tool_info: { output: 'Command exited with code 0.\n\nCommand output:\nline 1\nline 2\nline 3\nline 4' } }),
    toolStep(2, 'view_file', { AbsolutePath: '/repo/src/app.ts', StartLine: 1, EndLine: 20 }),
    toolStep(3, 'list_dir', { DirectoryPath: '/repo/src' }),
    toolStep(4, 'grep_search', { Query: 'makeFlow', SearchPath: '/repo/daemon' }),
    toolStep(5, 'code_search', { Query: 'resolveLaunchDir', SearchPath: '/repo' }),
    toolStep(6, 'find_by_name', { Pattern: '*.test.ts', SearchDirectory: '/repo' }),
    toolStep(7, 'replace_file_content', {
      TargetFile: '/repo/src/app.ts',
      TargetContent: 'const x = 1',
      ReplacementContent: 'const x = 2',
    }),
    toolStep(8, 'multi_replace_file_content', {
      TargetFile: '/repo/src/multi.ts',
      ReplacementChunks: [
        { TargetContent: 'a', ReplacementContent: 'b' },
        { TargetContent: 'c', ReplacementContent: 'd' },
      ],
    }),
    toolStep(9, 'write_to_file', { TargetFile: '/repo/src/new.ts' }),
    toolStep(
      10,
      'invoke_subagent',
      {
        Subagents: [
          { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Inspect the flow reducer.' },
        ],
      },
      {
        subagent_info: {
          subagents: [{ type_name: 'research', role: 'Codebase Researcher' }],
        },
      },
    ),
    toolStep(11, 'read_url_content', { Url: 'https://antigravity.google/docs/cli' }),
    toolStep(12, 'call_mcp_tool', { ServerName: 'playwright', ToolName: 'browser_snapshot' }),
    toolStep(13, 'notebook_edit', { NotebookPath: '/repo/demo.ipynb' }),
    result(),
  ]])
  const driven = await driveFlow(g, flow())
  expect(steps(driven.events)).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'run_command',
      input: 'npm test npm run typecheck',
      inputFull: 'npm test\nnpm run typecheck',
      rule: 'command(npm test\nnpm run typecheck)',
    }),
    expect.objectContaining({
      kind: 'tool_result',
      text: 'line 1\nline 2\nline 3\n…',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'view_file',
      input: '/repo/src/app.ts',
      rule: 'read_file(/repo/src/app.ts)',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'list_dir',
      input: '/repo/src',
      rule: 'read_file(/repo/src)',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'grep_search',
      input: 'makeFlow',
      rule: 'read_file(/repo/daemon)',
    }),
    expect.objectContaining({ kind: 'tool_use', tool: 'code_search', input: 'resolveLaunchDir' }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'find_by_name',
      input: '*.test.ts',
      rule: 'read_file(/repo)',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'replace_file_content',
      input: '/repo/src/app.ts',
      rule: 'write_file(/repo/src/app.ts)',
      edits: [{ old: 'const x = 1', new: 'const x = 2' }],
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'multi_replace_file_content',
      input: '/repo/src/multi.ts',
      rule: 'write_file(/repo/src/multi.ts)',
      edits: [
        { old: 'a', new: 'b' },
        { old: 'c', new: 'd' },
      ],
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'write_to_file',
      input: '/repo/src/new.ts',
      rule: 'write_file(/repo/src/new.ts)',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'invoke_subagent',
      input: 'research: Codebase Researcher',
      inputFull: 'research: Codebase Researcher\n\nInspect the flow reducer.',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'read_url_content',
      input: 'https://antigravity.google/docs/cli',
      rule: 'read_url(antigravity.google)',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'call_mcp_tool',
      rule: 'mcp(playwright:browser_snapshot)',
    }),
    expect.objectContaining({
      kind: 'tool_use',
      tool: 'notebook_edit',
      input: '/repo/demo.ipynb',
      rule: 'write_file(/repo/demo.ipynb)',
    }),
  ]))
})

it('accounts for per-turn token usage deltas and drivingModel across conversation resumes', async () => {
  const firstTurn = fixture([[
    init('conv-usage', { model: 'gemini-3.1-pro' }),
    event('step_update', {
      step_index: 1,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: 'First turn',
      usage: { input_tokens: 1000, output_tokens: 80, thinking_tokens: 20, cache_read_tokens: 500, total_tokens: 1080 },
    }),
    result({
      response: 'First turn',
      usage: { input_tokens: 1000, output_tokens: 80, thinking_tokens: 20, cache_read_tokens: 500, total_tokens: 1080 },
    }),
  ]])
  const firstDriven = await driveFlow(firstTurn, flow())
  const afterFirst = applyEvents(goldenInput(firstTurn).start, firstDriven.events)
  expect(afterFirst).toMatchObject({
    rides: [{
      model: 'gemini-3.1-pro',
      usage: {
        input: 1000,
        output: 80,
        cacheRead: 500,
        cacheCreation: 0,
      },
    }],
  })

  const secondTurn = fixture([[
    init('conv-usage', { model: 'gemini-3.1-pro' }),
    event('step_update', {
      step_index: 2,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: 'Second turn',
      usage: { input_tokens: 400, output_tokens: 30, thinking_tokens: 10, cache_read_tokens: 1200, total_tokens: 430 },
    }),
    result({
      response: 'Second turn',
      usage: { input_tokens: 1400, output_tokens: 110, thinking_tokens: 30, cache_read_tokens: 1700, total_tokens: 1510 },
    }),
  ]], afterFirst.flowState as Record<string, unknown>)
  const secondDriven = await driveFlow(secondTurn, flow())
  const afterSecond = applyEvents(goldenInput(secondTurn).start, secondDriven.events)
  expect(afterSecond).toMatchObject({
    rides: [{
      model: 'gemini-3.1-pro',
      usage: {
        input: 400,
        output: 30,
        cacheRead: 1200,
        cacheCreation: 0,
      },
    }],
    flowState: {
      threadUsage: {
        input: 1400,
        output: 110,
        cacheRead: 1700,
        cacheCreation: 0,
      },
    },
  })
})

it('passes --mode accept-edits, --project lander-<hash>, canonicalized --add-dir paths, and seeds command(lander)', async () => {
  const realFilesDir = path.join(geminiConfigDir, 'real-files')
  const symlinkFilesDir = path.join(geminiConfigDir, 'symlink-files')
  mkdirSync(realFilesDir, { recursive: true })
  symlinkSync(realFilesDir, symlinkFilesDir)

  const g = fixture([[result()]])
  g.start = { ...g.start, env: { LANDER_API: 'http://localhost', LANDER_TOKEN: 'secret', PATH: '/bin' } }
  g.input = {
    root: '/repo',
    cwd: '/repo/sub',
    filesDir: symlinkFilesDir,
    materialized: { filesDir: symlinkFilesDir, manifestBlock: 'Attachment manifest' },
  }
  const driven = await driveFlow(g, flow())
  const spawn = driven.spawns[0]
  const expectedProjectId = agyProjectId('/repo')
  expect(spawn).toMatchObject({
    command: 'agy',
    cwd: '/repo/sub',
    env: {
      LANDER_API: 'http://localhost',
      LANDER_TOKEN: 'secret',
      LANDER_FILES_DIR: symlinkFilesDir,
      LANDER_RUN: 'ride-1',
    },
  })
  expect(spawn.args).not.toContain('--dangerously-skip-permissions')
  expect(spawn.args).toEqual(expect.arrayContaining([
    '--output-format', 'stream-json',
    '--print-timeout', '0s',
    '--mode', 'accept-edits',
    '--project', expectedProjectId,
    '--add-dir', '/tmp',
    '--add-dir', symlinkFilesDir,
    '--add-dir', realpathSync(symlinkFilesDir),
  ]))
  expect(spawn.args[1]).toContain('Task task-1.')
  expect(spawn.args[1]).toContain(projectDocBlock('Project instructions'))
  expect(spawn.args[1]).toContain('Attachment manifest')
  expect(spawn.args.filter((arg) => arg === '/tmp')).toHaveLength(1)
  const logFile = spawn.args[spawn.args.indexOf('--log-file') + 1]
  expect(existsSync(path.dirname(logFile))).toBe(false)

  const projectConfig = JSON.parse(
    readFileSync(agyProjectFile('/repo', geminiConfigDir), 'utf8'),
  )
  expect(projectConfig).toEqual({
    id: expectedProjectId,
    name: 'repo',
    projectResources: {},
    permissionGrants: {
      permissionGrants: {
        allow: ['command(lander)'],
      },
      v2Migrated: true,
    },
  })
})

it('marks refused tool calls blocked from their denial error or agy\'s log, preserves earlier prose, and omits blank messages', async () => {
  const calls: { url: string; method: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
      })
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ status: 'wedged' }),
        text: async () => '{"status":"wedged"}',
      } as Response
    }),
  )
  try {
    const withProse = fixture([[
      init('conv-0'),
      event('step_update', {
        step_index: 1,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: 'Running the check now.',
      }),
      toolStep(2, 'run_command', { CommandLine: 'git status' }),
      event('step_update', {
        step_index: 3,
        step_type: 'agent_response',
        state: 'DONE',
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
      event('step_update', {
        step_index: 4,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'echo unlisted-probe' } },
      }),
      event('step_update', {
        step_index: 4,
        step_type: 'tool',
        state: 'ERROR',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          error: { message: 'Action denied by user.' },
        },
      }),
      result({
        response: 'Running the check now.',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    ]])
    withProse.start = {
      ...withProse.start,
      env: {
        LANDER_API: 'http://api.test',
        LANDER_PROJECT: 'proj',
        LANDER_TASK: 'task-1',
        LANDER_TOKEN: 'tok',
      },
    }
    const drivenWithProse = await driveFlow(withProse, flow())
    const taskWithProse = applyEvents(goldenInput(withProse).start, drivenWithProse.events)
    const itemsWithProse = (taskWithProse.items ?? []) as (BlockedItem & { text?: string })[]
    expect(itemsWithProse.filter((it) => it.kind === 'message').map((it) => it.text)).toEqual([
      'Running the check now.',
    ])
    expect(blockedRequests(itemsWithProse)).toEqual([
      {
        key: 'command(echo unlisted-probe)',
        rule: 'command(echo unlisted-probe)',
        tool: 'run_command',
      },
    ])

    const turnResult = async (lines: string[], log?: string) => {
      const g = fixture([lines])
      g.start = { ...g.start, env: withProse.start?.env }
      const driven = await driveFlow(g, flow(undefined, log))
      const task = applyEvents(goldenInput(g).start, driven.events)
      return {
        items: (task.items ?? []) as (BlockedItem & { text?: string })[],
        unknownBlocked:
          (task.rides as { unknownBlocked?: number }[] | undefined)?.[0]?.unknownBlocked ?? 0,
      }
    }
    const notices = (items: (BlockedItem & { text?: string })[]) =>
      items.filter((it) => it.kind === 'notice').map((it) => it.text)
    const deniedCommand = result({
      response: '',
      denied_actions: [{ action: 'command', display_name: 'Bash' }],
    })
    const silentGitPush = [
      init('conv-1'),
      toolStep(1, 'run_command', { CommandLine: 'git push' }),
      deniedCommand,
    ]

    const loggedTurn = await turnResult(silentGitPush, refusalLine('conv-1', 1))
    expect(loggedTurn.items.filter((it) => it.kind === 'message')).toEqual([])
    expect(loggedTurn.unknownBlocked).toBe(0)
    expect(blockedRequests(loggedTurn.items)).toEqual([
      {
        key: 'command(git push)',
        rule: 'command(git push)',
        tool: 'run_command',
      },
    ])

    const unloggedTurn = await turnResult(silentGitPush)
    expect(notices(unloggedTurn.items)).toEqual([])
    expect(unloggedTurn.unknownBlocked).toBe(1)
    expect(blockedRequests(unloggedTurn.items)).toEqual([])

    const twoSilentTurn = await turnResult([
      init('conv-2'),
      toolStep(1, 'run_command', { CommandLine: 'rm -f probe.txt' }),
      toolStep(2, 'run_command', { CommandLine: 'git status' }),
      deniedCommand,
    ], refusalLine('conv-2', 1))
    expect(notices(twoSilentTurn.items)).toEqual([])
    expect(twoSilentTurn.unknownBlocked).toBe(0)
    expect(blockedRequests(twoSilentTurn.items)).toEqual([
      {
        key: 'command(rm -f probe.txt)',
        rule: 'command(rm -f probe.txt)',
        tool: 'run_command',
      },
    ])

    const deniedBeforeLaterCommands = fixture([[
      init('conv-4'),
      ...[
        ['bun run test spec.ts', 'user denied permission to run command'],
        ['bun run typecheck'],
        ['bun run lint', 'context canceled'],
      ].map(([CommandLine, error], i) =>
        toolStep(i + 1, 'run_command', undefined, {
          ...(error ? { state: 'ERROR' } : {}),
          tool_info: { parameters: { CommandLine }, ...(error ? { error: { message: error } } : {}) },
        })),
      result({
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    ]])
    deniedBeforeLaterCommands.start = { ...deniedBeforeLaterCommands.start, env: withProse.start.env }
    const drivenDenied = await driveFlow(deniedBeforeLaterCommands, flow())
    const taskDenied = applyEvents(goldenInput(deniedBeforeLaterCommands).start, drivenDenied.events)
    expect(blockedRequests((taskDenied.items ?? []) as BlockedItem[])).toEqual([
      {
        key: 'command(bun run test spec.ts)',
        rule: 'command(bun run test spec.ts)',
        tool: 'run_command',
      },
    ])
    expect(calls).toEqual([])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('prompts the agent again with only what it can\'t see, for as long as agy keeps refusing', async () => {
  const calls: { url: string; method: string }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' })
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) } as Response
  }))
  try {
    const denied = (step: number, CommandLine: string, usage: object) => [
      init('conv-r'),
      toolStep(step, 'run_command', { CommandLine }),
      result({
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
        usage,
      }),
    ]
    const g = fixture([denied(1, 'git push', { input_tokens: 100, output_tokens: 10 })])
    g.start = { ...g.start, env: { LANDER_API: 'http://api.test', LANDER_PROJECT: 'proj', LANDER_TASK: 'task-1', LANDER_TOKEN: 'tok' } }
    g.later = [{
      chunks: [[
        event('step_update', { step_index: 3, step_type: 'agent_response', state: 'DONE', text_delta: 'I need permission to push.' }),
        result({ response: 'I need permission to push.', usage: { input_tokens: 250, output_tokens: 30 } }),
      ]],
    }]
    const driven = await driveFlow(g, flow(undefined, refusalLine('conv-r', 1)))
    const message = agyRepromptMessage([{ in: 'turn', tool: 'run_command', input: 'git push', seen: false }])
    expect(driven.spawns).toHaveLength(2)
    expect(driven.spawns[1].args.slice(0, 2)).toEqual(['-p', message])
    expect(driven.spawns[1].args).toEqual(expect.arrayContaining(['--conversation', 'conv-r']))
    const task = applyEvents(goldenInput(g).start, driven.events)
    const items = (task.items ?? []) as { kind: string; text?: string }[]
    expect(items.map((it) => [it.kind, it.text])).toEqual([
      ['tool', undefined],
      ['reprompt', message],
      ['message', 'I need permission to push.'],
    ])
    expect(items[1]).toHaveProperty('recoveryReason', 'permission-refused')
    expect(task).toMatchObject({ rides: [expect.objectContaining({ usage: expect.objectContaining({ input: 250, output: 30 }) })] })
    expect(calls).toEqual([])

    const persistent = fixture([denied(1, 'git push', {})])
    persistent.start = g.start
    const laterSteps = [4, 6, 8, 10]
    persistent.later = [
      ...laterSteps.map((step) => ({ chunks: [denied(step, 'git push', {})] })),
      { chunks: [[result({ response: 'I need permission to push.', usage: {} })]] },
    ]
    const log = [1, ...laterSteps].map((step) => refusalLine('conv-r', step)).join('')
    const drivenPersistent = await driveFlow(persistent, flow(undefined, log))
    expect(drivenPersistent.spawns).toHaveLength(6)
    expect(calls).toEqual([])
  } finally {
    vi.unstubAllGlobals()
  }
})

async function driveSubagentRefusal({
  callsAt,
  log,
  deniedActions = [{ action: 'command', display_name: 'Bash' }],
  extraSteps = [subagentStep(2)],
}: {
  callsAt: Date
  log: string
  deniedActions?: { action: string; display_name: string }[]
  extraSteps?: string[]
}) {
  vi.setSystemTime(callsAt)
  const g = fixture([[
    init('conv-s'),
    ...extraSteps,
    result({ response: 'Done', denied_actions: deniedActions }),
  ]])
  g.later = [{ chunks: [[result({ response: 'Done' })]] }]
  const driven = await driveFlow(g, flow(undefined, log))
  const task = applyEvents(goldenInput(g).start, driven.events)
  const items = (task.items ?? []) as (BlockedItem & { text?: string })[]
  const notices = items.filter((it) => it.kind === 'notice').map((it) => it.text)
  return {
    spawns: driven.spawns,
    kinds: items.map((it) => it.kind),
    items,
    notices,
    unknownBlocked:
      (task.rides as { unknownBlocked?: number }[] | undefined)?.[0]?.unknownBlocked ?? 0,
  }
}

it('prompts the agent again for a subagent\'s refusal only when it made no call after it', async () => {
  const refusedAt = new Date(2026, 9, 19, 11, 3, 49, 944)
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const log = refusalLine('sub-conv', 2, refusedAt)
    const extraSteps = [toolStep(3, 'manage_subagents', { Action: 'list' })]

    for (const calls of [extraSteps, [subagentStep(3)]]) {
      const carriedOn = await driveSubagentRefusal({
        callsAt: new Date(refusedAt.getTime() + 1000), log, extraSteps: calls,
      })
      expect(carriedOn.spawns).toHaveLength(1)
      expect(carriedOn.kinds).not.toContain('reprompt')
      expect(carriedOn.notices).toEqual([])
      expect(carriedOn.unknownBlocked).toBe(1)
      expect(blockedRequests(carriedOn.items)).toEqual([])
    }

    const stopped = await driveSubagentRefusal({ callsAt: new Date(refusedAt.getTime() - 1000), log, extraSteps })
    expect(stopped.spawns).toHaveLength(2)
    expect(stopped.spawns[1].args.slice(0, 2)).toEqual([
      '-p', agyRepromptMessage([{ in: 'subagent', action: 'Bash', conversation: 'sub-conv' }]),
    ])
  } finally {
    vi.useRealTimers()
  }
})

it('checks every logged subagent refusal when denied_actions deduplicates them', async () => {
  const callsAt = new Date(2026, 9, 19, 11, 3, 49, 944)
  const before = new Date(callsAt.getTime() - 2000)
  const earlier = new Date(callsAt.getTime() - 1000)
  const after1 = new Date(callsAt.getTime() + 1000)
  const after2 = new Date(callsAt.getTime() + 2000)
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const secondAfter = await driveSubagentRefusal({
      callsAt,
      log: refusalLine('sub-1', 2, before) + refusalLine('sub-2', 3, after1),
    })
    expect(secondAfter.notices).toEqual([])
    expect(secondAfter.unknownBlocked).toBe(1)
    expect(secondAfter.spawns).toHaveLength(2)
    expect(secondAfter.spawns[1].args.slice(0, 2)).toEqual([
      '-p', agyRepromptMessage([{ in: 'subagent', action: 'Bash', conversation: 'sub-2' }]),
    ])

    const allBefore = await driveSubagentRefusal({
      callsAt,
      log: refusalLine('sub-1', 2, before) + refusalLine('sub-2', 3, earlier),
    })
    expect(allBefore.notices).toEqual([])
    expect(allBefore.unknownBlocked).toBe(1)
    expect(allBefore.spawns).toHaveLength(1)

    const bothAfter = await driveSubagentRefusal({
      callsAt,
      log: refusalLine('sub-1', 2, after1) + refusalLine('sub-2', 3, after2),
    })
    expect(bothAfter.notices).toEqual([])
    expect(bothAfter.unknownBlocked).toBe(1)
    expect(bothAfter.spawns).toHaveLength(2)
    expect(bothAfter.spawns[1].args.slice(0, 2)).toEqual([
      '-p', agyRepromptMessage([
        { in: 'subagent', action: 'Bash', conversation: 'sub-1' },
        { in: 'subagent', action: 'Bash', conversation: 'sub-2' },
      ]),
    ])

    const mixedActions = await driveSubagentRefusal({
      callsAt,
      deniedActions: [{ action: 'command', display_name: 'Bash' }, { action: 'write_file', display_name: 'WriteToFile' }],
      log: refusalLine('sub-1', 2, before) + refusalLine('sub-2', 3, earlier) + refusalLine('sub-3', 4, after1),
    })
    expect(mixedActions.notices).toEqual([])
    expect(mixedActions.unknownBlocked).toBe(2)
    expect(mixedActions.spawns).toHaveLength(2)
    expect(mixedActions.spawns[1].args.slice(0, 2)).toEqual([
      '-p', agyRepromptMessage([{ in: 'subagent', action: 'tool', conversation: 'sub-3' }]),
    ])
  } finally {
    vi.useRealTimers()
  }
})

it('dates a refusal logged before New Year in the year before', () => {
  const refusedAt = new Date(2026, 11, 31, 23, 59, 58, 944)
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 5))
    expect(agyLogRefusals(refusalLine('conv-y', 4, refusedAt))).toEqual([
      { conversation: 'conv-y', step: 4, at: refusedAt.getTime() },
    ])
  } finally {
    vi.useRealTimers()
  }
})

it('reports the model from the debug log before token usage', async () => {
  const usage = { input_tokens: 100, output_tokens: 10 }
  const model = 'Gemini 4 Argon (Medium)'
  const log = `I1108 11:46:28.198640       1 model_config_manager.go:375] Propagating selected model override to backend: label="${model}"\n`
  const g = fixture([[init('conv-m')], [result({ usage })]])
  const { events } = await driveFlow(g, flow(undefined, log))
  expect(events.find((event) => event.kind === 'update')).toMatchObject({
    drivingModel: model,
    usageChanged: false,
  })
  expect(applyEvents(goldenInput(g).start, events)).toMatchObject({
    rides: [{ model, usage: { input: 100, output: 10 } }],
  })
  const withoutLog = await driveFlow(g, flow())
  expect(applyEvents(goldenInput(g).start, withoutLog.events).rides)
    .toEqual([expect.not.objectContaining({ model: expect.anything() })])
})

it('records the installed agy version on the ride', async () => {
  const g = fixture([[init('conv-v'), result()]])
  const driven = await driveFlow(g, makeFlow({
    taskPromptTemplate: 'Task {{id}}.', readProjectDoc: () => undefined, geminiConfigDir,
    readCliVersion: async () => '1.4.6',
  }))
  expect(applyEvents(goldenInput(g).start, driven.events).rides).toEqual([expect.objectContaining({ cliVersion: '1.4.6' })])
})

it('states each kind of refusal the agent can\'t place for itself, and nothing about ones it saw', () => {
  expect(agyRepromptMessage([
    { in: 'turn', tool: 'run_command', input: 'echo seen', seen: true },
    { in: 'subagent', action: 'Bash', conversation: 'sub-1' },
    { in: 'unknown', action: 'WriteToFile' },
  ])).toBe([
    '[lander] Antigravity ended your turn because it refused 3 calls needing a permission the user has not granted. No allow rule covered those calls; your goal may still be fine. You may reach it with a command the user has already allowed for that purpose, but not by running a refused command through another shell, interpreter, script, or wrapper.',
    '- A Bash call by your subagent (conversation sub-1) was refused.',
    '- Antigravity did not say which WriteToFile call it refused.',
  ].join('\n'))
  expect(agyRepromptMessage([{ in: 'subagent', action: 'Bash', conversation: 'sub-1' }])).toBe([
    '[lander] Your turn ended after Antigravity refused a call needing a permission the user has not granted. No allow rule covered that call; your goal may still be fine. You may reach it with a command the user has already allowed for that purpose, but not by running the refused command through another shell, interpreter, script, or wrapper.',
    '- A Bash call by your subagent (conversation sub-1) was refused.',
  ].join('\n'))
  expect(agyRepromptMessage([{ in: 'turn', tool: 'run_command', input: 'git push', seen: false }])).toBe([
    '[lander] Antigravity ended your turn because it refused a call needing a permission the user has not granted. No allow rule covered that call; your goal may still be fine. You may reach it with a command the user has already allowed for that purpose, but not by running the refused command through another shell, interpreter, script, or wrapper.',
    '- Your run_command call `git push` was refused. Its result says it was canceled.',
  ].join('\n'))
})

it('persists project grants via onGrant into the same lander-<hash>.json used by onTurn across worktrees', async () => {
  const rootDir = path.join(geminiConfigDir, 'workspace')
  const worktreeDir = path.join(rootDir, '.worktrees', 'task-1')
  mkdirSync(worktreeDir, { recursive: true })

  await onGrant(undefined, {
    projectPath: rootDir,
    rule: 'command(echo unlisted-probe)',
    geminiConfigDir,
  })
  await onGrant(undefined, {
    projectPath: rootDir,
    rule: 'command(echo unlisted-probe)',
    geminiConfigDir,
  })

  const g = fixture([[result()]])
  g.input = { root: rootDir, cwd: worktreeDir, checkout: worktreeDir }
  const driven = await driveFlow(g, flow())
  const expectedProjectId = agyProjectId(rootDir)
  expect(driven.spawns[0].args).toEqual(
    expect.arrayContaining(['--project', expectedProjectId]),
  )

  const projectConfig = JSON.parse(
    readFileSync(agyProjectFile(rootDir, geminiConfigDir), 'utf8'),
  )
  expect(projectConfig).toEqual({
    id: expectedProjectId,
    name: 'workspace',
    projectResources: {},
    permissionGrants: {
      permissionGrants: {
        allow: ['command(lander)', 'command(echo unlisted-probe)'],
      },
      v2Migrated: true,
    },
  })
})

it('resumes without redelivering unchanged instructions and redelivers changed documents', async () => {
  const first = await driveFlow(fixture([[init('conversation-1'), result()]]), flow())
  const afterFirst = applyEvents(goldenInput(fixture()).start, first.events)
  const g = fixture([[result()]], afterFirst.flowState as Record<string, unknown>)
  const resumed = await driveFlow(g, flow())
  expect(resumed.spawns[0].args).toContain('--conversation')
  expect(resumed.spawns[0].args).toContain('conversation-1')
  expect(resumed.spawns[0].args[1]).toBe('do the thing')
  const changed = await driveFlow(g, flow('Updated instructions'))
  expect(changed.spawns[0].args[1]).toContain(projectDocBlock('Updated instructions'))
  expect(patches(changed.events)).toContainEqual(expect.objectContaining({ path: ['landerDoc'], value: deliveryDigest('Updated instructions') }))
})

it('does not acknowledge prompt delivery when the provider fails before consuming it', async () => {
  const driven = await driveFlow(fixture([['not json', event('init', {}), result({ status: 'ERROR', response: '' })]]), flow())
  expect(driven.result.exitCode).toBe(1)
  expect(patches(driven.events)).toEqual([])
})

it('ignores a stale result.error when a turn completes or reprompts past an earlier error step', async () => {
  const staleError = 'API error (attempt 2): write: broken pipe'
  const errorResult = (response: string, extra: Record<string, unknown> = {}) =>
    result({ status: 'ERROR', error: staleError, response, ...extra })
  const agyErrorStderr = (errorIdSuffix: string) =>
    `error: ${staleError}\nAGY_ERROR: {"short_error":"${staleError}","retryable":true,"error_id":"6ee398ff-fb0a-4a53-9ff0-ab55b46b2aa1-${errorIdSuffix}"}\n${staleError}\n`
  const refusedTurn = (errorIdSuffix: string) => {
    const f = fixture([[
      init('conv-stale'),
      toolStep(195, 'run_command', { CommandLine: 'git status' }),
      toolStep(198, 'run_command', undefined, {
        state: 'ERROR',
        tool_info: {
          parameters: { CommandLine: 'bin/lander view BdcYNltSIS' },
          error: { message: 'user denied permission to run command' },
        },
      }),
      errorResult('', {
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    ]])
    f.exitCode = 3
    f.stderrChunks = [agyErrorStderr(errorIdSuffix)]
    return f
  }

  const completedReply = await driveFlow(fixture([[
    init('conv-stale'),
    response(201, 'All done.'),
    errorResult('All done.'),
  ]]), flow())
  expect(completedReply.result).toEqual({ exitCode: 0, stderr: '' })

  const completedTool = await driveFlow(fixture([[
    init('conv-stale'),
    toolStep(202, 'run_command', { CommandLine: 'lander land' }),
    errorResult(''),
  ]]), flow())
  expect(completedTool.result).toEqual({ exitCode: 0, stderr: '' })

  const midTurnFailure = await driveFlow(fixture([[
    init('conv-stale'),
    response(10, 'Starting tool.'),
    toolStep(11, 'run_command', { CommandLine: 'git status' }, { state: 'ACTIVE' }),
    errorResult('Starting tool.'),
  ]]), flow())
  expect(midTurnFailure.result).toEqual({ exitCode: 1, stderr: '', error: staleError })

  for (const suffix of ['44', '184-2010']) {
    const refusedWithStaleError = refusedTurn(suffix)
    refusedWithStaleError.later = [{
      chunks: [[
        init('conv-stale'),
        response(201, 'Completed after reprompt.'),
        errorResult('Completed after reprompt.'),
      ]],
    }]
    const reprompted = await driveFlow(refusedWithStaleError, flow())
    expect(reprompted.spawns).toHaveLength(2)
    expect(reprompted.result).toEqual({ exitCode: 0, stderr: '' })
  }

  const failedAtRefusal = await driveFlow(refusedTurn('198'), flow())
  expect(failedAtRefusal.spawns).toHaveLength(1)
  expect(failedAtRefusal.result.exitCode).toBe(3)
})

it('shows a finished message at once, not when the next step arrives', async () => {
  const driven = await driveFlow(fixture([
    [init('conv-wait'), subagentStep(2), response(3, 'Waiting for the subagent.')],
    [response(5, 'It reported.'), result({ response: 'Waiting for the subagent.It reported.' })],
  ]), flow())
  const texts = driven.events.flatMap((e) => e.kind === 'update'
    ? [(e.steps ?? []).filter((s) => s.kind === 'text').map((s) => s.text)]
    : [])
  expect(texts.filter((t) => t.length)).toEqual([['Waiting for the subagent.'], ['It reported.']])
})

it('emits intermediate text, terminal tool errors, and does not duplicate concatenated result.response', async () => {
  const g = fixture([[
    event('step_update', { step_index: 1, step_type: 'agent_response', text_delta: 'Checking' }),
    event('step_update', { step_index: 1, step_type: 'agent_response', text_delta: ' now' }),
    event('step_update', { step_index: 2, step_type: 'tool', state: 'ERROR', tool_info: { name: 'run_command', error: { message: 'Command failed' } } }),
    event('step_update', { step_index: 3, step_type: 'agent_response', text_delta: 'Finished' }),
    result({ response: 'Checking nowFinished' }),
  ]])
  const driven = await driveFlow(g, flow())
  expect(steps(driven.events).filter((step) => step.kind === 'text').map((step) => step.text)).toEqual(['Checking now', 'Finished'])
  expect(steps(driven.events)).toContainEqual(expect.objectContaining({ kind: 'tool_result', isError: true, text: 'Command failed' }))
  expect(driven.events).toContainEqual(expect.objectContaining({ kind: 'update', finalText: 'Finished' }))
})

