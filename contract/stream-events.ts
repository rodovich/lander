// The events lander expects from each CLI. The reducers skip an event they don't
// recognize, so a new kind could go missing from tasks without failing a test
// that asserts on the task.

export type StreamContract = {
  // Names one parsed line, at the depth the flow's reducer tells events apart.
  // A line can hold several content blocks, and so several names.
  kinds(event: any): string[]
  read: string[]
  skipped: string[]
}

export const STREAM_CONTRACTS: Record<string, StreamContract> = {
  claude: {
    kinds(ev) {
      if (ev.type === 'system')
        return [`system/${ev.subtype}${ev.subtype === 'status' ? `/${ev.status}` : ''}`]
      if (ev.type !== 'assistant' && ev.type !== 'user') return [`${ev.type}`]
      const content = ev.message?.content
      if (!Array.isArray(content)) return [`${ev.type}/${typeof content}`]
      return content.map((block) => `${ev.type}/${block.type}`)
    },
    read: [
      'system/init',
      'system/task_started',
      'system/background_tasks_changed',
      'system/compact_boundary',
      'system/status/compacting',
      'system/status/requesting',
      'system/status/null',
      'assistant/text',
      'assistant/tool_use',
      'user/tool_result',
      'rate_limit_event',
      'result',
    ],
    skipped: [
      'assistant/thinking',
      'system/thinking_tokens',
      'system/api_retry',
      // Text the user didn't write: a subagent's prompt, which its Agent call
      // already shows, and what `/compact` leaves in the conversation.
      'user/text',
      'user/string',
      // Progress and completion of subagents and background commands. The row of
      // a background command shows only that it launched.
      'system/task_progress',
      'system/task_updated',
      'system/task_notification',
      // The result event's permission_denials name the same calls.
      'system/permission_denied',
    ],
  },

  codex: {
    kinds: (ev) => [ev.item ? `${ev.type}/${ev.item.type}` : `${ev.type}`],
    read: [
      'thread.started',
      'turn.started',
      'turn.completed',
      'turn.failed',
      'error',
      'item.completed/agent_message',
      'item.completed/error',
      ...['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call', 'tool_call']
        .flatMap((item) => [`item.started/${item}`, `item.completed/${item}`]),
    ],
    skipped: [
      'item.completed/reasoning',
      // The agent's plan, which tasks don't show.
      ...['started', 'updated', 'completed'].map((phase) => `item.${phase}/todo_list`),
      // Doesn't say which subagent it is about.
      'item.started/sub_agent_activity',
      'item.completed/sub_agent_activity',
    ],
  },

  agy: {
    kinds: (ev) => [ev.event === 'step_update' ? `step_update/${ev.step_update?.step_type}` : `${ev.event}`],
    read: [
      'init',
      'step_update/agent_response',
      'step_update/tool',
      'step_update/subagent',
      'step_update/checkpoint',
      'result',
    ],
    skipped: [
      'step_update/user_input',
      // agy streams these with no content.
      'step_update/system_message',
    ],
  },
}

export function streamKinds(
  cli: string,
  events: Record<string, any>[],
): { seen: Set<string>; unknown: Map<string, string> } {
  const { kinds, read, skipped } = STREAM_CONTRACTS[cli]
  const known = new Set([...read, ...skipped])
  const seen = new Set<string>()
  const unknown = new Map<string, string>()
  for (const event of events)
    for (const kind of kinds(event)) {
      seen.add(kind)
      if (!known.has(kind)) unknown.set(kind, JSON.stringify(event).slice(0, 500))
    }
  return { seen, unknown }
}
