# Contract tests

`npm test` checks lander's side of each agent integration against recorded
streams, so it cannot notice the agent CLI changing under it. These tests run
lander's integrations against the real `claude`, `codex` and `agy` CLIs to
catch that: a flag renamed, a field that changes meaning, a permission rule
that stops matching.

```sh
npm run test:contract                                  # every CLI
npm run test:contract -- contract/claude.contract.ts   # one
```

From inside a lander task, `npm test -- --config vitest.contract.config.ts`
runs the same suite without the extra permission `npm run test:contract`
needs.

They make live model calls — a full run costs a few cents of Claude usage (on
Haiku) and a handful of low-effort Codex and Antigravity turns — and need each
CLI installed and signed in. A suite whose CLI is missing skips itself; each
suite's name carries the CLI version it ran against. Run them when a CLI
updates, or when changing code that depends on how a CLI behaves.

## A contract test checks only what a live CLI can show

Write a contract test for an assumption about something lander does not
control: what an agent CLI accepts, emits, enforces or invokes, and what a
provider's account service reports. Examples are a flag's meaning, a stream
field's units, whether a permission rule matches, whether a hook fires and what
it is handed, and whether a resume restores context.

Test everything else elsewhere:

- Lander's own logic given a CLI's output (a reducer, the fold, `usageStatus`,
  retry scheduling) belongs in `npm test`, against recorded streams in
  `daemon/flows/*.goldens.ts` or plain fixtures. A contract test that reaches
  through such logic ends up asserting lander's policy, and fails whenever
  account state makes the policy answer differently.
- Behavior that needs a condition a test cannot cheaply cause, such as a used-up
  quota or a usage-limit retry, belongs in `npm test` with a recorded stream
  captured when the condition last occurred.
- How lander behaves across the server, daemon and UI belongs in the running
  app; see [docs/testing.md](../docs/testing.md).

When a contract test fails because the CLI changed, the usual follow-up is a
fixture or golden that captures the new output, so `npm test` covers lander's
handling of it from then on.

## A check every flow shares goes in `flows.contract.ts`

`flows.contract.ts` runs the same checks against every flow in `FLOW_MODULES`,
built the way the daemon builds it: resume with context, a lost session, usage
accounting, the recorded model, a failed turn's exit, a non-git project, the
usage windows, LANDER.md delivery, image attachments, the rows for commands,
file edits and subagents, and the `runAssist` write clamp. What differs per flow
(the no-tools instruction, how to pick a missing model, the usage response's
shape, the rows) lives in that flow's entry in `flows.ts`, which the suite
requires for every bundled flow. Adding a flow means
adding its entry; adding a capability every flow has means adding a check here,
not in one flow's file.

`claude.contract.ts`, `codex.contract.ts` and `agy.contract.ts` hold the checks
for one CLI's own mechanics: Claude's hooks and subagents, Codex's strict
config and sandbox, agy's permission refusals and checkpoints.

## Every suite checks that lander knows the events its CLI sent

The reducers skip an event they don't recognize, so a CLI that adds or renames
one would leave rows out of tasks with nothing failing. `describeCli` therefore
ends each suite with a test that reads every stream the suite recorded and fails
on an event missing from `stream-events.ts`. When it fails, teach the flow to
read the event and add it to that CLI's `read` list, or add it to `skipped` if
tasks don't need to show it.

That test can't see a change inside an event lander knows, such as a renamed
tool or field. The shared checks that run a command, edit files, start a
subagent and open an image cover that by asserting the rows the task ends up
with, as far as each CLI streams the details.

## Writing one

Prefer driving lander's real flow with `driveLive` (`live.ts`): it runs the
production flow, runtime and server fold with a real child process, so an
assertion on the folded task checks the integration end to end. Use `runJsonl`
on the bare CLI only for a fact no lander code path exercises yet.

Assert one behavior lander depends on, and pair a check that could pass
vacuously with a control that shows it can fail (a sandbox that blocks a write
alongside one that allows it). Models are not deterministic: give exact
instructions, and assert the property under test rather than incidental
behavior around it.

Where a flow points the agent CLI at `lander` (a hook command, an allowed
command), use `landerStub` and assert on its `calls()`: the argv, stdin, cwd
and `LANDER_*` env each invocation got. Only a live CLI shows that a hook
fires and what it is handed.

Spawn CLIs through `driveLive`, `runJsonl`, or `recordingSpawn` from
`output.ts` (for code with a spawn seam, such as `runAssist`'s `spawnChild`),
and pass any other raw answer a test asserts on (an app-server response, a
usage endpoint's JSON) to `saveOutput`, so a failure can be diagnosed from
what the CLI actually said.

## Declaring a test with `it` or `modelIt`

A red run should mean the CLI changed. Declare a test with vitest's `it` when
only the CLI or the account's service can fail it: a field's name or unit, an
exit code, a flag `--strict-config` accepts, a session the CLI reports lost, a
hook firing. Those get no retry.

Declare it with `modelIt` (`live.ts`) when the model's choices can fail it as
well: a turn that must call a particular tool, follow numbered steps, start a
subagent, or reply with given words. `modelIt` retries once and lists a test
that passed only on its retry in the end-of-run summary, under "Passed only on
retry (flaky)". A retry does not re-run `beforeAll`, so a test asserting on
turns driven there gains nothing from it; keep those turns to
instructions a model follows reliably, and declare their tests with `it`.

Neither should depend on account state. Quota used, whether a usage window has
started, and what the account ran earlier all drift between runs; assert on
what the CLI reports regardless of them.

## Reading a failure

Each run records the raw output of every CLI it spawned under
`contract/runs/<run start time>/<test file>/<test name>/`: the argv, stdout,
stderr and stdin of each child, and the folded task after each `driveLive`
turn. Output recorded while no test is running, as in a `beforeAll`, goes
under `hooks/`. A failing test prints its file's directory; for a failed hook,
use the run directory printed when the run starts. Start a diagnosis there
rather than by rerunning: account state, quota and model choices drift, and a
rerun can pass or fail for reasons the failed run did not have.
`contract/runs` is git-ignored and never pruned; delete old runs by hand.

A test listed as flaky passed, but its first attempt's output is in the same
directory. A test that keeps appearing there needs a look: its instructions
may be too loose for the model, or the CLI may be failing intermittently.

## The run ends with each CLI's result against its last green version

The end of every run prints, per CLI, the version it ran against, whether it
passed, and the version that last passed, with the tests that passed only on
retry. A run of every file with no `-t` filter that passes all of a CLI's
suites records that version as its last green in
`contract/runs/last-green.json`. Declare a CLI's suite with `describeCli`
(`live.ts`), which titles it with the version, skips it when the CLI is
missing, and tags it for the summary. When a CLI fails, the gap between the two
versions bounds which release changed it.

Run with `vitest.contract-changed.config.ts` to skip the suites of every CLI
still at its last green version:

```sh
npm test -- --config vitest.contract-changed.config.ts
```

That catches a CLI update the day it lands without spending turns on
unchanged CLIs. It cannot catch a change on the provider's side (a usage
endpoint's shape, a model's behavior) under an unchanged CLI, so keep a
periodic full run as well.

The setup strips `LANDER_*` from the environment and the harness points the
flows at an unreachable API and a stub `lander`, so a probe turn run from inside
a lander task cannot write into that task.
