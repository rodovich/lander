export type HorizontalEdge = 'left' | 'right'
export type VerticalEdge = 'top' | 'bottom'

export interface PanelPosition {
  x: { edge: HorizontalEdge; offset: number }
  y: { edge: VerticalEdge; offset: number }
}

export const EDGE_MARGIN = 16
export const SNAP_DISTANCE = 5

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function maxOffset(viewport: number, size: number): number {
  return Math.max(EDGE_MARGIN, viewport - size - EDGE_MARGIN)
}

function snapAxis<A extends string, B extends string>(
  coord: number,
  size: number,
  viewport: number,
  startEdge: A,
  endEdge: B,
): { edge: A | B; offset: number } {
  const clamped = clamp(coord, EDGE_MARGIN, maxOffset(viewport, size))
  const dStart = clamped - EDGE_MARGIN
  const endOffset = viewport - (clamped + size)
  const dEnd = endOffset - EDGE_MARGIN
  if (dStart <= SNAP_DISTANCE) return { edge: startEdge, offset: EDGE_MARGIN }
  if (dEnd <= SNAP_DISTANCE) return { edge: endEdge, offset: EDGE_MARGIN }
  return dStart <= dEnd
    ? { edge: startEdge, offset: Math.round(clamped) }
    : { edge: endEdge, offset: Math.round(endOffset) }
}

export function computePanelPosition({
  left,
  top,
  width,
  height,
  viewportWidth,
  viewportHeight,
  homeBottom,
}: {
  left: number
  top: number
  width: number
  height: number
  viewportWidth: number
  viewportHeight: number
  homeBottom?: number
}): PanelPosition | null {
  const x = snapAxis(left, width, viewportWidth, 'left', 'right')
  const clampedTop = clamp(top, EDGE_MARGIN, maxOffset(viewportHeight, height))
  const bottom = viewportHeight - (clampedTop + height)
  if (
    x.edge === 'left' &&
    x.offset === EDGE_MARGIN &&
    homeBottom !== undefined &&
    Math.abs(bottom - homeBottom) <= SNAP_DISTANCE
  ) {
    return null
  }
  const y = snapAxis(top, height, viewportHeight, 'top', 'bottom')
  return { x, y }
}

export function clampPanelPosition(
  position: PanelPosition,
  {
    width,
    height,
    viewportWidth,
    viewportHeight,
  }: { width: number; height: number; viewportWidth: number; viewportHeight: number },
): PanelPosition {
  return {
    x: {
      edge: position.x.edge,
      offset: clamp(position.x.offset, EDGE_MARGIN, maxOffset(viewportWidth, width)),
    },
    y: {
      edge: position.y.edge,
      offset: clamp(position.y.offset, EDGE_MARGIN, maxOffset(viewportHeight, height)),
    },
  }
}

export function parsePanelPosition(raw: string | null): PanelPosition | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as PanelPosition
  } catch {
    return null
  }
}
