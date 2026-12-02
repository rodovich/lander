import { Fragment, useEffect, useRef, useState } from 'react'
import { CopyButton } from './copyButton'
import { useAnchoredPopup } from './hooks'
import { CloseIcon, IconButton, KebabIcon } from './iconButton'
import type { TaskAction, TaskActionOption } from './taskActions'

// Copies a task's id, styled to sit beside the title's sparkle and fade in with
// it on hover. It wears a link, not a clipboard: the id is how one task
// addresses another, and the clipboard now belongs to the conversation copy.
export function CopyIdButton({ id }: { id: string }) {
  return (
    <CopyButton
      text={id}
      label="Copy task ID"
      icon={
        <g
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10.5 13.5a4.5 4.5 0 0 0 6.6.4l2.6-2.6a4.5 4.5 0 0 0-6.4-6.4l-1.5 1.5" />
          <path d="M13.5 10.5a4.5 4.5 0 0 0-6.6-.4l-2.6 2.6a4.5 4.5 0 0 0 6.4 6.4l1.5-1.5" />
        </g>
      }
    />
  )
}

// Copies the conversation as markdown — everything the reader can see, with
// collapsed stretches and closed tool details left as the summaries they show
// (see conversationMarkdown). Sits at the far right of the title row, apart
// from the controls that act on the task itself.
export function CopyConversationButton({ markdown }: { markdown: () => string }) {
  return (
    <CopyButton
      text={markdown}
      label="Copy conversation as markdown"
      className="copy-conversation"
    />
  )
}

// One line of an actions menu: what it says, what it does, and whether a
// separator rules it off from the item above it.
export type MenuItem = {
  key: string
  label: React.ReactNode
  className?: string
  separatorBefore?: boolean
  // Set on a pick-one menu's items: whether this is the current pick.
  checked?: boolean
  onSelect: () => void
}

// The shell every actions menu wears: a trigger that opens a popup of items,
// with roving arrow-key navigation inside it. The popup is fixed-anchored to the
// trigger's live rect (see useAnchoredPopup), so neither the scrolling task list
// nor the detail header can clip it, and it flips above the trigger when there
// isn't room below. Clicks and keys are kept from bubbling, because a menu on a
// task row sits inside a row that selects on click and moves focus on arrows.
export function ActionsMenu({
  className = 'task-menu',
  popupClassName,
  trigger,
  triggerLabel,
  compact,
  items,
  autoFocusTrigger,
  disabled,
}: {
  className?: string
  popupClassName?: string
  trigger?: { className: string; content: React.ReactNode }
  // Names the trigger for assistive tech.
  triggerLabel: string
  compact?: boolean
  items: MenuItem[]
  autoFocusTrigger?: boolean
  disabled?: boolean
}) {
  const { open, setOpen, containerRef, triggerRef, popupRef, popupStyle, positioned } =
    useAnchoredPopup({ gap: 4 })
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])

  // Move focus into the menu once it opens, so the arrow keys (and Escape) have
  // somewhere to start. The popup is hidden until it has been positioned, and a
  // hidden item can't take focus.
  useEffect(() => {
    if (positioned) itemRefs.current[0]?.focus()
  }, [positioned])

  // Roving arrow-key navigation within the open menu. Each key is stopped from
  // bubbling to the row's own key handler (which would move row focus or select
  // the task); Enter/Space fall through to the focused item's click.
  function onMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const count = items.length
    const focusAt = (i: number) =>
      itemRefs.current[((i % count) + count) % count]?.focus()
    const idx = itemRefs.current.findIndex((el) => el === document.activeElement)
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        e.stopPropagation()
        focusAt(idx + 1)
        break
      case 'ArrowUp':
        e.preventDefault()
        e.stopPropagation()
        focusAt(idx < 0 ? count - 1 : idx - 1)
        break
      case 'Home':
        e.preventDefault()
        e.stopPropagation()
        focusAt(0)
        break
      case 'End':
        e.preventDefault()
        e.stopPropagation()
        focusAt(count - 1)
        break
      case 'Enter':
      case ' ':
        e.stopPropagation()
        break
      case 'Escape':
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
        break
    }
  }

  if (items.length === 0) return null

  const triggerProps = {
    ref: triggerRef,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    autoFocus: autoFocusTrigger,
    disabled,
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation()
      setOpen((o) => !o)
    },
    // Keep Enter/Space (and arrows) from bubbling to the row's key handler,
    // which would otherwise select the task or move row focus. Escape still
    // bubbles, to close a popup the menu sits in.
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key !== 'Escape') e.stopPropagation()
    },
  }

  return (
    <div className={className} ref={containerRef}>
      {trigger ? (
        <button
          type="button"
          className={trigger.className}
          aria-label={triggerLabel}
          {...triggerProps}
        >
          {trigger.content}
        </button>
      ) : (
        <IconButton
          label={triggerLabel}
          title={null}
          compact={compact}
          {...triggerProps}
        >
          <KebabIcon size={compact ? 13 : 15} />
        </IconButton>
      )}
      {open && (
        <div
          ref={popupRef}
          className={'popup task-menu-popup' + (popupClassName ? ` ${popupClassName}` : '')}
          role="menu"
          style={popupStyle}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item, i) => (
            <Fragment key={item.key}>
              {item.separatorBefore && i > 0 && (
                <div className="task-menu-sep" role="separator" />
              )}
              <button
                ref={(el) => {
                  itemRefs.current[i] = el
                }}
                type="button"
                role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
                aria-checked={item.checked}
                tabIndex={-1}
                className={'task-menu-item' + (item.className ? ` ${item.className}` : '')}
                onClick={(e) => {
                  e.stopPropagation()
                  setOpen(false)
                  item.onSelect()
                }}
              >
                {item.label}
              </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}

// The kebab (⋮) menu on a task list row and in the detail header. It draws the
// actions it's handed — which ones a task offers is availableTaskActions' call
// — with a separator wherever one group of them gives way to the next.
export function TaskActionsMenu({
  actions,
  onAction,
}: {
  actions: TaskActionOption[]
  onAction: (action: TaskAction) => void
}) {
  if (actions.length === 0) return null
  return (
    <KebabMenu
      label="Task actions"
      items={actions.map(({ action, label, group }, i) => ({
        key: action,
        label,
        className: `task-menu-item-${action}`,
        separatorBefore: i > 0 && actions[i - 1].group !== group,
        onSelect: () => onAction(action),
      }))}
    />
  )
}

// A pick-one filter. At its default it's a dropdown whose items check the pick
// off; set to anything else it's a chip naming the pick, so the way back to the
// default is one click on its × rather than a trip through the menu.
export function FilterMenu<T extends string>({
  label,
  options,
  value,
  defaultValue,
  onChange,
}: {
  // Names the trigger for assistive tech.
  label: string
  options: { value: T; label: string }[]
  value: T
  defaultValue: T
  onChange: (value: T) => void
}) {
  const picked = options.find((o) => o.value === value)?.label
  // Clearing unmounts the × that had focus, so the dropdown that replaces the
  // chip takes it. Only a click on the × earns that: a return to the default
  // from elsewhere (routing to an inbox task) leaves focus where it is.
  const [cleared, setCleared] = useState(false)
  if (value !== defaultValue) {
    if (cleared) setCleared(false)
    return (
      <div className="filter-chip">
        {picked}
        <IconButton
          className="filter-chip-clear"
          label={`Clear ${picked}`}
          onClick={() => {
            setCleared(true)
            onChange(defaultValue)
          }}
        >
          <CloseIcon size={13} />
        </IconButton>
      </div>
    )
  }
  return (
    <ActionsMenu
      className="filter-menu"
      triggerLabel={label}
      autoFocusTrigger={cleared}
      trigger={{
        className: 'filter-menu-trigger',
        content: (
          <>
            {picked}
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
              <path
                d="m6 9 6 6 6-6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </>
        ),
      }}
      items={options.map((o) => ({
        key: o.value,
        label: (
          <>
            <span className="filter-menu-check">{o.value === value ? '✓' : ''}</span>
            {o.label}
          </>
        ),
        className: 'filter-menu-item',
        checked: o.value === value,
        onSelect: () => onChange(o.value),
      }))}
    />
  )
}

export function KebabMenu({
  label,
  className,
  compact,
  items,
  disabled,
}: {
  label: string
  className?: string
  compact?: boolean
  items: MenuItem[]
  disabled?: boolean
}) {
  return (
    <ActionsMenu
      className={className}
      triggerLabel={label}
      compact={compact}
      items={items}
      disabled={disabled}
    />
  )
}

// The kebab on a section header (a status, or a date subheader within a split
// status). Its one action archives every task in that section at once. Shares
// the row kebab's trigger and popup styling.
export function SectionActionsMenu({
  count,
  onArchive,
}: {
  count: number
  onArchive: () => void
}) {
  return (
    <KebabMenu
      className="task-menu section-menu"
      label="Section actions"
      items={[
        {
          key: 'archive',
          label: `Archive ${count} ${count === 1 ? 'task' : 'tasks'}`,
          className: 'task-menu-item-archive',
          onSelect: onArchive,
        },
      ]}
    />
  )
}
