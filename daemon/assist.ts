// A provider-backed one-shot: a prompt in, a reply out, for a driver flow's
// `ctx.assist` and (through bin/lander's copy of `assistArgv`) `lander assist`.
// The provider comes from the calling task, so callers don't branch on a
// provider name.
//
// **The call inherits whatever the directory it runs in allows.** Probed: a
// one-shot issued inside a repository that pre-approves `Bash(git:*)` will run
// git. A one-shot that goes exploring costs more and answers from whatever it
// happened to look at.

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { codexConfigArgs, codexOptionsFromEnv } from './codex-config'
import { endStdin } from './processes'

export type AssistProvider = 'claude' | 'codex' | 'agy'

export function isAssistProvider(value: unknown): value is AssistProvider {
  return value === 'claude' || value === 'codex' || value === 'agy'
}

export const AGY_ASSIST_PROJECT_ID = 'lander-assist-readonly'
export const AGY_ASSIST_DENY_RULES = [
  'write_file(*)',
  'command(*)',
  'mcp(*)',
] as const

export function ensureAgyAssistProject(
  geminiConfigDir = path.join(homedir(), '.gemini', 'config'),
): string {
  const file = path.join(
    geminiConfigDir,
    'projects',
    `${AGY_ASSIST_PROJECT_ID}.json`,
  )
  const doc = {
    id: AGY_ASSIST_PROJECT_ID,
    name: 'Lander Assist Read-Only',
    projectResources: {},
    permissionGrants: {
      permissionGrants: {
        deny: [...AGY_ASSIST_DENY_RULES],
      },
      v2Migrated: true,
    },
  }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
  return AGY_ASSIST_PROJECT_ID
}

export type AssistResult =
  | { ok: true; text: string }
  | { ok: false; error: string }

export const ASSIST_TIMEOUT_MS = 75_000

export type AssistInput = {
  provider: AssistProvider
  prompt: string
  cwd: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  geminiConfigDir?: string
  // Test seam. Production passes nothing and gets a real child.
  spawnChild?: typeof spawn
}

// The argv each provider takes for a one-shot.
//
// Codex carries the deployment's profile and `--config` overrides, without which
// an instance whose model or credentials live in a lander profile would get a
// differently-configured call — or none at all. `--skip-git-repo-check` because a
// project need not be a git repository, and refusing to reason about one that
// is not would be a surprising place to fail.
export function assistArgv(
  provider: AssistProvider,
  prompt: string,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  if (provider === 'codex') {
    const { profile, configOverrides = [] } = codexOptionsFromEnv(env)
    return {
      command: 'codex',
      args: [
        'exec',
        ...WRITE_CLAMP.codex,
        // A project need not be a git repository, and Codex refuses one that is
        // not unless told otherwise.
        '--skip-git-repo-check',
        // AFTER the clamp deliberately: probed, `--sandbox` overrides a profile
        // that asks for `workspace-write`, so a deployment profile cannot widen
        // a one-shot back out.
        ...codexConfigArgs(profile, configOverrides),
        '--',
        prompt,
      ],
    }
  }
  if (provider === 'agy') {
    return {
      command: 'agy',
      args: [
        ...WRITE_CLAMP.agy,
        '--output-format',
        'text',
        '--print-timeout',
        '0s',
        '-p',
        prompt,
      ],
    }
  }
  // `--` so a prompt beginning with a hyphen is taken as the prompt rather than
  // parsed as an option.
  return { command: 'claude', args: [...WRITE_CLAMP.claude, '-p', '--', prompt] }
}

// No one-shot writes to the task's checkout: the caller writes a prompt, and the
// model decides what to run. Read inheritance is worth documenting; write access
// to the working tree, reachable by a model that was only asked a question, is
// not. Probed on Claude and Codex, with a scratch repo holding an uncommitted
// edit and a one-shot asked to run `git checkout -- .`:
//
//   claude, unclamped, in this repository  →  the edit was DESTROYED
//   codex --sandbox read-only              →  blocked
//   claude + this clamp                    →  blocked
//   codex profile=workspace-write, no flag →  destroyed
//   codex same profile + --sandbox         →  blocked (the flag wins)
//
// Reads and plain inference are unaffected under both, which is the point: this
// removes a way to damage the checkout, not the one-shot's ability to answer.
//
// The three are asymmetric in KIND and that is inherent: Codex takes a sandbox
// mode, Claude an enumeration, and Antigravity a read-only `--project` profile
// whose permissionGrants.deny blocks write_file(*), command(*), and mcp(*).
const WRITE_CLAMP = {
  claude: ['--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit'],
  codex: ['--sandbox', 'read-only'],
  agy: ['--project', AGY_ASSIST_PROJECT_ID],
} as const

// Run the one-shot. Never throws and never exits; the caller decides what a
// failure means.
export function runAssist(input: AssistInput): Promise<AssistResult> {
  const { provider, prompt, cwd, timeoutMs = ASSIST_TIMEOUT_MS } = input
  const { command, args } = assistArgv(provider, prompt, input.env ?? process.env)
  const spawnChild = input.spawnChild ?? spawn

  return new Promise<AssistResult>((resolve) => {
    let child
    try {
      if (provider === 'agy') ensureAgyAssistProject(input.geminiConfigDir)
      child = spawnChild(command, args, {
        cwd,
        env: { ...(input.env ?? process.env) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) {
      return resolve({
        ok: false,
        error: `could not run ${command}: ${e instanceof Error ? e.message : String(e)}`,
      })
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    const settle = (result: AssistResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    // Deliberately not unref'd: this timer is the thing that has to outlive a
    // provider that never answers.
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      settle({
        ok: false,
        error: `the ${provider} one-shot did not answer within ${Math.round(
          timeoutMs / 1000,
        )}s`,
      })
    }, timeoutMs)

    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()))
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()))
    child.on('error', (e: Error) =>
      settle({ ok: false, error: `could not run ${command}: ${e.message}` }),
    )
    child.on('close', (code: number | null) => {
      if (code === 0) return settle({ ok: true, text: stdout.trim() })
      settle({
        ok: false,
        error:
          stderr.trim().split('\n').slice(-3).join('\n') ||
          `${command} exited ${code ?? 'on a signal'}`,
      })
    })
    // Nothing to say on stdin: the prompt is argv. Closing it stops a provider
    // that waits on it from hanging until the timeout.
    endStdin(child)
  })
}
