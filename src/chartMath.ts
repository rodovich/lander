import type { ChartSeries } from './charts'

// A heatmap's nonzero shades: its color mixed into the page at rising
// strengths.
export const HEAT_SHADES = [20, 40, 60, 80, 100]

// A tick step of 1, 2, or 5 times a power of ten that splits `max` into about
// four intervals.
export function niceStep(max: number): number {
  if (max <= 0) return 1
  const raw = max / 4
  const power = 10 ** Math.floor(Math.log10(raw))
  return [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw)!
}

// Which shade a count takes: -1 (empty) for zero, otherwise one of the
// nonzero shades by its share of the busiest cell.
export function heatStep(count: number, max: number): number {
  if (count <= 0 || max <= 0) return -1
  return Math.min(HEAT_SHADES.length - 1, Math.ceil((count / max) * HEAT_SHADES.length) - 1)
}

// A readout's number and word. Counts read as whole numbers, the bars carrying
// the precision; a series that formats its values reads as that text alone.
export function readout(value: number, series: ChartSeries): [string, string] {
  if (series.format) return [series.format(value), '']
  const n = Math.round(value)
  const word = series.readout
    ? n === 1
      ? series.readout.one
      : series.readout.other
    : series.label
  return [n.toLocaleString(), word]
}
