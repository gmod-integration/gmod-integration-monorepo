import { describe, expect, it } from 'vitest'
import {
  customValueTitle,
  formatConfiguredCustomValue,
  formatCustomValue,
  MAX_CUSTOM_VALUE_KEY_LENGTH,
  MAX_CUSTOM_VALUE_TEXT_LENGTH,
  MAX_CUSTOM_VALUES,
  numericCustomValue,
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

describe('numericCustomValue', () => {
  it.each([
    [2500, 2500],
    ['2500', 2500],
    ['-1.5', -1.5],
    ['12abc', null],
    ['', null],
    [true, null],
    ['9'.repeat(400), null],
  ])('reads %j as %j', (value, expected) => {
    expect(numericCustomValue(value)).toBe(expected)
  })
})

describe('formatConfiguredCustomValue', () => {
  it('keeps the default behaviour for auto, a missing setting and values that are not numbers', () => {
    expect(formatConfiguredCustomValue('auto', 'money', 5, 'en')).toBe('$5')
    expect(formatConfiguredCustomValue(undefined, 'money', 5, 'en')).toBe('$5')
    expect(formatConfiguredCustomValue('currency', 'job', 'Police', 'en')).toBe('Police')
  })

  it('applies the configured format to numbers', () => {
    expect(formatConfiguredCustomValue('number', 'money', 1234.5, 'en-US')).toBe('1,234.5')
    expect(formatConfiguredCustomValue('currency', 'level', '1200', 'en-US')).toBe('$1,200')
    expect(formatConfiguredCustomValue('currency', 'level', 3, '')).toBe('$3')
    expect(formatConfiguredCustomValue('duration', 'played', 3661, 'en')).toBe('1h 1m 1s')
    expect(formatConfiguredCustomValue('duration', 'played', -5, 'en')).toBe('0s')
    expect(formatConfiguredCustomValue('text', 'money', 2500, 'en-US')).toBe('2500')
  })
})

describe('customValueTitle', () => {
  const translate = async (key: string) => `t:${key}`

  it('prefers the server label and emoji, then the built-in ones, then the raw key', async () => {
    expect(await customValueTitle({ label: 'Cash', emoji: '💵' }, 'money', translate)).toBe('💵⠀Cash')
    expect(await customValueTitle({ label: null, emoji: null }, 'money', translate)).toBe('💰⠀t:money')
    expect(await customValueTitle(undefined, 'quests', translate)).toBe('quests')
    expect(await customValueTitle({ label: 'Quests', emoji: null }, 'quests', translate)).toBe('Quests')
  })
})
