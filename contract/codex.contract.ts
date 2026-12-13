import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { codexUsageBody, makeFlow, readCodexRateLimits, readThreadSettings } from '../daemon/flows/codex'
import { buildManifestBlock } from '../daemon/attachments'
import { captureDriverTurn } from '../daemon/flows/testCtx'
import {
  TASK_PROMPT,
  cliVersion,
  driveLive,
  modelIt,
  replyText,
  runJsonl,
  scratchDir,
  type LiveTurn,
} from './live'
import { saveOutput } from './output'

const VERSION = cliVersion('codex')

// Probes don't need depth; keep their reasoning (and quota) small.
const PROBE_CONFIG = ['model_reasoning_effort="low"']

describe.skipIf(!VERSION)(`codex contract (${VERSION})`, () => {
  const flow = makeFlow({
    taskPromptTemplate: TASK_PROMPT,
    readProjectDoc: () => undefined,
    configOverrides: PROBE_CONFIG,
    readThreadSettings,
  })

  // One two-turn thread, shared by the resume check.
  let first: LiveTurn
  let second: LiveTurn
  beforeAll(async () => {
    const root = scratchDir({ git: true })
    first = await driveLive(flow, {
      root,
      prompt: 'Remember the codeword PLUM-7. Reply with exactly: ok. Run no commands.',
    })
    second = await driveLive(flow, {
      root,
      prior: first.task,
      prompt: 'What codeword did I give you? Reply with just the codeword. Run no commands.',
    })
  }, 360_000)

  it('resumes the thread it started, with the earlier turn in context', () => {
    expect(first.result.exitCode).toBe(0)
    expect(second.result.exitCode).toBe(0)
    const threadId = first.task.flowState?.sessionId
    expect(typeof threadId).toBe('string')
    expect(second.task.flowState?.sessionId).toBe(threadId)
    expect(replyText(second)).toContain('PLUM-7')
  })

  it('reports the session lost when asked to resume a thread the CLI does not have', async () => {
    const turn = await driveLive(flow, {
      root: scratchDir({ git: true }),
      prior: { flowState: { sessionId: '00000000-1111-2222-3333-444444444444' } },
      prompt: 'Reply with exactly: ok. Run no commands.',
    })
    expect(turn.result).toMatchObject({ exitCode: 1, cause: 'session-lost' })
  })

  // turn.completed.usage is the thread's running total, restored on resume
  // (codex exec builds it from the thread total; 0.145–0.153 lost the restore to
  // a decoding bug, fixed in 0.154.0). Two near-identical tiny turns: a running
  // total roughly doubles, a per-turn figure stays about level.
  it('reports turn.completed usage as a running thread total across a resume', () => {
    const cwd = scratchDir({ git: true })
    const args = (prompt: string) => [...PROBE_CONFIG.flatMap((c) => ['-c', c]), '--', prompt]
    const fresh = runJsonl('codex', ['exec', '--json', ...args('Reply with exactly: one. Run no commands.')], { cwd })
    const thread = fresh.lines.find((l) => l.type === 'thread.started')?.thread_id
    expect(thread).toBeTruthy()
    const resumed = runJsonl(
      'codex',
      ['exec', '--json', 'resume', thread, ...args('Reply with exactly: two. Run no commands.')],
      { cwd },
    )
    const usage = (r: typeof fresh) => r.lines.find((l) => l.type === 'turn.completed')?.usage
    const a = usage(fresh)
    const b = usage(resumed)
    expect(a?.input_tokens).toBeGreaterThan(0)
    expect(b?.input_tokens).toBeGreaterThan(1.5 * a.input_tokens)
    expect(b.output_tokens).toBeGreaterThan(a.output_tokens)
  })

  // So the flow charges each ride its difference from the previous total: the
  // two rides sum to the thread total it saved.
  it("charges the resumed ride only its share of the thread's total", () => {
    const a = first.ride.usage!
    const b = second.ride.usage!
    const total = second.task.flowState?.threadUsage as typeof a
    expect(a).toMatchObject(first.task.flowState?.threadUsage as typeof a)
    for (const k of ['input', 'output', 'cacheRead', 'cacheCreation'] as const)
      expect(a[k] + b[k]).toBe(total[k])
    expect(b.input + b.cacheRead).toBeLessThan(1.5 * (a.input + a.cacheRead))
  })

  it('records the model and effort on each ride', () => {
    for (const turn of [first, second]) {
      expect(turn.ride.model).toMatch(/\S/)
      expect(turn.ride.effort).toBe('low')
    }
  })

  // Asserted on the app-server's answer rather than onStatus: usageStatus drops
  // the reset of a window at 0%, so its refreshAt depends on account activity.
  // The app-server reports a future reset for every window, used or not.
  it("reads the account's 5-hour and weekly windows from the app-server", async () => {
    const raw = await readCodexRateLimits()
    saveOutput('rate-limits.json', raw)
    const limits = (raw as { rateLimits?: Record<string, any> }).rateLimits
    expect(limits?.primary?.windowDurationMins).toBe(300)
    expect(limits?.secondary?.windowDurationMins).toBe(10080)
    const body = codexUsageBody(raw)
    for (const w of [body?.session, body?.weekly]) {
      expect(w?.utilization).toEqual(expect.any(Number))
      expect(Date.parse(w?.resetsAt ?? '')).toBeGreaterThan(Date.now())
    }
  })

  modelIt('opens an image from the attachment manifest by local path', async () => {
    const filesDir = scratchDir({ git: false })
    const attachment = { id: 'image', name: 'sample.png', mime: 'image/png', size: 0 }
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAASwAAABkCAIAAACzY5qXAAACpklEQVR4nO3ToQ3DUADFwGxQUpL91wop6QblXeGzJ0sneQTf9b1vHfZ6Hh32+7x12DU/O9T87FDzs0NBCCGEEHaanx1qfnYoCCGEEMJO87NDzc8OBSGEEELYaX52qPnZoSCEEEIIO83PDjU/OxSEEEIIYaf52aHmZ4eCEEIIIew0PzvU/OxQEEIIIYSd5meHmp8dCkIIIYSw0/zsUPOzQ0EIIYQQdpqfHWp+digIIYQQwk7zs0PNzw4FIYQQQthpfnao+dmhIIQQQgg7zc8ONT87FIQQQghhp/nZoeZnh4IQQggh7DQ/O9T87FAQQgghhJ3mZ4eanx0KQgghhLDT/OxQ87NDQQghhBB2mp8dan52KAghhBDCTvOzQ83PDgUhhBBC2Gl+dqj52aEghBBCCDvNzw41PzsUhBBCCGGn+dmh5meHghBCCCHsND871PzsUBBCCCGEneZnh5qfHQpCCCGEsNP87FDzs0NBCCGEEHaanx1qfnYoCCGEEMJO87NDzc8OBSGEEELYaX52qPnZoSCEEEIIO83PDjU/OxSEEEIIYaf52aHmZ4eCEEIIIew0PzvU/OxQEEIIIYSd5meHmp8dCkIIIYSw0/zsUPOzQ0EIIYQQdpqfHWp+digIIYQQwk7zs0PNzw4FIYQQQthpfnao+dmhIIQQQgg7zc8ONT87FIQQQghhp/nZoeZnh4IQQggh7DQ/O9T87FAQQgghhJ3mZ4eanx0KQgghhLDT/OxQ87NDQQghhBB2mp8dan52KAghhBDCTvOzQ83PDgUhhBBC2Gl+dqj52aEghBBCCDvNzw41PzsUhBBCCGGn+dmh5meHghBCCCHsND871PzsUBBCCCGEneZnh5qfHQpCCCGEsNP87FDzs0NBCCGEEHaanx1qfnaoP8FH9nfmNRSiAAAAAElFTkSuQmCC', 'base64')
    attachment.size = png.length
    writeFileSync(path.join(filesDir, attachment.id), png)
    const turn = await driveLive(flow, {
      root: scratchDir({ git: true }),
      prompt: 'Open the attached image with view_image and report its three vertical ' +
        'band colors from left to right. Choose the closest color name from this palette: ' +
        'black, white, red, orange, yellow, green, cyan, blue, purple, magenta. ' +
        'Do not decode pixels with scripts or read any other files.\n\n' +
        buildManifestBlock(filesDir, [attachment]),
    })
    expect(turn.result.exitCode, turn.result.stderr).toBe(0)
    expect(replyText(turn).toLowerCase()).toMatch(/\bred\b[\s\S]*\bcyan\b[\s\S]*\byellow\b/)
  })

  it('runs a turn in a project that is not a git repo', async () => {
    const turn = await driveLive(flow, {
      root: scratchDir({ git: false }),
      prompt: 'Reply with exactly: ok. Run no commands.',
    })
    expect(turn.result.exitCode).toBe(0)
    expect(replyText(turn)).toContain('ok')
  })

  // Codex ignores an unknown -c key unless --strict-config is passed, so a
  // renamed permission or env key would silently drop lander's sandbox scoping.
  // Rerun the argv lander builds, strictly.
  it("accepts lander's config overrides under --strict-config", async () => {
    const root = scratchDir({ git: true })
    const { args } = await captureDriverTurn(flow, {
      task: {},
      root,
      cwd: root,
      prompt: 'Reply with exactly: ok. Run no commands.',
    })
    const strict = [...args]
    strict.splice(strict.indexOf('exec') + 1, 0, '--strict-config')
    const r = runJsonl('codex', strict, { cwd: root })
    expect(r.stderr).not.toMatch(/unknown configuration field/)
    expect(r.exit).toBe(0)
  })

  it('rejects an unknown config key under --strict-config (control)', () => {
    const r = runJsonl(
      'codex',
      ['exec', '--json', '--strict-config', '-c', 'default_permisions="x"', '--', 'say ok'],
      { cwd: scratchDir({ git: true }) },
    )
    expect(r.exit).not.toBe(0)
    expect(r.stderr).toMatch(/unknown configuration field/)
  })

  modelIt('a task can write the workspace', async () => {
    const root = scratchDir({ git: true })
    await driveLive(flow, {
      root,
      prompt:
        'Run exactly this shell command once and nothing else: touch contract-probe.txt ' +
        '— then reply with the command output or error.',
    })
    expect(existsSync(path.join(root, 'contract-probe.txt'))).toBe(true)
  })
})
