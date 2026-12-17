// Helpers that two or more of the bundled flows share.

import type { Step } from 'lander/flow'
import type { AgentLaunchDir, AgentLaunchDirInput } from '../agent'
import type { Ctx, CtxEmit, GroupHandle, SpawnedChild, ToolHandle } from './ctx'

export function turnEnv(ctx: Ctx): Record<string, string> {
  return {
    ...ctx.task.env,
    // No existence gate: the daemon always supplies these, and `lander
    // attachment cat/ls` must reach a file attached on an earlier turn.
    // Only --add-dir is gated on the dir actually existing.
    ...(ctx.turn.filesDir ? { LANDER_FILES_DIR: ctx.turn.filesDir } : {}),
    ...(ctx.turn.run ? { LANDER_RUN: ctx.turn.run } : {}),
  }
}

export async function collectStderr(child: SpawnedChild): Promise<string> {
  let text = ''
  for await (const l of child.stderr) text += `${l}\n`
  return text
}

export type StepPlacement = {
  parent?: ToolHandle
  // Called only for the steps that open a call or carry text.
  groupFor?: (inferenceId: string | undefined) => GroupHandle | undefined
  rule?: (rule: string) => string
}

// Steps of any other kind are the caller's to handle.
export function emitStep(
  emit: CtxEmit,
  tools: Map<string, ToolHandle>,
  step: Step,
  { parent, groupFor, rule = (r) => r }: StepPlacement = {},
): void {
  if (step.kind === 'tool_use') {
    const group = groupFor?.(step.inferenceId)
    const h = emit.tool({
      name: step.tool ?? '',
      input: step.input ?? '',
      ...(step.inputFull !== undefined ? { inputFull: step.inputFull } : {}),
      ...(step.rule !== undefined ? { rule: rule(step.rule) } : {}),
      ...(step.edits !== undefined ? { edits: step.edits } : {}),
      ...(group !== undefined ? { group } : {}),
      ...(parent ? { parent } : {}),
    })
    if (step.toolUseId !== undefined) tools.set(step.toolUseId, h)
  } else if (step.kind === 'text') {
    const group = groupFor?.(step.inferenceId)
    emit.message(step.text ?? '', {
      ...(group !== undefined ? { group } : {}),
      ...(parent ? { parent } : {}),
    })
  } else if (step.kind === 'tool_result') {
    // A result whose call was never observed opening still has to land;
    // synthesize the open so the lifecycle is well-formed rather than
    // leaving an orphan for the server's fallback to adopt.
    const localId = step.toolUseId
    let h = localId !== undefined ? tools.get(localId) : undefined
    if (!h) {
      h = emit.tool({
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

export function launchInRecordedCwd({
  root,
  recordedCwd,
  isDir,
}: AgentLaunchDirInput): AgentLaunchDir {
  return {
    cwd: recordedCwd && recordedCwd !== root && isDir(recordedCwd) ? recordedCwd : root,
  }
}
