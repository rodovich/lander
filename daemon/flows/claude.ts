// Claude task driver: assemble context and argv, run the CLI, and emit its turn.

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  addUsage,
  backgroundWait,
  checkoutNote,
  createRecovery,
  fillTaskPrompt,
  gitContext as realGitContext,
  projectDocBlock,
  reduceStreamLine,
  resolveProjectDoc,
  sessionCost,
  changedContextParts,
  taskContextBlock,
  taskContextParts,
  turnPromptParts,
  type SessionTotals,
  type Usage,
} from 'lander/flow'
import { claudeUsageBody, readClaudeUsage, usageStatus, type UsageStatus } from '../../server/usage'
import type { Ctx, FlowMeta, GroupHandle, ToolHandle, TurnResult } from './ctx'
import type { AgentLaunchDir, AgentLaunchDirInput } from '../agent'

export const meta: FlowMeta = {
  api: 1,
  name: 'claude',
  description: 'Drive a task as a Claude Code conversation',
  driver: true,
  capabilities: {
    grants: {
      task: true,
      project: true,
      placeholder: 'e.g. Bash(git:*)',
    },
    usageSnapshot: true,
    rateLimitRetry: true,
    // Claude's result event carries the turn's dollar cost.
    reportsCost: true,
  },
  inputs: {},
}

// Claude gets the Git snapshot in the turn's message so routine repo changes
// leave its cached system prompt stable.
const GIT_TIPS = [
  '# Git',
  '- Interactive flags (`-i`, e.g. `git rebase -i`, `git add -i`) are not supported in this environment.',
  '- Use the `gh` CLI for GitHub operations (PRs, issues, API).',
  '- Commit or push only when the user asks. If on the default branch, branch first.',
].join('\n')

// The CLI keeps the turn's process waiting on the main agent's background
// command and wakes the agent when it ends, and the daemon's idle watchdog
// allows for the wait. Without this note, an agent given an hour-long suite
// detached it instead. Forks read the note too, and before it had a bullet for
// them, one returned to its parent before its command finished.
const LONG_COMMAND_TIPS = [
  '# Long-running commands',
  '- For a command that finishes on its own but may take more than a few minutes (a test suite, build or benchmark), use Bash `run_in_background: true`, send its output to a file, and set a timeout that covers the whole run. Split longer work into pieces.',
  '- While it runs you may keep working. If you run out of other work before it finishes, end your turn instead of waiting, polling or monitoring. You are woken in this session when the command finishes or is stopped; until then the task shows as working and new messages wait.',
  '- A command that runs until stopped (a dev server, a file watcher, `tail -f`) keeps the task working and new messages waiting until it stops or times out. Stop any such command before ending your turn. Restart it in a later turn if needed.',
  "- Don't detach a command to escape these limits: lander can neither stop it nor wake you when it ends.",
  "- In a subagent, run long commands in the foreground instead, in pieces that each finish within the 10-minute Bash timeout. Ending its turn ends a subagent: nothing wakes it when a background command finishes, and the command is killed when the task's turn ends.",
].join('\n')

const BACKGROUND_WAIT_RECOVERY_PROMPT =
  '[lander] Claude Code stopped unfinished background work after your last reply when its wait limit expired. ' +
  'Check the existing edits and partial results, then finish any work the user still needs. ' +
  'Keep the remaining work in the main turn or wait for it there before replying.'
const BACKGROUND_WAIT_LIMIT_WARNING =
  /^Background tasks still running [^\r\n]+; (?:stopping them|terminating)\. Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely\.$/m

export type ClaudeFlowDeps = {
  landerBin: string
  taskPromptTemplate: string
  // Injectable so tests are deterministic and touch neither git nor crypto.
  gitContext?: (cwd: string) => string | undefined
  mint?: () => string
  // The project's optional LANDER.md. REQUIRED, with no default on purpose: a
  // default would make the transcript fixtures pass only because their fake root
  // happens not to exist on the host, which is how an earlier revision of this
  // was green by luck. Required makes every construction site decide.
  readProjectDoc: (dir: string) => string | undefined
}

export type ClaudeFlow = {
  meta: FlowMeta
  onTurn(ctx: Ctx): Promise<TurnResult>
}

export function makeFlow({
  landerBin,
  taskPromptTemplate,
  gitContext = realGitContext,
  mint = randomUUID,
  readProjectDoc,
}: ClaudeFlowDeps): ClaudeFlow {
  return {
    meta,
    async onTurn(ctx: Ctx): Promise<TurnResult> {
      // ── Session ──────────────────────────────────────────────────────────
      // The id is seeded from flowState, falling back to the legacy top-level
      // wire field for a task whose session predates the storage flip — without
      // that fallback a pre-flip task would mint fresh here and silently abandon
      // its conversation.
      const known = ctx.state.get(['sessionId'])
      const resuming = typeof known === 'string' && known.length > 0
      const sessionId = resuming ? (known as string) : mint()
      // Written (and flushed) before the spawn, so a crash between here and the
      // first output cannot lose the identity of a session claude already has.
      if (!resuming) ctx.state.set(['sessionId'], sessionId)

      // ── Turn context ─────────────────────────────────────────────────────
      const context = changedContextParts(
        taskContextParts(ctx.task, gitContext),
        resuming ? sessionId : undefined,
        ctx.state.get(['turnContext']),
      )
      const block = taskContextBlock(context.send)
      let contextRecorded = false

      // ── Prompt ───────────────────────────────────────────────────────────
      // The extras ride at the cache-friendly end, after the user's own text.
      // The revival notice goes here and not in the context block above, which
      // reports standing state rather than what happened this turn.
      const promptParts = turnPromptParts(ctx.turn)
      if (block) promptParts.push(block)

      const projectDoc = resolveProjectDoc(ctx.task, readProjectDoc)
      const recover = createRecovery(ctx)
      let usage: Usage | undefined
      let resultsUsage: Usage | undefined
      let sessionCostUsd: number | undefined
      const priorTotals: SessionTotals | undefined = resuming
        ? readSessionTotals(ctx.state.get(['sessionTotals']))
        : { costUsd: 0, tokens: 0 }

      for (let recovering = false; ; recovering = true) {
        const resume = resuming || recovering
        const prompt = recovering ? BACKGROUND_WAIT_RECOVERY_PROMPT : promptParts.join('\n\n')
        const args = [
          resume ? '--resume' : '--session-id',
          sessionId,
          ...buildClaudeArgs(ctx, prompt, { landerBin, taskPromptTemplate, projectDoc }),
        ]
        const child = ctx.spawn('claude', args, {
          env: {
            ...ctx.task.env,
            // No existence gate: the daemon always supplies these, and `lander
            // attachment cat/ls` must reach a file attached on an earlier turn.
            // Only --add-dir is gated on the dir actually existing.
            ...(ctx.turn.filesDir
              ? { LANDER_FILES_DIR: ctx.turn.filesDir }
              : {}),
            ...(ctx.turn.run ? { LANDER_RUN: ctx.turn.run } : {}),
          },
        })

        // ── Reduce ───────────────────────────────────────────────────────────
        const tools = new Map<string, ToolHandle>()
        const agentParents = new Map<string, ToolHandle>()
        const groups = new Map<string, GroupHandle>()
        const groupFor = (id: string | undefined): GroupHandle | undefined => {
          if (id === undefined) return undefined
          let g = groups.get(id)
          if (!g) groups.set(id, (g = ctx.emit.group()))
          return g
        }

        let usageInf: string | undefined
        let hasMainText = false
        let stderrText = ''
        let apiError: string | undefined
        let sessionNotFound = false
        const waitingUntil = backgroundWait()

        const collectStderr = (async () => {
          for await (const l of child.stderr) stderrText += `${l}\n`
        })()

        for await (const line of child.lines()) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const r = reduceStreamLine(trimmed, ctx.now())

          if (r.turnStarted) {
            ctx.emit.committed()
            // Recorded only once claude has taken the turn, so a context block it
            // never received is sent again.
            if (context.changed && !contextRecorded) {
              ctx.state.set(['turnContext'], context.record)
              contextRecorded = true
            }
          }
          if (r.apiError) apiError = r.apiError
          if (r.sessionNotFound) sessionNotFound = true
          ctx.emit.waiting(waitingUntil(r, Date.parse(ctx.now())))
          if (r.drivingModel) ctx.emit.meter({ drivingModel: r.drivingModel })
          if (r.cliVersion) ctx.emit.meter({ cliVersion: r.cliVersion })
          // Claude reports a reliable reset time, so the scheduled-retry option is
          // safe to arm from it (meta.capabilities.rateLimitRetry). The retry ask
          // itself stays a platform ask, raised server-side.
          if (r.rateLimitResetsAt)
            ctx.emit.meter({ rateLimitResetsAt: r.rateLimitResetsAt })

          if (r.taskStarted) {
            // A resumed worker's messages still carry the original Agent call's ID.
            const parent = tools.get(r.taskStarted.toolUseId)
            if (parent) agentParents.set(r.taskStarted.taskId, parent)
          }

          const agentParent = r.agentId ? agentParents.get(r.agentId) : undefined
          for (const step of r.steps) {
            const parent = agentParent ??
              (step.parentToolUseId ? tools.get(step.parentToolUseId) : undefined)
            if (step.kind === 'context') {
              if (step.context) ctx.emit.context(step.context)
              // Compaction can summarize earlier context blocks away, so the next
              // turn sends every part again.
              if (step.context?.action === 'compaction' && step.context.phase === 'completed')
                ctx.state.delete(['turnContext'])
            } else if (step.kind === 'tool_use') {
              const h = ctx.emit.tool({
                name: step.tool ?? '',
                input: step.input ?? '',
                ...(step.inputFull !== undefined
                  ? { inputFull: step.inputFull }
                  : {}),
                ...(step.rule !== undefined
                  ? { rule: anchorFileRule(step.rule) }
                  : {}),
                ...(step.edits !== undefined ? { edits: step.edits } : {}),
                ...(groupFor(step.inferenceId) !== undefined
                  ? { group: groupFor(step.inferenceId) }
                  : {}),
                ...(parent ? { parent } : {}),
              })
              if (step.toolUseId !== undefined) tools.set(step.toolUseId, h)
            } else if (step.kind === 'text') {
              if (step.parentToolUseId === undefined && r.agentId === undefined) hasMainText = true
              ctx.emit.message(step.text ?? '', {
                ...(groupFor(step.inferenceId) !== undefined
                  ? { group: groupFor(step.inferenceId) }
                  : {}),
                ...(parent ? { parent } : {}),
              })
            } else {
              // A result whose call was never observed opening still has to land;
              // synthesize the open so the lifecycle is well-formed rather than
              // leaving an orphan for the server's fallback to adopt.
              const localId = step.toolUseId
              let h = localId !== undefined ? tools.get(localId) : undefined
              if (!h) {
                h = ctx.emit.tool({
                  name: step.tool ?? '',
                  input: step.input ?? '',
                  ...(parent ? { parent } : {}),
                })
                if (localId !== undefined) tools.set(localId, h)
              }
              h.result({
                ...(step.text !== undefined ? { output: step.text } : {}),
                ...(step.isError !== undefined ? { isError: step.isError } : {}),
              })
            }
          }

          if (r.finalText !== undefined && (!recovering || r.finalText.trim())) {
            if (recovering && !hasMainText && r.turnEnded) {
              ctx.emit.message(r.finalText, { final: true })
              hasMainText = true
            } else {
              ctx.emit.reply(r.finalText)
            }
          }

          // Denials are named after the fact by the terminal result event, so they
          // fold onto calls emitted in an earlier batch.
          for (const deniedId of r.blockedIds ?? []) {
            const h = tools.get(deniedId)
            if (h) h.result({ blocked: true })
          }

          if (r.usage) {
            if (r.usageFinal) {
              // The result event's total is authoritative for the counts but
              // carries no diagnostics — keep the streamed cache-miss record.
              resultsUsage = addUsage(resultsUsage, r.usage)
              usage = usage?.cacheMiss
                ? { ...resultsUsage, cacheMiss: usage.cacheMiss }
                : resultsUsage
              if (r.sessionTotals) {
                const costUsd = sessionCost(r.sessionTotals, priorTotals, usage)
                sessionCostUsd = r.sessionTotals.costUsd
                usage = {
                  ...usage,
                  ...(costUsd !== undefined ? { costUsd } : {}),
                }
                ctx.state.set(['sessionTotals'], r.sessionTotals)
              }
            } else if (r.usageInferenceId !== usageInf) {
              usageInf = r.usageInferenceId
              usage = addUsage(usage, r.usage)
            } else {
              continue
            }
            ctx.emit.meter({ usage: { ...usage, ...(sessionCostUsd !== undefined ? { sessionCostUsd } : {}) } })
          }
        }

        const exitCode = await child.exit
        await collectStderr
        if (exitCode === 0 && !apiError && !sessionNotFound && BACKGROUND_WAIT_LIMIT_WARNING.test(stderrText) &&
            await recover({
              reason: 'background-wait-limit',
              prompt: BACKGROUND_WAIT_RECOVERY_PROMPT,
              interruption: 'Claude Code stopped unfinished background work after reaching its wait limit.',
            })) {
          ctx.emit.waiting(null)
          continue
        }
        return {
          exitCode,
          // The API error leads: the retry ask quotes the first line, and the
          // CLI's own stderr can open with a terse machine-formatted diagnostic.
          stderr: [apiError, stderrText.trim()].filter(Boolean).join('\n'),
          ...(resume && sessionNotFound ? { cause: 'session-lost' as const } : {}),
        }
      }
    },
  }
}

function readSessionTotals(v: unknown): SessionTotals | undefined {
  const t = v as Partial<SessionTotals> | undefined
  return typeof t?.costUsd === 'number' && typeof t.tokens === 'number'
    ? { costUsd: t.costUsd, tokens: t.tokens }
    : undefined
}

// The tools whose permission rule takes a file path rather than a command or a
// query, so `Read(/x)` names a path while `Bash(/x)` names a command.
const FILE_RULE_TOOLS = ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']

// Spell a denied call's rule the way Claude will match it once granted. Claude
// reads a single leading slash as anchored at whatever defined the rule — the
// project for settings.local.json, the cwd for --allowedTools — so a rule built
// from a tool call's absolute `file_path` matches nothing. `//` is the CLI's
// spelling for an absolute path.
//
// Applied here, where the rule is minted from the call, rather than when a grant
// is saved: a rule the user types or edits in the grant popup can mean a
// project-relative `/src/**` on purpose, while a call's own path cannot. Doing it
// once here also keeps the popup showing the rule the grant will save. Relative
// paths (a subagent can pass one) already resolve against the launch root, and
// pass through untouched.
export function anchorFileRule(rule: string): string {
  const match = /^([A-Za-z]+)\((\/[^/].*)\)$/.exec(rule)
  return match && FILE_RULE_TOOLS.includes(match[1])
    ? `${match[1]}(/${match[2]})`
    : rule
}

const SELF_SCHEDULING_TOOLS = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList']

function buildClaudeArgs(
  ctx: Ctx,
  prompt: string,
  {
    landerBin,
    taskPromptTemplate,
    projectDoc,
  }: {
    landerBin: string
    taskPromptTemplate: string
    projectDoc?: string | undefined
  },
): string[] {
  // Extra workspace root for the materialized attachment store, so Read can open
  // an attached image sitting outside the task's cwd. Gated on the dir existing
  // — --add-dir rejects a path that isn't a directory.
  const filesDirArgs =
    ctx.turn.filesDir && ctx.turn.filesDirExists
      ? ['--add-dir', ctx.turn.filesDir]
      : []
  // Shared scratch roots. Agents reach for /tmp constantly for probe scripts and
  // diff dumps; without it they burn turns getting blocked and then route around
  // the block anyway. Grant BOTH the literal /tmp and os.tmpdir() — on macOS
  // those differ, so granting only one leaves the other blocked. Deduped for
  // Linux, where they're the same path, and existence-filtered because --add-dir
  // rejects a non-directory.
  const scratchRoots = [...new Set(['/tmp', tmpdir()])].filter((dir) =>
    existsSync(dir),
  )
  const tmpDirArgs = scratchRoots.flatMap((dir) => ['--add-dir', dir])
  const note = checkoutNote(ctx.task)
  const allowed: string[] = ['Bash(lander:*)']
  if (ctx.task.allow?.length) allowed.push(...ctx.task.allow)

  const hookSettings = JSON.stringify({
    // Keep the git status snapshot (and built-in git workflow instructions) out
    // of the regenerated-per-turn system prompt — see the note on GIT_TIPS.
    includeGitInstructions: false,
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: `${landerBin} record-cwd` }] }],
    },
  })

  return [
    // Edit access rides on --permission-mode acceptEdits rather than an
    // --allowedTools grant. An Edit/Write allow rule is "explicit permission", so
    // it escapes the working-directory boundary entirely (a granted Write can
    // create /tmp/anything); acceptEdits instead auto-approves file edits and the
    // filesystem Bash commands (mkdir/touch/rm/rmdir/mv/cp/sed) only for paths in
    // the cwd or an --add-dir root, and never for protected paths (.git, .claude).
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    ...allowed,
    // Claude's own scheduling tools act only while the turn's process lives, and
    // the CLI keeps that process alive, silent, until a pending wakeup fires —
    // so a wakeup further out than the idle window holds the task "working"
    // until the watchdog stops the run. `lander ride` schedules the same wake
    // outside the process.
    '--disallowedTools',
    ...SELF_SCHEDULING_TOOLS,
    ...filesDirArgs,
    ...tmpDirArgs,
    '--settings',
    hookSettings,
    '--append-system-prompt',
    // The project doc rides here rather than in the prompt because this string
    // is request-scoped: rebuilt every invocation, so one copy is present on
    // every turn, it tracks edits with no delivery record to keep, and it
    // survives compaction. It trails GIT_TIPS so lander's own instructions
    // precede the repo's. The cost is that a LANDER.md edit — or a branch switch
    // that changes it — busts this conversation's prompt cache, which is why
    // nothing else in this string is allowed to vary per turn.
    [
      fillTaskPrompt(taskPromptTemplate, ctx.task.taskId),
      GIT_TIPS,
      LONG_COMMAND_TIPS,
      ...(note ? [note] : []),
      ...(projectDoc ? [projectDocBlock(projectDoc)] : []),
    ].join('\n\n'),
    '--output-format',
    'stream-json',
    '--verbose',
    '-p',
    '--',
    prompt,
  ]
}

// Where claude launches its next turn. Pure, and called by the DAEMON before the
// host spawns — it stats directories on the daemon host to decide the spawn cwd,
// which is why it is a module export rather than something onTurn does.
export function resolveLaunchDir({ root }: AgentLaunchDirInput): AgentLaunchDir {
  // This flow launches every turn at the project root. Nothing in the CLI asks
  // for that — `claude` runs wherever it is spawned — but the dir it is spawned
  // in *becomes* its permission boundary and config-load root, so choosing the
  // root here is what holds those fixed instead of letting them follow the agent
  // around. (A project that enables worktrees launches in the task's checkout
  // instead; the daemon decides that before this is consulted.)
  //
  // recordedCwd is deliberately ignored: a manual `cd` last turn does not become
  // this turn's root. Honoring it would make one stray cd permanent — the Stop
  // hook records where the shell ended and the launch would read it back, with
  // nothing in the loop to ever move it home again.
  return { cwd: root }
}

// The other out-of-turn hook, and the reason the global usage panel's content
// can leave the daemon core. The daemon keeps the SCHEDULE (60s TTL floor,
// per-turn trigger, boot/connect fetch, re-arming from refreshAt) because that
// schedule runs when no run — and therefore no host — is alive; the flow owns
// what a snapshot is: the credential read, the fetch, the item mapping, and when
// to look again.
export async function onStatus(): Promise<UsageStatus | null> {
  const raw = await readClaudeUsage()
  return raw === null ? null : usageStatus(claudeUsageBody(raw))
}

// An out-of-turn hook: a project grant arrives over the daemon WS with no run
// alive, so there is no host to route it through and the daemon calls this
// in-process.
export async function onGrant(
  _ctx: unknown,
  { projectPath, rule }: { projectPath: string; rule: string },
): Promise<void> {
  const dir = path.join(projectPath, '.claude')
  const file = path.join(dir, 'settings.local.json')
  let settings: Record<string, any> = {}
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed && typeof parsed === 'object') settings = parsed
  } catch {
    // missing or invalid — start fresh
  }
  const perms = (settings.permissions ??= {})
  const allow: string[] = Array.isArray(perms.allow)
    ? perms.allow
    : (perms.allow = [])
  if (!allow.includes(rule)) allow.push(rule)
  await mkdir(dir, { recursive: true })
  await writeFile(file, JSON.stringify(settings, null, 2) + '\n')
}
