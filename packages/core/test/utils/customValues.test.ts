import { describe, expect, it } from 'vitest'
import {
  formatCustomValue,
  MAX_CUSTOM_VALUE_KEY_LENGTH,
  MAX_CUSTOM_VALUE_TEXT_LENGTH,
  MAX_CUSTOM_VALUES,
  parseStoredCustomValues,
  sanitizeCustomValues,
} from '../../src/utils/customValues.js'

describe('sanitizeCustomValues', () => {
  it('keeps strings, finite numbers and booleans', () => {
    expect(sanitizeCustomValues({ money: 2500, job: 'Police', vip: true })).toEqual({
      money: 2500,
      job: 'Police',
      vip: true,
    })
  })

  it('drops nested tables, null and non-finite numbers instead of rejecting the player', () => {
    expect(sanitizeCustomValues({ inventory: { a: 1 }, list: [1], gone: null, broken: Infinity, ok: 1 })).toEqual({
      ok: 1,
    })
  })

  it.each([undefined, null, 'text', 5, [], ['a']])('treats %j as no values', (input) => {
    expect(sanitizeCustomValues(input)).toEqual({})
  })

  it('bounds the number of values, the key length and the text length', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_CUSTOM_VALUES + 5 }, (_, i) => [`k${i}`, i]))
    expect(Object.keys(sanitizeCustomValues(many))).toHaveLength(MAX_CUSTOM_VALUES)
    const long = 'x'.repeat(MAX_CUSTOM_VALUE_KEY_LENGTH + 1)
    expect(sanitizeCustomValues({ [long]: 1, '': 2, kept: 3 })).toEqual({ kept: 3 })
    expect(sanitizeCustomValues({ job: 'y'.repeat(1000) }).job).toHaveLength(MAX_CUSTOM_VALUE_TEXT_LENGTH)
  })

  it('does not count dropped entries against the limit', () => {
    const input = {
      nested: {},
      ...Object.fromEntries(Array.from({ length: MAX_CUSTOM_VALUES }, (_, i) => [`k${i}`, i])),
    }
    expect(Object.keys(sanitizeCustomValues(input))).toHaveLength(MAX_CUSTOM_VALUES)
  })
})

describe('parseStoredCustomValues', () => {
  it('reads current rows', () => {
    expect(parseStoredCustomValues('{"money":5,"job":"Police"}')).toEqual({ money: 5, job: 'Police' })
  })

  it('unwraps rows that older releases encoded twice', () => {
    expect(parseStoredCustomValues(JSON.stringify(JSON.stringify({ money: 5 })))).toEqual({ money: 5 })
    expect(parseStoredCustomValues('"{}"')).toEqual({})
  })

  it.each([null, undefined, '', 'not json', '"not json either"', '[]', '7'])('reads %j as no values', (raw) => {
    expect(parseStoredCustomValues(raw)).toEqual({})
  })
})

describe('formatCustomValue', () => {
  it('shows game money with the in-game dollar sign whatever the Discord locale is', () => {
    expect(formatCustomValue('money', 2500, 'fr')).toBe('$' + (2500).toLocaleString('fr'))
    expect(formatCustomValue('bank', '1200.5', 'en-US')).toBe('$1,200.5')
  })

  it('groups other numbers in the guild locale', () => {
    expect(formatCustomValue('ps2Points', 12000, 'en-US')).toBe('12,000')
    expect(formatCustomValue('level', '7', '')).toBe('7')
  })

  it('keeps text and booleans as they are', () => {
    expect(formatCustomValue('job', 'Police', 'en')).toBe('Police')
    expect(formatCustomValue('money', '', 'en')).toBe('')
    expect(formatCustomValue('vip', true, 'en')).toBe('true')
  })
})
