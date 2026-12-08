import type { Ctx } from '../daemon/flows/ctx'
import type { RecoveryReason } from '../shared/stream'

type PrematureExit = {
  reason: RecoveryReason
  prompt: string
  interruption: string
}

export function createRecovery(ctx: Pick<Ctx, 'signal' | 'view'> & {
  emit: Pick<Ctx['emit'], 'reprompt' | 'notice' | 'flush'>
}) {
  return async ({ reason, prompt, interruption }: PrematureExit): Promise<boolean> => {
    if (ctx.signal.aborted) return false

    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)])
    const task = await ctx.view(undefined, signal).catch(() => undefined) as
      { status?: string; items?: { queued?: boolean }[] } | undefined
    if (ctx.signal.aborted) return false
    if (typeof task?.status !== 'string') {
      ctx.emit.notice(`${interruption} Lander could not check the task state before resuming it.`)
      return false
    }
    if (task.status !== 'riding' || task.items?.some((item) => item.queued)) {
      ctx.emit.notice(interruption)
      return false
    }

    ctx.emit.reprompt(prompt, reason)
    ctx.emit.flush()
    return true
  }
}
