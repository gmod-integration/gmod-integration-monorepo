import { describe, expect, it } from 'vitest'
import {
  CustomValueSettingsSaveSchema,
  CustomValueSettingsSchema,
  MAX_SERVER_CUSTOM_VALUE_KEYS,
} from '../../src/server/CustomValueSettingsSchema.js'

const input = {
  key: 'money',
  label: 'Cash',
  emoji: '💰',
  format: 'currency',
  showInStats: true,
  leaderboard: true,
}

describe('custom value settings contract', () => {
  it('accepts owned display options and the detected facts it reports back', () => {
    expect(
      CustomValueSettingsSaveSchema.safeParse({ values: [input, { ...input, key: 'job', label: null, emoji: null }] })
        .success,
    ).toBe(true)
    expect(
      CustomValueSettingsSchema.safeParse({
        values: [{ ...input, isNumeric: true, lastSeenAt: '2026-12-27T12:00:00.000Z' }],
      }).success,
    ).toBe(true)
  })

  it.each([
    { values: [{ ...input, format: 'percent' }] },
    { values: [{ ...input, key: '' }] },
    { values: [{ ...input, key: 'k'.repeat(65) }] },
    { values: [{ ...input, label: 'l'.repeat(65) }] },
    { values: [{ ...input, emoji: 'e'.repeat(65) }] },
    { values: [{ ...input, isNumeric: true }] },
    { values: [input, input] },
    { values: Array.from({ length: MAX_SERVER_CUSTOM_VALUE_KEYS + 1 }, (_, i) => ({ ...input, key: `k${i}` })) },
    { values: [], serverID: 's1' },
  ])('refuses a malformed save: %#', (value) => {
    expect(CustomValueSettingsSaveSchema.safeParse(value).success).toBe(false)
  })

  it('trims labels and emoji before measuring them', () => {
    const parsed = CustomValueSettingsSaveSchema.parse({ values: [{ ...input, label: '  Cash  ', emoji: ' 💰 ' }] })
    expect(parsed.values[0]).toMatchObject({ label: 'Cash', emoji: '💰' })
  })
})
