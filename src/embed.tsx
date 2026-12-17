import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { errorMessage } from '../shared/errorMessage'
import { loadAttachment, loadTask } from './api'
import { GalleryModal, OpenGalleryContext, type Gallery } from './attachments'
import { Composer } from './composer'
import type { AttachFiles } from './composerPanel'
import { Conversation } from './conversation'
import { ErrorBoundary } from './errorBoundary'
import { usePersistentState } from './hooks'
import { IconButton } from './iconButton'
import { ResizeHandle } from './resizeHandle'
import { DEFAULT_VIEW } from './format'
import { startPoll } from './poll'
import { MonotonicRequestGate } from './requestOrder'
import { isUnread } from './readMarker'
import { NO_GRANTS } from './taskMeta'
import { taskHref, taskKeyOf, type TaskRef } from './taskRef'
import type { Attachment, TaskLink, TaskWithProject } from './types'
import { useFencedTasks } from './useFencedTasks'
import { useReadMarker, useViewingState } from './useReadMarker'
import { useReplyDrafts } from './useReplyDrafts'
import { useTaskActions } from './useTaskActions'
import { POLL_GAP_MS } from './useTaskData'
import { useTimelineDisclosure } from './useTimelineDisclosure'
import type { EmbedMessage, WidgetMessage } from '../widget/messages'

const COMPOSER_HEIGHT = 135
const DRAG_THRESHOLD = 5
const NO_LINKS: TaskLink[] = []
const noop = () => {}

function OpenInNewIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V10" />
      <path d="M9 2h5v5M14 2 7.5 8.5" />
    </svg>
  )
}

export function EmbedPane({
  task,
  error,
  onClose,
  onDrag,
  onDragEnd,
  children,
}: {
  task: TaskWithProject | null
  error: string | null
  onClose?: () => void
  onDrag?: (dx: number, dy: number) => void
  onDragEnd?: () => void
  children?: ReactNode
}) {
  const interactive = !!(onClose || onDrag)

  function onHeaderPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    if ((e.target as Element).closest('a, button')) return
    e.preventDefault()
    const el = e.currentTarget
    const pointerId = e.pointerId
    el.setPointerCapture(pointerId)
    const startX = e.screenX
    const startY = e.screenY
    let dragging = false

    function cleanup() {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      el.classList.remove('dragging')
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
    }

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return
      const dx = ev.screenX - startX
      const dy = ev.screenY - startY
      if (!dragging) {
        if (Math.hypot(dx, dy) <= DRAG_THRESHOLD) return
        dragging = true
        el.classList.add('dragging')
      }
      onDrag?.(dx, dy)
    }

    function onUp(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return
      cleanup()
      if (dragging) onDragEnd?.()
      else onClose?.()
    }

    function onCancel(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return
      cleanup()
      if (dragging) onDragEnd?.()
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  return (
    <div className="detail embed">
      {task && (
        <div
          className={interactive ? 'embed-header draggable' : 'embed-header'}
          onPointerDown={interactive ? onHeaderPointerDown : undefined}
        >
          <span className="embed-title">{task.title}</span>
          <a
            className="icon-button"
            href={taskHref(task.projectSlug, task.id)}
            title="Open in lander"
            aria-label="Open in lander"
          >
            <OpenInNewIcon />
          </a>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {task ? children : !error && <div className="placeholder">Loading…</div>}
    </div>
  )
}

function useEmbeddedTask(taskRef: TaskRef, onPollError: (message: string | null) => void) {
  const { beginRefresh, ...fencedTasks } = useFencedTasks()
  const order = useRef(new MonotonicRequestGate())

  const load = useCallback(async () => {
    const request = order.current.begin()
    const commitRefresh = beginRefresh()
    try {
      const task = await loadTask(taskRef.projectSlug, taskRef.id)
      if (!order.current.settle(request)) return
      commitRefresh(() => [task])
      onPollError(null)
    } catch (e) {
      if (order.current.settle(request))
        onPollError(errorMessage(e))
    }
  }, [taskRef, beginRefresh, onPollError])

  useEffect(() => {
    const poll = startPoll(load, POLL_GAP_MS)
    return () => {
      order.current.invalidate()
      poll.stop()
    }
  }, [load])

  return { ...fencedTasks, refresh: load }
}

// The widget's panel holds this page in a frame of another origin, and the
// two talk only through these messages.
export const isFramed = () => window.parent !== window

// Sent to any origin, since the frame doesn't know the page's, and only a page
// lander lets frame the task can receive it.
export const tellWidget = (message: EmbedMessage) => window.parent.postMessage(message, '*')

function useWidgetMessage<T extends WidgetMessage['type']>(
  type: T,
  onMessage: (message: Extract<WidgetMessage, { type: T }>) => void,
) {
  const handler = useRef(onMessage)
  handler.current = onMessage
  useEffect(() => {
    if (!isFramed()) return
    const listener = (event: MessageEvent<WidgetMessage | undefined>) => {
      if (event.source === window.parent && event.data?.type === type)
        handler.current(event.data as Extract<WidgetMessage, { type: T }>)
    }
    window.addEventListener('message', listener)
    return () => window.removeEventListener('message', listener)
  }, [type])
}

// Whether the widget's panel is open, and whether it's in view, as the widget
// reports them. The frame's own focus can't decide either: the panel is read
// without being clicked into, and a closed panel's frame still runs.
function useWidgetView(): { open: boolean; active: boolean } {
  const [view, setView] = useState({ open: false, active: false })
  useWidgetMessage('lander-widget-view', (message) =>
    setView({ open: message.open === true, active: message.active === true }),
  )
  useEffect(() => {
    if (!isFramed()) return
    // Focus leaving this frame for another window fires nothing on the page
    // around it, so this tells the widget to look again.
    const onFocusChange = () => tellWidget({ type: 'lander-embed-focus' })
    window.addEventListener('focus', onFocusChange)
    window.addEventListener('blur', onFocusChange)
    tellWidget({ type: 'lander-embed-ready' })
    return () => {
      window.removeEventListener('focus', onFocusChange)
      window.removeEventListener('blur', onFocusChange)
    }
  }, [])
  return view
}

function PickElementIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 20H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v5" />
      <path d="m13 13 8 3-3.5 1.5L16 21z" />
    </svg>
  )
}

const openGalleryInWidget = (gallery: Gallery) =>
  tellWidget({ type: 'lander-embed-preview', gallery })
const closeWidget = () => tellWidget({ type: 'lander-embed-close' })
const dragWidget = (dx: number, dy: number) => tellWidget({ type: 'lander-embed-drag', dx, dy })
const endWidgetDrag = () => tellWidget({ type: 'lander-embed-drag-end' })

// The page the widget's preview frame holds: an attachment preview over the
// whole of the app's page, opened from the panel's conversation.
export function EmbedPreview({ projectSlug }: { projectSlug: string }) {
  const [gallery, setGallery] = useState<Gallery | null>(null)
  const load = useCallback(
    (file: Attachment) => loadAttachment(projectSlug, file.id),
    [projectSlug],
  )
  const announced = useRef(false)
  useWidgetMessage('lander-widget-preview', (message) => setGallery(message.gallery))
  useEffect(() => {
    if (announced.current) return
    announced.current = true
    tellWidget({ type: 'lander-preview-ready' })
  }, [])
  const close = useCallback(() => {
    setGallery(null)
    tellWidget({ type: 'lander-preview-closed' })
  }, [])
  if (!gallery) return null
  return (
    <GalleryModal
      gallery={gallery}
      load={load}
      onSelect={(index) => setGallery({ ...gallery, index })}
      onClose={close}
    />
  )
}

// What the widget's button shows.
function useReportToWidget(task: TaskWithProject | null) {
  const unread = task ? isUnread(task) : false
  const riding = task?.status === 'riding'
  useEffect(() => {
    if (isFramed()) tellWidget({ type: 'lander-task-state', unread, riding })
  }, [unread, riding])
}

export function EmbedTask({ taskRef }: { taskRef: TaskRef }) {
  const [error, setError] = useState<string | null>(null)
  const [pollError, setPollError] = useState<string | null>(null)
  const { refresh, ...fencedTasks } = useEmbeddedTask(taskRef, setPollError)
  const { tasks } = fencedTasks
  const task = tasks[0] ?? null
  const currentRef = useRef(task)
  currentRef.current = task

  const { markSeen, runTaskAction, allowTool, tryAgain, answerAsk, answeringBy } =
    useTaskActions({ currentRef, refresh, setError, ...fencedTasks })
  const { readUpTo, setReadUpTo, tabActive } = useViewingState(DEFAULT_VIEW, tasks)
  const widget = useWidgetView()
  const framed = isFramed()
  useReadMarker({
    current: task,
    readUpTo,
    tabActive: framed ? widget.active : tabActive,
    markSeen,
  })
  useReportToWidget(task)
  const disclosure = useTimelineDisclosure(task)
  const [composerHeight, setComposerHeight] = usePersistentState(
    'lander:size:embedComposer',
    COMPOSER_HEIGHT,
  )
  const draft = useReplyDrafts(task, {
    setError,
    onSent: noop,
    refresh,
    taskLinks: NO_LINKS,
    taskLinksLoaded: false,
  })
  // The picked element's reference goes where the reply's cursor was.
  const attachRef = useRef<AttachFiles | null>(null)
  useWidgetMessage('lander-widget-picked', (message) =>
    attachRef.current?.([new File([message.reference], 'element', { type: 'text/plain' })]),
  )
  const pickButton = framed && !task?.archived && (
    <IconButton
      label="Pick an element"
      title="Pick an element on the page"
      disabled={draft?.sending}
      onClick={() => tellWidget({ type: 'lander-embed-pick' })}
    >
      <PickElementIcon />
    </IconButton>
  )

  return (
    <EmbedPane
      task={task}
      error={error ?? pollError}
      onClose={framed ? closeWidget : undefined}
      onDrag={framed ? dragWidget : undefined}
      onDragEnd={framed ? endWidgetDrag : undefined}
    >
      {task && (
        <>
          <ErrorBoundary label="this task">
            <OpenGalleryContext.Provider value={framed ? openGalleryInWidget : null}>
              {/* Rendered only while the panel is open, so each opening lays it out
                  and scrolls to the first unread entry, as opening a task does. */}
              {(!framed || widget.open) && (
                <Conversation
                  task={task}
                  grants={NO_GRANTS}
                  disclosure={disclosure}
                  reveal={null}
                  answering={answeringBy[taskKeyOf(task)] ?? false}
                  onReadUpTo={setReadUpTo}
                  allowTool={allowTool}
                  answerAsk={answerAsk}
                  onTaskAction={runTaskAction}
                  onRetry={tryAgain}
                />
              )}
            </OpenGalleryContext.Provider>
          </ErrorBoundary>
          <ResizeHandle
            height={composerHeight}
            setHeight={setComposerHeight}
            min={96}
            reserveTop={200}
            label="Resize reply area"
          />
          {draft && (
            <ErrorBoundary label="the reply box">
              <Composer
                task={task}
                height={composerHeight}
                draft={draft}
                showUsage={false}
                actions={pickButton}
                attachRef={attachRef}
              />
            </ErrorBoundary>
          )}
        </>
      )}
    </EmbedPane>
  )
}
