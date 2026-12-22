import { PermanentWatcherError } from './types'

export function parseFlag(value: string | undefined, name: string): boolean {
  if (value === undefined) return false
  if (value !== 'true') throw new PermanentWatcherError(`${name} must be "true" when given`)
  return true
}

export function parseSince(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!value.trim() || Number.isNaN(Date.parse(value)))
    throw new PermanentWatcherError(`since must be a date and time, not "${value}"`)
  return new Date(value).toISOString()
}

export function optionalNonEmpty(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!trimmed) throw new PermanentWatcherError(`${name} must not be empty`)
  return trimmed
}
