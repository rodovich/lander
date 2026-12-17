import type { KeyboardEvent, MouseEvent } from 'react'

// Click and key handlers for a button that may sit inside a task row, which
// would otherwise take the button's clicks and Enter/Space to select the task
// and its arrow keys to move row focus. Escape still bubbles, to close a popup
// the button sits in.
export function isolatedButtonHandlers(
  onClick: (e: MouseEvent<HTMLButtonElement>) => void,
) {
  return {
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation()
      onClick(e)
    },
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key !== 'Escape') e.stopPropagation()
    },
  }
}
