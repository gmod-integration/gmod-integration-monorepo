import express from 'express'
import { CustomValueSettingsSaveSchema } from '@gmod/schema/server/CustomValueSettingsSchema.js'
import { getCustomValueSettings, saveCustomValueSettings } from '@gmod/domain-server/customValueSettings.js'
import { dashboardSession, dashboardServer } from '../../middleware/v6/dashboardSession.js'
import asyncHandler from '../../middleware/asyncHandler.js'

const router = express.Router()
const route = '/guilds/:guildID/servers/:serverID/custom-values'
router.use(route, asyncHandler(dashboardSession), asyncHandler(dashboardServer))
router.get(
  route,
  asyncHandler(async (req, res) => {
    return res.json(await getCustomValueSettings(req.server!.id))
  }),
)
router.put(
  route,
  asyncHandler(async (req, res) => {
    const parsed = CustomValueSettingsSaveSchema.safeParse(req.body)
    if (!parsed.success)
      return res
        .status(400)
        .json({ error: { code: 'invalid_settings', message: 'The custom value settings are invalid.' } })
    return res.json(await saveCustomValueSettings(req.server!.id, parsed.data))
  }),
)
export default router
