import { useId, type ComponentProps } from 'react'

export function IconButton({
  label,
  title = label,
  compact,
  className,
  children,
  ...props
}: Omit<ComponentProps<'button'>, 'title'> & {
  label: string
  title?: string | null
  compact?: boolean
}) {
  return (
    <button
      type="button"
      className={
        'icon-button' +
        (compact ? ' compact' : '') +
        (className ? ` ${className}` : '')
      }
      title={title ?? undefined}
      aria-label={label}
      {...props}
    >
      {children}
    </button>
  )
}

export function CloseIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M6 6l12 12M18 6L6 18"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function KebabIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
    >
      <circle cx="12" cy="5" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="12" cy="19" r="2" />
    </svg>
  )
}

const STAR_PATH =
  'M12 3.2l2.7 5.47 6.03.88-4.37 4.25 1.03 6-5.39-2.83-5.39 2.83 1.03-6-4.37-4.25 6.03-.88z'

// The filled star covers exactly the outline star's area, so toggling doesn't
// change its size. Filling and stroking the path directly would paint the rim
// twice, darkening it under a translucent color like --muted; masking a single
// fill with the stroked shape paints every pixel once.
export function StarIcon({ filled, size = 15 }: { filled: boolean; size?: number }) {
  const maskId = useId()
  const shape = { d: STAR_PATH, strokeWidth: 1.8, strokeLinejoin: 'round' as const }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      {filled ? (
        <>
          <mask id={maskId}>
            <path {...shape} fill="white" stroke="white" />
          </mask>
          <rect width="24" height="24" fill="currentColor" mask={`url(#${maskId})`} />
        </>
      ) : (
        <path {...shape} fill="none" stroke="currentColor" />
      )}
    </svg>
  )
}

// Click and key handlers for a button that may sit inside a task row, which
// would otherwise take the button's clicks and Enter/Space to select the task
// and its arrow keys to move row focus. Escape still bubbles, to close a popup
// the button sits in.
export function isolatedButtonHandlers(
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void,
) {
  return {
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation()
      onClick(e)
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key !== 'Escape') e.stopPropagation()
    },
  }
}

export function StarButton({
  starred,
  onToggle,
}: {
  starred: boolean
  onToggle: () => void
}) {
  return (
    <IconButton
      label={starred ? 'Unstar' : 'Star'}
      className={'star-button' + (starred ? ' starred' : '')}
      {...isolatedButtonHandlers(onToggle)}
    >
      <StarIcon filled={starred} />
    </IconButton>
  )
}
