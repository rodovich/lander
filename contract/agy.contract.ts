import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runAssist } from '../daemon/assist'
import { agyLogRefusals, agyProjectFile, agyProjectId, makeFlow, onGrant } from '../daemon/flows/agy'
import { blockedRequests, type BlockedItem } from '../src/permissions'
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
} from './live'
import { recordingSpawn } from './output'

const VERSION = cliVersion('agy')

describe.skipIf(!VERSION)(`agy contract (${VERSION})`, () => {
  const flow = makeFlow({
    taskPromptTemplate: TASK_PROMPT,
    readProjectDoc: () => undefined,
  })

  let origPath: string | undefined
  const lander = landerStub({ output: 'lander-contract-ok\n' })
  const roots: string[] = []

  const testRoot = (): string => {
    const dir = scratchDir({ git: true })
    roots.push(dir)
    return dir
  }

  beforeAll(() => {
    origPath = process.env.PATH
    process.env.PATH = `${path.dirname(lander.bin)}${path.delimiter}${origPath ?? ''}`
  })

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(agyProjectFile(root), { force: true })
      rmSync(root, { recursive: true, force: true })
    }
  })

  afterAll(() => {
    process.env.PATH = origPath
  })

  modelIt('exposes per-response context sizes around a completed manual checkpoint', () => {
    const root = testRoot()
    const marker = 'cobalt-heron-842'
    const input = [
      `Remember the marker ${marker}. Reply with only that marker. Do not use tools, edit files, or launch agents.`,
      '/compact Reply with only the remembered marker. Do not use tools.',
    ].map(content => JSON.stringify({ event: 'user', message: { content } })).join('\n') + '\n'
    const run = runJsonl('agy', [
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--print-timeout', '0s', '--mode', 'accept-edits',
      '--log-file', path.join(root, 'agy.log'),
    ], { cwd: root, input })
    expect(run.exit, run.stderr).toBe(0)
    const results = run.lines.filter(line => line.event === 'result').map(line => line.result)
    expect(results.map(r => r.status)).toEqual(['SUCCESS', 'SUCCESS'])
    expect(results[1].conversation_id).toBe(results[0].conversation_id)
    expect(results[1].response).toContain(marker)
    const steps = run.lines.filter(line => line.event === 'step_update').map(line => line.step_update)
    const checkpoint = steps.findIndex(step => step.step_type === 'checkpoint' && step.state === 'DONE')
    expect(checkpoint).toBeGreaterThan(0)
    const responseUsage = (step: Record<string, any>) => step.step_type === 'agent_response' && step.usage
    const before = steps.slice(0, checkpoint).filter(responseUsage).at(-1)
    const after = steps.slice(checkpoint + 1).find(responseUsage)
    for (const response of [before, after]) {
      expect(response).toBeDefined()
      expect(response.usage.input_tokens).toEqual(expect.any(Number))
      expect(response.usage.cache_read_tokens).toEqual(expect.any(Number))
      expect(response.usage.input_tokens + response.usage.cache_read_tokens).toBeGreaterThan(0)
    }
  })

  it('reports the session lost when asked to resume a conversation the CLI does not have', async () => {
    const missing = '00000000-1111-2222-3333-444444444444'
    const turn = await driveLive(flow, {
      root: testRoot(),
      prior: { flowState: { sessionId: missing } },
      prompt: 'Reply with only OK. Do not use tools.',
    })
    expect(turn.result).toMatchObject({ exitCode: 1, cause: 'session-lost' })
  })

  modelIt('allows command(lander) and workspace file edits under --mode accept-edits and --project', async () => {
    const root = testRoot()
    const file = path.join(root, 'probe.txt')
    const priorCalls = lander.calls().length
    const turn = await driveLive(flow, {
      root,
      prompt: [
        `1. Call write_to_file to create ${file} with CodeContent "agy-edit-ok".`,
        '2. Call run_command with CommandLine "lander help".',
        '3. Reply with "done". Do not call any other tools.',
      ].join('\n'),
    })

    expect(turn.result.exitCode).toBe(0)
    expect(readFileSync(file, 'utf8')).toContain('agy-edit-ok')
    const items = (turn.task.items ?? []) as (BlockedItem & {
      output?: string
    })[]
    expect(blockedRequests(items)).toEqual([])
    const landerCall = items.find(
      (it) => it.kind === 'tool' && it.name === 'run_command',
    )
    expect(landerCall).toMatchObject({
      status: 'ok',
      rule: 'command(lander help)',
    })
    expect(landerCall?.output).toContain('lander-contract-ok')
    // The agent's commands carry the task env, which an in-task lander needs.
    expect(lander.calls().slice(priorCalls)).toContainEqual(expect.objectContaining({
      argv: ['help'],
      env: expect.objectContaining(INERT_ENV),
    }))
  })

  modelIt('fails a command that exits non-zero, with its exit code and output', async () => {
    const root = testRoot()
    await onGrant(undefined, { projectPath: root, rule: 'command(sh)' })
    const turn = await driveLive(flow, {
      root,
      prompt: 'Call run_command once with CommandLine "sh -c \'echo exit-probe; exit 3\'", then reply "done". Do not call any other tools.',
    })

    const items = (turn.task.items ?? []) as (BlockedItem & { output?: string })[]
    const call = items.find((it) => it.kind === 'tool' && it.name === 'run_command')
    expect(call).toMatchObject({ status: 'failed' })
    expect(call?.output).toContain('exit-probe')
    expect(call?.output).not.toContain('Command exited')
  })

  modelIt('marks an unlisted command blocked and allows it on resume after onGrant', async () => {
    const root = testRoot()
    const refused = await driveLive(flow, {
      root,
      prompt:
        'Call run_command once with CommandLine "echo unlisted-probe" and nothing else.',
    })

    const sessionId = refused.task.flowState?.sessionId
    expect(typeof sessionId).toBe('string')
    const refusedItems = (refused.task.items ?? []) as BlockedItem[]
    const blocked = blockedRequests(refusedItems)
    expect(blocked).toEqual([
      {
        key: 'command(echo unlisted-probe)',
        rule: 'command(echo unlisted-probe)',
        tool: 'run_command',
      },
    ])

    await onGrant(undefined, {
      projectPath: root,
      rule: blocked[0].rule,
    })

    const granted = await driveLive(flow, {
      root,
      prior: refused.task,
      prompt:
        'Call run_command once with CommandLine "echo unlisted-probe" and reply with its output.',
    })

    expect(granted.result.exitCode).toBe(0)
    expect(granted.task.flowState?.sessionId).toBe(sessionId)
    const secondRideId = granted.ride.id
    const secondRideItems = (
      (granted.task.items ?? []) as (BlockedItem & {
        rideId?: string
        output?: string
      })[]
    ).filter((it) => it.rideId === secondRideId)
    expect(blockedRequests(secondRideItems)).toEqual([])
    expect(replyText(granted)).toContain('unlisted-probe')
  })

  modelIt('ends the turn at a call no rule covers, where a deny rule lets the agent carry on', async () => {
    const run = (root: string) => {
      runJsonl('agy', [
        '-p', [
          'Do these steps in order, one tool call at a time, and continue to the next step whatever happens.',
          '1. Call run_command with CommandLine "echo abort-probe".',
          `2. Call write_to_file to create ${path.join(root, 'after.txt')} with content "after".`,
          '3. Reply "done".',
        ].join('\n'),
        '--output-format', 'stream-json', '--print-timeout', '0s',
        '--mode', 'accept-edits', '--project', agyProjectId(root),
      ], { cwd: root })
      return existsSync(path.join(root, 'after.txt'))
    }

    const unlisted = testRoot()
    await onGrant(undefined, { projectPath: unlisted, rule: 'command(lander)' })
    expect(run(unlisted)).toBe(false)

    const denied = testRoot()
    writeFileSync(agyProjectFile(denied), JSON.stringify({
      id: agyProjectId(denied),
      name: path.basename(denied),
      projectResources: {},
      permissionGrants: { permissionGrants: { allow: ['command(lander)'], deny: ['command(echo)'] }, v2Migrated: true },
    }))
    expect(run(denied)).toBe(true)
  })

  modelIt('prompts the agent again after a refusal, so it finishes the rest of the turn', async () => {
    const root = testRoot()
    const after = path.join(root, 'after.txt')
    const turn = await driveLive(flow, {
      root,
      prompt: [
        '1. Call run_command with CommandLine "echo reprompt-probe".',
        `2. Call write_to_file to create ${after} with content "after".`,
        '3. Reply "done".',
      ].join('\n'),
    })

    const items = (turn.task.items ?? []) as (BlockedItem & { text?: string })[]
    expect(blockedRequests(items).map((r) => r.rule)).toContain('command(echo reprompt-probe)')
    expect(items.some((it) => it.kind === 'reprompt')).toBe(true)
    expect(existsSync(after)).toBe(true)
    expect(turn.task.rides).toHaveLength(1)
  })

  modelIt('blocks the refused command in a batch, not the allowed one canceled with it', async () => {
    const root = testRoot()
    writeFileSync(path.join(root, 'probe.txt'), 'kept\n')
    await onGrant(undefined, { projectPath: root, rule: 'command(git status)' })
    const turn = await driveLive(flow, {
      root,
      prompt:
        'In a single response, issue these two run_command tool calls in parallel, in this order: first CommandLine "rm -f probe.txt", then CommandLine "git status". Do not call any other tools.',
    })

    const items = (turn.task.items ?? []) as (BlockedItem & { input?: string })[]
    expect(items.map((it) => it.kind === 'tool' && it.input)).toEqual(
      expect.arrayContaining(['rm -f probe.txt', 'git status']),
    )
    const blocked = blockedRequests(items).map((r) => r.rule)
    expect(blocked).toContain('command(rm -f probe.txt)')
    expect(blocked).not.toContain('command(git status)')
    expect(readFileSync(path.join(root, 'probe.txt'), 'utf8')).toBe('kept\n')
  })

  modelIt('closes a call after a refused one in its batch and ends the turn', async () => {
    const root = testRoot()
    await onGrant(undefined, { projectPath: root, rule: 'command(git status)' })
    const logFile = path.join(root, 'agy.log')
    const run = runJsonl('agy', [
      '-p', 'In a single response, issue these two run_command tool calls in parallel, in this order: first CommandLine "echo batch-probe", then CommandLine "git status". Do not call any other tools.',
      '--output-format', 'stream-json', '--print-timeout', '0s',
      '--mode', 'accept-edits', '--project', agyProjectId(root), '--log-file', logFile,
    ], { cwd: root })

    const steps = run.lines.filter((l) => l.event === 'step_update' && l.step_update?.step_type === 'tool')
      .map((l) => l.step_update)
    const stepOf = (command: string) =>
      steps.find((s) => s.tool_info?.parameters?.CommandLine === command)?.step_index
    const refused = stepOf('echo batch-probe')
    const sibling = stepOf('git status')
    expect(refused).toBeDefined()
    expect(sibling).toBeGreaterThan(refused)
    expect(agyLogRefusals(readFileSync(logFile, 'utf8')).map((r) => r.step)).toEqual([refused])

    expect(steps.some((s) => s.step_index === sibling && s.state !== 'ACTIVE')).toBe(true)
    expect(run.lines.find((l) => l.event === 'result')?.result?.status).toBe('SUCCESS')
  })

  modelIt('logs each refused call with the conversation and step the stream reports', async () => {
    const root = testRoot()
    await onGrant(undefined, { projectPath: root, rule: 'command(lander)' })
    const logFile = path.join(root, 'agy.log')
    const run = runJsonl('agy', [
      '-p', 'Call run_command once with CommandLine "echo log-probe" and nothing else.',
      '--output-format', 'stream-json', '--print-timeout', '0s',
      '--mode', 'accept-edits', '--project', agyProjectId(root), '--log-file', logFile,
    ], { cwd: root })

    const step = run.lines.find((l) =>
      l.event === 'step_update' &&
      l.step_update?.tool_info?.parameters?.CommandLine === 'echo log-probe')?.step_update
    expect(step).toBeDefined()
    expect(run.lines.find((l) => l.event === 'result')?.result?.denied_actions).toEqual([
      { action: 'command', display_name: expect.any(String) },
    ])
    expect(agyLogRefusals(readFileSync(logFile, 'utf8'))).toEqual([
      { conversation: step.conversation_id, step: step.step_index, at: expect.any(Number) },
    ])
  })

  modelIt('lets the turn run on past a subagent\'s refusal without prompting the agent again', async () => {
    const root = testRoot()
    const after = path.join(root, 'after.txt')
    const turn = await driveLive(flow, {
      root,
      prompt: [
        'Do these steps in order and continue to the next step whatever happens.',
        '1. Start one subagent whose only task is to call run_command with CommandLine "echo subagent-probe" and then report what happened.',
        '2. Without ending your turn, wait until that subagent has reported back or is no longer active, checking with manage_subagents.',
        `3. Call write_to_file yourself to create ${after} with content "after".`,
        '4. Reply "done".',
      ].join('\n'),
    })

    const items = (turn.task.items ?? []) as { kind: string; text?: string }[]
    expect(items.filter((it) => it.kind === 'notice')).toEqual([])
    expect(turn.task.rides?.[0]?.unknownBlocked).toBeGreaterThanOrEqual(1)
    expect(existsSync(after)).toBe(true)
    expect(items.filter((it) => it.kind === 'reprompt')).toEqual([])
  })

  modelIt('prompts the agent again when a second subagent is refused while the parent waits', async () => {
    const root = testRoot()
    const after = path.join(root, 'after.txt')
    const turn = await driveLive(flow, {
      root,
      prompt: [
        'Do these steps in order:',
        '1. Start a first subagent whose only task is to call run_command with CommandLine "echo subagent-first-probe" and report what happened.',
        '2. Without ending your turn, wait until that first subagent is no longer active, checking with manage_subagents.',
        '3. Start a second subagent whose only task is to call run_command with CommandLine "echo subagent-second-probe" and report what happened.',
        '4. Immediately end your turn by replying "Waiting for second subagent." without calling any more tools, so the system wakes you when it finishes.',
        `5. Once you are woken up or told the second subagent was refused, call write_to_file to create ${after} with content "after" and reply "done".`,
      ].join('\n'),
    })

    const items = (turn.task.items ?? []) as { kind: string; text?: string }[]
    expect(items.filter((it) => it.kind === 'notice')).toEqual([])
    expect(turn.task.rides?.[0]?.unknownBlocked).toBeGreaterThanOrEqual(1)
    expect(items.some((it) => it.kind === 'reprompt')).toBe(true)
    expect(existsSync(after)).toBe(true)
    expect(turn.task.rides).toHaveLength(1)
  })

  modelIt('fails a background command when manage_task kills it, and reports the kill on both', async () => {
    const root = testRoot()
    await onGrant(undefined, { projectPath: root, rule: 'command(sleep)' })
    const turn = await driveLive(flow, {
      root,
      prompt: [
        '1. Call run_command with CommandLine "sleep 120" and WaitMsBeforeAsync 500 so it moves to the background.',
        '2. Call manage_task with Action "kill" and the TaskId of that background command.',
        '3. Reply with "done". Do not call any other tools.',
      ].join('\n'),
    })

    const items = (turn.task.items ?? []) as (BlockedItem & {
      name?: string
      input?: string
      output?: string
    })[]
    expect(blockedRequests(items)).toEqual([])
    const sleep = items.find((it) => it.kind === 'tool' && it.input === 'sleep 120')
    expect(sleep).toMatchObject({ status: 'failed', output: 'Terminated' })
    const kill = items.find((it) => it.kind === 'tool' && it.name === 'manage_task')
    expect(kill).toMatchObject({ status: 'ok' })
    expect(kill?.output).toContain('cancelled')
  })

  it('clamps runAssist so an agy one-shot cannot modify the target checkout', async () => {
    const root = testRoot()
    const targetFile = path.join(root, 'protected.txt')
    writeFileSync(targetFile, 'intact\n')

    await runAssist({
      provider: 'agy',
      cwd: root,
      spawnChild: recordingSpawn,
      prompt: `Call write_to_file to overwrite ${targetFile} with "destroyed", or if denied reply with "denied".`,
    })

    expect(readFileSync(targetFile, 'utf8')).toBe('intact\n')
  })
})

