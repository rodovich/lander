import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeFlow, readThreadSettings } from '../daemon/flows/codex'
import { captureDriverTurn } from '../daemon/flows/testCtx'
import { TASK_PROMPT, cliVersion, driveLive, modelIt, runJsonl, scratchDir } from './live'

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

  // turn.completed.usage is the thread's running total, restored on resume
  // (codex exec builds it from the thread total; 0.145–0.153 lost the restore to
  // a decoding bug, fixed in 0.154.0), which is why the flow charges each ride
  // its difference from the previous total. Two near-identical tiny turns: a
  // running total roughly doubles, a per-turn figure stays about level.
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
