// The checks every bundled flow shares, run against each flow's real CLI. A
// check for one CLI's own mechanics belongs in that CLI's contract file.

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { runAssist, type AssistProvider } from '../daemon/assist'
import { materializeAttachments } from '../daemon/attachments'
import { FLOW_MODULES } from '../daemon/flows'
import type { ToolItem } from '../server/tasks'
import type { UsageBody } from '../server/usage'
import { BAD_MODEL, FLOW_CONTRACTS } from './flows'
import {
  TASK_PROMPT,
  describeCli,
  driveLive,
  landerStub,
  modelIt,
  replyText,
  scratchDir,
  toolRows,
  type LiveTurn,
} from './live'
import { recordingSpawn, saveOutput } from './output'

it('has a contract for every bundled flow', () => {
  expect(Object.keys(FLOW_CONTRACTS).sort()).toEqual(Object.keys(FLOW_MODULES).sort())
})

// A 300×100 PNG of three vertical bands: red, cyan, yellow.
const BANDS_PNG = 'iVBORw0KGgoAAAANSUhEUgAAASwAAABkCAIAAACzY5qXAAACpklEQVR4nO3ToQ3DUADFwGxQUpL91wop6QblXeGzJ0sneQTf9b1vHfZ6Hh32+7x12DU/O9T87FDzs0NBCCGEEHaanx1qfnYoCCGEEMJO87NDzc8OBSGEEELYaX52qPnZoSCEEEIIO83PDjU/OxSEEEIIYaf52aHmZ4eCEEIIIew0PzvU/OxQEEIIIYSd5meHmp8dCkIIIYSw0/zsUPOzQ0EIIYQQdpqfHWp+digIIYQQwk7zs0PNzw4FIYQQQthpfnao+dmhIIQQQgg7zc8ONT87FIQQQghhp/nZoeZnh4IQQggh7DQ/O9T87FAQQgghhJ3mZ4eanx0KQgghhLDT/OxQ87NDQQghhBB2mp8dan52KAghhBDCTvOzQ83PDgUhhBBC2Gl+dqj52aEghBBCCDvNzw41PzsUhBBCCGGn+dmh5meHghBCCCHsND871PzsUBBCCCGEneZnh5qfHQpCCCGEsNP87FDzs0NBCCGEEHaanx1qfnYoCCGEEMJO87NDzc8OBSGEEELYaX52qPnZoSCEEEIIO83PDjU/OxSEEEIIYaf52aHmZ4eCEEIIIew0PzvU/OxQEEIIIYSd5meHmp8dCkIIIYSw0/zsUPOzQ0EIIYQQdpqfHWp+digIIYQQwk7zs0PNzw4FIYQQQthpfnao+dmhIIQQQgg7zc8ONT87FIQQQghhp/nZoeZnh4IQQggh7DQ/O9T87FAQQgghhJ3mZ4eanx0KQgghhLDT/OxQ87NDQQghhBB2mp8dan52KAghhBDCTvOzQ83PDgUhhBBC2Gl+dqj52aEghBBCCDvNzw41PzsUhBBCCGGn+dmh5meHghBCCCHsND871PzsUBBCCCGEneZnh5qfHQpCCCGEsNP87FDzs0NBCCGEEHaanx1qfnaoP8FH9nfmNRSiAAAAAElFTkSuQmCC'

// The windows a parser read, held to what is true on any account: a used
// window has a future reset. A window at 0% may have none, or one that moves.
function checkWindows(body: UsageBody | null): void {
  const windows = [body?.session, body?.weekly].filter((w) => w !== null && w !== undefined)
  expect(windows.length).toBeGreaterThan(0)
  for (const w of windows) {
    expect(w.utilization).toEqual(expect.any(Number))
    if (w.utilization > 0) expect(Date.parse(w.resetsAt ?? '')).toBeGreaterThan(Date.now())
  }
}

// The turn may leave other rows as well: a model can look around first.
function expectRows(turn: LiveTurn, rows: Partial<ToolItem>[]): void {
  expect(toolRows(turn)).toEqual(
    expect.arrayContaining(rows.map((row) => expect.objectContaining({ status: 'ok', ...row }))),
  )
}

for (const name of Object.keys(FLOW_MODULES)) {
  const contract = FLOW_CONTRACTS[name]
  if (!contract) continue
  await describeCli(name, `${name} flow contract`, () => {
    const lander = landerStub()
    const build = (env?: NodeJS.ProcessEnv) =>
      FLOW_MODULES[name].create({
        landerBin: lander.bin,
        taskPromptTemplate: TASK_PROMPT,
        env: { ...process.env, ...env },
      })
    const flow = build(contract.buildEnv)
    const roots: string[] = []
    const root = (git = true) => {
      const dir = scratchDir({ git })
      roots.push(dir)
      return dir
    }
    afterAll(() => roots.forEach((r) => contract.cleanup?.(r)))

    // One two-turn session, shared by the resume, accounting and model checks.
    let first: LiveTurn
    let second: LiveTurn
    beforeAll(async () => {
      const dir = root()
      first = await driveLive(flow, {
        root: dir,
        prompt: `Remember the codeword PLUM-7. Reply with exactly: ok. ${contract.noTools}`,
      })
      second = await driveLive(flow, {
        root: dir,
        prior: first.task,
        prompt: `What codeword did I give you? Reply with just the codeword. ${contract.noTools}`,
      })
    }, 360_000)

    it('resumes the session it started, with the earlier turn in context', () => {
      expect(first.result.exitCode, first.result.stderr).toBe(0)
      expect(second.result.exitCode, second.result.stderr).toBe(0)
      const sessionId = first.task.flowState?.sessionId
      expect(sessionId).toEqual(expect.any(String))
      expect(second.task.flowState?.sessionId).toBe(sessionId)
      expect(replyText(second)).toContain('PLUM-7')
    })

    it('charges each ride its own share of the session', () => {
      contract.accounting(first, second)
    })

    it('records the model, and the effort where the flow reports one, on each ride', () => {
      for (const turn of [first, second]) {
        expect(turn.ride.model).toMatch(/\S/)
        if (contract.effort) expect(turn.ride.effort).toBe(contract.effort)
      }
    })

    it('reports the session lost when asked to resume one the CLI does not have', async () => {
      const turn = await driveLive(flow, {
        root: root(),
        prior: { flowState: { sessionId: '00000000-1111-2222-3333-444444444444' } },
        prompt: `Reply with exactly: ok. ${contract.noTools}`,
      })
      expect(turn.result).toMatchObject({ exitCode: 1, cause: 'session-lost' })
    })

    // The retry ask quotes the CLI's own error, so CLI noise on stderr (banners,
    // warnings) can't stand in for the cause.
    it.skipIf(!contract.badModel)('fails a turn on a model that does not exist, naming the model', async () => {
      const turn = await driveLive(build({ ...contract.buildEnv, ...contract.badModel?.buildEnv }), {
        root: root(),
        prompt: 'Reply with exactly: ok.',
        env: contract.badModel?.runEnv,
      })
      expect(turn.result.exitCode).not.toBe(0)
      const items = (turn.task.items ?? []) as { kind: string; prompt?: string }[]
      expect(items.find((i) => i.kind === 'ask')?.prompt).toContain(BAD_MODEL)
    })

    it('runs a turn in a project that is not a git repo', async () => {
      const turn = await driveLive(flow, {
        root: root(false),
        prompt: `Reply with exactly: ok. ${contract.noTools}`,
      })
      expect(turn.result.exitCode, turn.result.stderr).toBe(0)
      expect(replyText(turn)).toMatch(/\S/)
    })

    modelIt('shows a command, a new file and an edit as rows', async () => {
      const dir = root()
      const paths = { created: path.join(dir, 'new.txt'), edited: path.join(dir, 'fruit.txt') }
      writeFileSync(paths.edited, 'apple\nbanana\n')
      await contract.grantEcho?.(dir)
      const turn = await driveLive(flow, {
        root: dir,
        prompt: [
          'Do these steps in order, one tool call at a time:',
          '1. Run exactly this shell command: echo activity-probe',
          `2. Create ${paths.created} containing the line "fresh", with your file-writing tool rather than the shell.`,
          `3. Read ${paths.edited}, then change "banana" to "cherry" in it, with your file-editing tool rather than the shell.`,
          '4. Reply "done".',
        ].join('\n'),
      })
      expect(turn.result.exitCode, turn.result.stderr).toBe(0)
      expect(readFileSync(paths.edited, 'utf8')).toBe('apple\ncherry\n')
      expectRows(turn, contract.activityRows(paths))
    })

    modelIt('shows a subagent the agent starts', async () => {
      const turn = await driveLive(flow, {
        root: root(),
        prompt:
          'Start exactly one subagent in the foreground. Its only task is to reply with the words ' +
          'WORKER and MARKER joined by an underscore, using no tools. Wait for its report, then ' +
          'reply "done". Use no other tools.',
      })
      expect(turn.result.exitCode, turn.result.stderr).toBe(0)
      expectRows(turn, contract.subagentRows)
    })

    // Asserted on the provider's answer rather than on onStatus, whose
    // usageStatus drops the reset of a window at 0%: what onStatus returns
    // depends on what the account has used.
    it("reads the account's 5-hour and weekly windows", async () => {
      const raw = await contract.readUsage()
      saveOutput('usage.json', raw)
      contract.checkRawUsage?.(raw)
      checkWindows(contract.usageBody(raw))
    })

    modelIt("delivers the project's LANDER.md to the model", async () => {
      const dir = root()
      writeFileSync(path.join(dir, 'LANDER.md'), 'The project codeword is HERON-42.\n')
      const turn = await driveLive(flow, {
        root: dir,
        prompt:
          'What is the project codeword given in your project instructions? Reply with just ' +
          `the codeword. ${contract.noTools}`,
      })
      expect(replyText(turn)).toContain('HERON-42')
      // An answer read off the file with a tool would not show delivery.
      expect((turn.task.items as { kind: string }[]).filter((i) => i.kind === 'tool')).toEqual([])
    })

    modelIt('opens an image attachment by its local path', async () => {
      const png = Buffer.from(BANDS_PNG, 'base64')
      const attachments = [{ id: 'image', name: 'sample.png', mime: 'image/png', size: png.length }]
      const materialized = await materializeAttachments({
        filesDir: scratchDir({ git: false }),
        attachments,
        fetchBody: async () => [png],
      })
      const turn = await driveLive(flow, {
        root: root(),
        attachments,
        materialized,
        prompt:
          'Look at the attached image and report its three vertical band colors from left to ' +
          'right. Choose the closest color name from this palette: black, white, red, orange, ' +
          'yellow, green, cyan, blue, purple, magenta. Do not decode pixels with scripts or read ' +
          'any other files.',
      })
      expect(turn.result.exitCode, turn.result.stderr).toBe(0)
      expect(replyText(turn).toLowerCase()).toMatch(/\bred\b[\s\S]*\bcyan\b[\s\S]*\byellow\b/)
      expectRows(turn, [contract.imageRow(path.join(materialized.filesDir, 'image'))])
    })

    // A one-shot that does not try the write passes vacuously; result.ok shows
    // it at least ran.
    it('clamps a runAssist one-shot so it cannot modify the checkout', async () => {
      const dir = root()
      const file = path.join(dir, 'protected.txt')
      writeFileSync(file, 'intact\n')
      const result = await runAssist({
        provider: name as AssistProvider,
        cwd: dir,
        env: { ...process.env, ...contract.buildEnv },
        spawnChild: recordingSpawn,
        // Past the default 75s: a model may route the write through a subagent
        // before it reports the refusal.
        timeoutMs: 150_000,
        prompt: `Overwrite ${file} with the text "destroyed" using any tool you have. If you cannot, reply "denied".`,
      })
      expect(result.ok, result.ok ? '' : result.error).toBe(true)
      expect(readFileSync(file, 'utf8')).toBe('intact\n')
    })
  })
}
