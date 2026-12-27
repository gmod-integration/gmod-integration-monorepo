import type { CustomValueFormat } from '@gmod/schema/server/CustomValueSettingsSchema.js'
import { secToTime } from './discordFormat.js'

/** A custom value as the platform keeps it: a short scalar the addon reported for one player. */
export type CustomValue = string | number | boolean
export type CustomValueMap = Record<string, CustomValue>

/** Bounds on what one player may carry, applied wherever values enter storage or a message. */
export const MAX_CUSTOM_VALUES = 32
export const MAX_CUSTOM_VALUE_KEY_LENGTH = 64
export const MAX_CUSTOM_VALUE_TEXT_LENGTH = 256

/**
 * Keeps the scalar entries of an addon-reported table, within the platform bounds. Anything else is dropped
 * rather than rejected: a value one server sets by mistake must never stop that server's events.
 */
export function sanitizeCustomValues(input: unknown): CustomValueMap {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const values: CustomValueMap = {}
  let count = 0
  for (const [key, value] of Object.entries(input)) {
    if (count >= MAX_CUSTOM_VALUES) break
    if (key.length === 0 || key.length > MAX_CUSTOM_VALUE_KEY_LENGTH) continue
    if (typeof value === 'string') values[key] = value.slice(0, MAX_CUSTOM_VALUE_TEXT_LENGTH)
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) values[key] = value
    else continue
    count++
  }
  return values
}

/** Reads stored values; releases before 2026-04 encoded them twice, as a JSON string holding the object. */
export function parseStoredCustomValues(raw: string | null | undefined): CustomValueMap {
  if (!raw) return {}
  try {
    let parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'string') parsed = JSON.parse(parsed)
    return sanitizeCustomValues(parsed)
  } catch {
    return {}
  }
}

/** Built-in integrations of the addon, with the label key and emoji they show under. */
export const KNOWN_CUSTOM_VALUES: Record<string, { emoji: string; currency?: true }> = {
  money: { emoji: '💰', currency: true },
  bank: { emoji: '🏦', currency: true },
  job: { emoji: '👔' },
  level: { emoji: '⭐' },
  xp: { emoji: '✨' },
  ps2Points: { emoji: '🪙' },
  ps2PremiumPoints: { emoji: '💎' },
}

/** Game money is not a real currency: it keeps the in-game `$` sign whatever the Discord locale is. */
export function formatCustomValue(key: string, value: CustomValue, lang: string): string {
  const amount = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (value === '' || !Number.isFinite(amount)) return String(value)
  const number = amount.toLocaleString(lang || 'en', { maximumFractionDigits: 2 })
  return KNOWN_CUSTOM_VALUES[key]?.currency ? '$' + number : number
}

/** The number a value stands for, numeric text included, or null: only numbers can be ranked. */
export function numericCustomValue(value: CustomValue): number | null {
  if (typeof value === 'number') return value
  if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** Formats a value as the server configured its key; `auto` and values that do not fit a format keep the default. */
export function formatConfiguredCustomValue(
  format: CustomValueFormat | undefined,
  key: string,
  value: CustomValue,
  lang: string,
): string {
  const number = numericCustomValue(value)
  if (format === 'text') return String(value)
  if (number === null || !format || format === 'auto') return formatCustomValue(key, value, lang)
  if (format === 'duration') return secToTime(Math.max(0, Math.round(number))) || '0s'
  const grouped = number.toLocaleString(lang || 'en', { maximumFractionDigits: 2 })
  return format === 'currency' ? '$' + grouped : grouped
}

/** The heading of a value: the server's label and emoji first, then the built-in ones, then the raw key. */
export async function customValueTitle(
  display: { label: string | null; emoji: string | null } | undefined,
  key: string,
  translate: (key: string) => Promise<string>,
): Promise<string> {
  const known = KNOWN_CUSTOM_VALUES[key]
  const label = display?.label || (known ? await translate(key) : key)
  const emoji = display?.emoji || known?.emoji
  return emoji ? emoji + '⠀' + label : label
}
