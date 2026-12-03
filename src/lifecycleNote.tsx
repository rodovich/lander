import { formatTimestamp } from './format'
import { MessageNote } from './messageNote'
import { useTaskLink } from './taskLinkContext'
import { taskHref } from './taskRef'
import { TaskChip, TaskMentions, TimelineNote } from './timelineNote'
import type { EventItem, MessageItem } from './types'

// How each lifecycle event verb reads in the timeline. Exported so the
// conversation's markdown copy words an event the way this row does.
export const EVENT_VERB: Record<EventItem['eventKind'], string> = {
  launched: 'launched',
  scheduled: 'scheduled',
  awaiting: 'awaiting',
  wedged: 'wedged',
  unwedged: 'un-wedged',
  landed: 'landed',
  unlanded: 'un-landed',
  renamed: 'renamed',
  relaunched: 'relaunched',
  notified: 'received a notification',
  'cleanup-failed': 'cleanup failed',
}

// A lifecycle event shown inline in the conversation: the task's name (as of
// that moment) followed by the verb — e.g. "Fix the parser launched". The verb
// is set apart by weight/color (each verb wears its status color — launched
// like riding, wedged, landed — plain otherwise). It rides the shared timeline
// note, so it reads exactly like an attributed task action. An event that
// delivered a message (a relaunch's brief, a wakeup's notification) carries it
// behind its disclosure.
export function LifecycleNote({
  event,
  message,
  slug,
  openOn,
}: {
  event: EventItem
  message?: MessageItem
  slug: string
  // Opens the message when a search match lands inside it (see TimelineNote).
  openOn?: unknown
}) {
  const linkTask = useTaskLink()
  // The name the task went by at the time, leading the sentence.
  const name = event.title ? `${event.title} ` : ''

  // An "awaiting" event reads "<name> awaiting <task>" with the awaited task
  // linked; with several, it reads "<name> awaiting <N> tasks" and lists them as
  // links below. Any time fallback the task also has isn't shown — the condition
  // is the point.
  if (event.eventKind === 'awaiting') {
    const tasks = event.awaiting ?? []
    const single = tasks.length === 1
    // Tint each awaited link by its task's current status (when resolvable),
    // matching the status chips used for task mentions.
    const chip = (t: { id: string; title: string }) => {
      const current = linkTask(t.id, slug)
      return (
        <TaskChip
          href={taskHref(slug, t.id)}
          title={t.title}
          status={current?.status}
          activityAt={current?.activityAt}
        />
      )
    }
    return (
      <TimelineNote
        at={event.at}
        list={
          !single && tasks.map((t) => <li key={t.id}>{chip(t)}</li>)
        }
      >
        {name}
        <span className="timeline-note-label awaiting">
          awaiting{single ? '' : ` ${tasks.length} tasks`}
        </span>
        {single && <> {chip(tasks[0])}</>}
      </TimelineNote>
    )
  }
  const sentence = (
    <>
      {name}
      <span className={`timeline-note-label ${event.eventKind}`}>
        {EVENT_VERB[event.eventKind]}
        {/* A 'scheduled' wakeup and an armed scheduled 'relaunch' both show the
            time they'll fire beside the verb. */}
        {(event.eventKind === 'scheduled' ||
          event.eventKind === 'relaunched') &&
          event.scheduledFor && (
            <span className="timeline-note-when">
              {' '}
              {formatTimestamp(event.scheduledFor)}
            </span>
          )}
      </span>
      {event.reason && (
        <>
          : <TaskMentions text={event.reason} linkTask={linkTask} />
        </>
      )}
    </>
  )
  return message ? (
    <MessageNote item={message} at={event.at} slug={slug} openOn={openOn}>
      {sentence}
    </MessageNote>
  ) : (
    <TimelineNote at={event.at}>{sentence}</TimelineNote>
  )
}
