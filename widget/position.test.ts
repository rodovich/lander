import { describe, expect, it } from 'vitest'
import {
  EDGE_MARGIN,
  SNAP_DISTANCE,
  clampPanelPosition,
  computePanelPosition,
  parsePanelPosition,
} from './position'

const VIEWPORT = { width: 500, height: 500, viewportWidth: 1280, viewportHeight: 800 }

describe('computePanelPosition', () => {
  it('snaps to the nearest edge when within the snap distance', () => {
    const topRight = computePanelPosition({
      ...VIEWPORT,
      left: 1280 - 500 - EDGE_MARGIN - SNAP_DISTANCE,
      top: EDGE_MARGIN + SNAP_DISTANCE,
    })
    expect(topRight).toEqual({
      x: { edge: 'right', offset: EDGE_MARGIN },
      y: { edge: 'top', offset: EDGE_MARGIN },
    })
  })

  it('clamps positions dragged past the viewport edges', () => {
    const pastBottomRight = computePanelPosition({
      ...VIEWPORT,
      left: 2000,
      top: 2000,
    })
    expect(pastBottomRight).toEqual({
      x: { edge: 'right', offset: EDGE_MARGIN },
      y: { edge: 'bottom', offset: EDGE_MARGIN },
    })

    const pastTopLeft = computePanelPosition({
      ...VIEWPORT,
      left: -100,
      top: -100,
    })
    expect(pastTopLeft).toEqual({
      x: { edge: 'left', offset: EDGE_MARGIN },
      y: { edge: 'top', offset: EDGE_MARGIN },
    })
  })

  it('anchors free positions to whichever edge is closer on each axis', () => {
    const pos = computePanelPosition({
      ...VIEWPORT,
      left: 500, // 500 from left, 280 from right -> right
      top: 100, // 100 from top, 200 from bottom -> top
    })
    expect(pos).toEqual({
      x: { edge: 'right', offset: 280 },
      y: { edge: 'top', offset: 100 },
    })
  })

  it('snaps back to the home position when dragged near it at the left edge', () => {
    const homeBottom = 62
    const homeTop = 800 - 500 - homeBottom
    expect(
      computePanelPosition({
        ...VIEWPORT,
        left: EDGE_MARGIN + SNAP_DISTANCE,
        top: homeTop - SNAP_DISTANCE,
        homeBottom,
      }),
    ).toBeNull()
  })
})

describe('clampPanelPosition', () => {
  it('keeps stored offsets within a smaller viewport', () => {
    expect(
      clampPanelPosition(
        { x: { edge: 'right', offset: 400 }, y: { edge: 'bottom', offset: 300 } },
        { width: 500, height: 500, viewportWidth: 700, viewportHeight: 600 },
      ),
    ).toEqual({
      x: { edge: 'right', offset: 184 },
      y: { edge: 'bottom', offset: 84 },
    })
  })
})

describe('parsePanelPosition', () => {
  it('round-trips valid positions and ignores unreadable storage', () => {
    const pos = { x: { edge: 'right' as const, offset: 16 }, y: { edge: 'top' as const, offset: 40 } }
    expect(parsePanelPosition(JSON.stringify(pos))).toEqual(pos)
    expect(parsePanelPosition(null)).toBeNull()
    expect(parsePanelPosition('not json')).toBeNull()
  })
})
