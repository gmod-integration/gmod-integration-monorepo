import { z } from 'zod'

/** How a value is shown: `auto` keeps the built-in behaviour (game money with `$`, grouped numbers, text as is). */
export const CustomValueFormatSchema = z.enum(['auto', 'number', 'currency', 'text', 'duration'])

/** The keys a server can configure are the ones its addon reported; at most this many are tracked per server. */
export const MAX_SERVER_CUSTOM_VALUE_KEYS = 100

export const CustomValueSettingInputSchema = z
  .object({
    key: z.string().min(1).max(64),
    label: z.string().trim().max(64).nullable(),
    emoji: z.string().trim().max(64).nullable(),
    format: CustomValueFormatSchema,
    showInStats: z.boolean(),
    leaderboard: z.boolean(),
  })
  .strict()

export const CustomValueSettingSchema = CustomValueSettingInputSchema.extend({
  isNumeric: z.boolean(),
  lastSeenAt: z.string().datetime({ offset: true }),
}).strict()

export const CustomValueSettingsSchema = z
  .object({ values: z.array(CustomValueSettingSchema).max(MAX_SERVER_CUSTOM_VALUE_KEYS) })
  .strict()

export const CustomValueSettingsSaveSchema = z
  .object({ values: z.array(CustomValueSettingInputSchema).max(MAX_SERVER_CUSTOM_VALUE_KEYS) })
  .strict()
  .superRefine((value, context) => {
    const keys = value.values.map(({ key }) => key)
    if (new Set(keys).size !== keys.length)
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['values'], message: 'A key may only occur once.' })
  })

export type CustomValueFormat = z.infer<typeof CustomValueFormatSchema>
export type CustomValueSettingInput = z.infer<typeof CustomValueSettingInputSchema>
export type CustomValueSetting = z.infer<typeof CustomValueSettingSchema>
export type CustomValueSettings = z.infer<typeof CustomValueSettingsSchema>
export type CustomValueSettingsSave = z.infer<typeof CustomValueSettingsSaveSchema>
