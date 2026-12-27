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
