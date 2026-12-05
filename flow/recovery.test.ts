import { expect, it, vi } from 'vitest'
import { createRecovery } from './recovery'

const attempt = {
  reason: 'permission-refused',
  prompt: 'The CLI stopped at a permission refusal.',
  interruption: 'The CLI stopped at a permission refusal.',
} as const

function harness() {
  const abort = new AbortController()
  const emit = { reprompt: vi.fn(), flush: vi.fn(), notice: vi.fn() }
  const view = vi.fn<() => Promise<unknown>>().mockResolvedValue({ status: 'riding' })
  return { abort, emit, view, recover: createRecovery({ signal: abort.signal, emit, view }) }
}

it('gives an unidentified blocker one recovery', async () => {
  const { recover, emit } = harness()
  expect(await recover(attempt)).toBe(true)
  expect(await recover({ ...attempt, blockers: ['identified later'] })).toBe(false)
  expect(emit.reprompt).toHaveBeenCalledExactlyOnceWith(attempt.prompt, attempt.reason)
  expect(emit.notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('could not identify a new blocker'))
})

it.each([
  { status: 'wedged' },
  { status: 'landed' },
  { status: 'riding', items: [{ queued: true }] },
])('leaves recovery to the task state %j', async (state) => {
  const { recover, emit, view } = harness()
  view.mockResolvedValue(state)
  expect(await recover(attempt)).toBe(false)
  expect(emit.reprompt).not.toHaveBeenCalled()
  expect(emit.notice).toHaveBeenCalledExactlyOnceWith(attempt.interruption)
})

it('leaves the ride alone when task state is unavailable or cancellation intervenes', async () => {
  const { recover, emit, view, abort } = harness()
  view.mockRejectedValueOnce(new Error('unavailable'))
  expect(await recover(attempt)).toBe(false)
  view.mockResolvedValueOnce({})
  expect(await recover(attempt)).toBe(false)
  view.mockImplementationOnce(async () => {
    abort.abort()
    return { status: 'riding' }
  })
  expect(await recover(attempt)).toBe(false)
  expect(emit.reprompt).not.toHaveBeenCalled()
  expect(emit.notice.mock.calls).toEqual(Array(2).fill([
    `${attempt.interruption} Lander could not check the task state before resuming it.`,
  ]))
})
