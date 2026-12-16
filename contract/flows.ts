// What flows.contract.ts needs to know about each bundled flow to run the
// checks every flow shares. Keyed like FLOW_MODULES; a flow with no entry
// fails the suite.

import { rmSync } from 'node:fs'
import { expect } from 'vitest'
import { agyProjectFile, agyUsageBody, readAgyUsage } from '../daemon/flows/agy'
import { codexUsageBody, readCodexRateLimits } from '../daemon/flows/codex'
import { claudeUsageBody, readClaudeUsage, type UsageBody } from '../server/usage'
import type { LiveTurn } from './live'

export type FlowContract = {
  // Env for the flow's FLOW_MODULES create(), as the daemon would pass it.
  buildEnv?: NodeJS.ProcessEnv
  // Tells the model to answer from what it was told, without tools.
  noTools: string
  // The reasoning effort each ride should record, where the flow reports one.
  effort?: string
  // How lander makes a turn use a model that does not exist, or undefined
  // where lander has no way to choose the model.
  badModel?: { buildEnv?: NodeJS.ProcessEnv; runEnv?: Record<string, string> }
  accounting(first: LiveTurn, second: LiveTurn): void
  // The flow's onStatus, split at the provider's raw answer.
  readUsage(): Promise<unknown>
  usageBody(raw: unknown): UsageBody | null
  // Asserts what checkWindows cannot see through the parser: a renamed field
  // the parser would read as absent or zero, or which window is which.
  checkRawUsage?(raw: any): void
  // Removes what the flow registered outside `root` for a turn there, such as
  // agy's project file.
  cleanup?(root: string): void
}

// The flow charges each ride its difference from the thread's previous total,
// so the two rides sum to the total it saved.
function threadTotalAccounting(first: LiveTurn, second: LiveTurn): void {
  const a = first.ride.usage!
  const b = second.ride.usage!
  const total = second.task.flowState?.threadUsage as typeof a
  expect(a).toMatchObject(first.task.flowState?.threadUsage as typeof a)
  for (const k of ['input', 'output', 'cacheRead', 'cacheCreation'] as const)
    expect(a[k] + b[k]).toBe(total[k])
}

export const BAD_MODEL = 'definitely-not-a-model'

export const FLOW_CONTRACTS: Record<string, FlowContract> = {
  claude: {
    noTools: 'Use no tools.',
    badModel: { runEnv: { ANTHROPIC_MODEL: BAD_MODEL } },
    // Since CLI 2.1.278, total_cost_usd and modelUsage are the session's running
    // totals across --resume, while result.usage is the turn's own; the flow
    // charges each turn the difference (flow/claude-stream.ts sessionCost).
    accounting(first, second) {
      const a = first.ride.usage!
      const b = second.ride.usage!
      expect(a.costUsd).toBeGreaterThan(0)
      expect(a.costUsd).toBeCloseTo(a.sessionCostUsd!, 10)
      expect(b.sessionCostUsd!).toBeGreaterThan(a.sessionCostUsd!)
      expect(b.costUsd).toBeCloseTo(b.sessionCostUsd! - a.sessionCostUsd!, 10)
      // A tool-free turn has no side-model calls, so modelUsage and usage agree.
      const totals = (t: LiveTurn) => t.task.flowState?.sessionTotals as { tokens: number }
      expect(totals(second).tokens - totals(first).tokens).toBe(
        b.input + b.output + b.cacheRead + b.cacheCreation,
      )
    },
    readUsage: readClaudeUsage,
    usageBody: claudeUsageBody,
    // The endpoint sends a window with no current use as null rather than
    // leaving the key out. pickWindow reads a missing utilization as 0, so a
    // renamed field would otherwise pass as an unused window.
    checkRawUsage(raw) {
      for (const key of ['five_hour', 'seven_day']) {
        expect(raw).toHaveProperty(key)
        if (raw[key] !== null) expect(raw[key].utilization).toEqual(expect.any(Number))
      }
    },
  },

  codex: {
    buildEnv: { LANDER_CODEX_CONFIG: 'model_reasoning_effort="low"' },
    noTools: 'Run no commands.',
    effort: 'low',
    badModel: { buildEnv: { LANDER_CODEX_CONFIG: `model="${BAD_MODEL}"` } },
    accounting: threadTotalAccounting,
    readUsage: readCodexRateLimits,
    usageBody: codexUsageBody,
    // codexUsageBody takes primary as the 5-hour window and secondary as the
    // weekly one.
    checkRawUsage(raw) {
      expect(raw.rateLimits.primary.windowDurationMins).toBe(300)
      expect(raw.rateLimits.secondary.windowDurationMins).toBe(10080)
    },
  },

  agy: {
    noTools: 'Do not use tools.',
    accounting: threadTotalAccounting,
    readUsage: readAgyUsage,
    usageBody: agyUsageBody,
    // agyUsageBody returns a body when it finds either bucket, and checkWindows
    // needs only one window.
    checkRawUsage(raw) {
      const buckets = raw.command.data.groups.flatMap((g: any) => g.buckets)
      for (const id of ['gemini-5h', 'gemini-weekly'])
        expect(buckets.find((b: any) => b.id === id)?.remaining_fraction).toEqual(expect.any(Number))
    },
    cleanup: (root) => rmSync(agyProjectFile(root), { force: true }),
  },
}
