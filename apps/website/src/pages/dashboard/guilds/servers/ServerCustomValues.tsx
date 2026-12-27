import { useParams } from '@solidjs/router'
import { type Component, createEffect, createResource, For, on, Show } from 'solid-js'
import {
  CustomValueSettingsSchema,
  type CustomValueFormat,
  type CustomValueSetting,
} from '@gmod/schema/server/CustomValueSettingsSchema.js'
import AdminPanel from '../../../../components/AdminPanel.js'
import AdminModal from '../../../../components/AdminModal.js'
import {
  BooleanStatus,
  DateTime,
  FormActions,
  FormField,
  Icon,
  IconButton,
  TableState,
} from '../../../../components/ui/index.js'
import { createDraftForm } from '../../../../hooks/createDraftForm.js'
import { useI18n } from '../../../../i18n.js'
import { fetchAPI } from '../../../../utils/api.js'
import { closeDialog, showDialog } from '../../../../utils/dialog.js'

const FORMATS: CustomValueFormat[] = ['auto', 'number', 'currency', 'text', 'duration']
const empty = (): CustomValueSetting => ({
  key: '',
  label: null,
  emoji: null,
  format: 'auto',
  showInStats: true,
  leaderboard: false,
  isNumeric: false,
  lastSeenAt: new Date(0).toISOString(),
})
const input = ({ key, label, emoji, format, showInStats, leaderboard }: CustomValueSetting) => ({
  key,
  label: label?.trim() || null,
  emoji: emoji?.trim() || null,
  format,
  showInStats,
  leaderboard,
})

const ServerCustomValues: Component = () => {
  const { t } = useI18n()
  const params = useParams()
  const url = () =>
    `/v6/guilds/${encodeURIComponent(params.guildID ?? '')}/servers/${encodeURIComponent(params.serverID ?? '')}/custom-values`
  const formatLabel = (format: CustomValueFormat) =>
    ({
      auto: t('dashboard.server.custom_values.format_auto', 'Automatic'),
      number: t('dashboard.server.custom_values.format_number', 'Number'),
      currency: t('dashboard.server.custom_values.format_currency', 'Game money ($)'),
      text: t('dashboard.server.custom_values.format_text', 'Text'),
      duration: t('dashboard.server.custom_values.format_duration', 'Duration (seconds)'),
    })[format]
  const [settings, { mutate, refetch }] = createResource(
    url,
    async (endpoint) => {
      const response = await fetchAPI(endpoint, 'GET')
      if (!response.ok) throw new Error('Custom values unavailable')
      return CustomValueSettingsSchema.parse(await response.json()).values
    },
    { initialValue: [] },
  )
  const editor = createDraftForm<CustomValueSetting>({
    initial: empty(),
    validate: (draft) => ({
      ...((draft.label ?? '').trim().length > 64
        ? { label: t('dashboard.server.custom_values.too_long', 'Use at most 64 characters.') }
        : {}),
      ...((draft.emoji ?? '').trim().length > 64
        ? { emoji: t('dashboard.server.custom_values.too_long', 'Use at most 64 characters.') }
        : {}),
    }),
    errorMessage: () => t('ui.save_error', 'Unable to save. Please try again.'),
  })
  const available = () => !settings.loading && !settings.error
  createEffect(
    on(
      url,
      () => {
        editor.discard()
        closeDialog('edit_custom_value_modal')
      },
      { defer: true },
    ),
  )

  function edit(row: CustomValueSetting) {
    if (!available() || editor.pending()) return
    editor.reset({ ...row })
    showDialog('edit_custom_value_modal')
  }
  async function submit() {
    const endpoint = url()
    const saved = await editor.save(async (snapshot) => {
      const values = settings().map((row) => input(row.key === snapshot.key ? snapshot : row))
      const response = await fetchAPI(endpoint, 'PUT', { values })
      if (!response.ok) throw new Error('Custom values save failed')
      const stored = CustomValueSettingsSchema.parse(await response.json()).values
      // A reply for the previous server must not replace the list of the one now shown.
      if (url() === endpoint) mutate(stored)
      return stored.find((row) => row.key === snapshot.key) ?? snapshot
    })
    if (saved) closeDialog('edit_custom_value_modal')
  }

  return (
    <>
      <AdminModal
        id="edit_custom_value_modal"
        title={t('dashboard.server.custom_values.edit', 'Edit custom value')}
        busy={editor.pending()}
        onClose={editor.discard}
        onCancel={editor.discard}
      >
        <p class="settings-notice">
          <Icon name="tag" size={16} />
          <code>{editor.draft().key}</code>
        </p>
        <FormField
          id="custom-value-label"
          label={t('dashboard.server.custom_values.label', 'Name shown on Discord')}
          description={t(
            'dashboard.server.custom_values.label_help',
            'Leave empty to keep the default name: the translated name of a built-in integration, otherwise the key.',
          )}
          error={editor.errors().label}
        >
          <input
            id="custom-value-label"
            class="input w-full"
            maxLength={64}
            value={editor.draft().label ?? ''}
            disabled={editor.pending()}
            aria-invalid={!!editor.errors().label}
            onInput={(event) => editor.patch({ label: event.currentTarget.value })}
          />
        </FormField>
        <FormField
          id="custom-value-emoji"
          label={t('dashboard.server.custom_values.emoji', 'Emoji')}
          description={t(
            'dashboard.server.custom_values.emoji_help',
            'A Unicode emoji or a Discord emoji such as <:coin:123456789>. Leave empty for the default.',
          )}
          error={editor.errors().emoji}
        >
          <input
            id="custom-value-emoji"
            class="input w-full"
            maxLength={64}
            value={editor.draft().emoji ?? ''}
            disabled={editor.pending()}
            aria-invalid={!!editor.errors().emoji}
            onInput={(event) => editor.patch({ emoji: event.currentTarget.value })}
          />
        </FormField>
        <FormField id="custom-value-format" label={t('dashboard.server.custom_values.format', 'Format')}>
          <select
            id="custom-value-format"
            class="select w-full"
            value={editor.draft().format}
            disabled={editor.pending()}
            onChange={(event) => editor.patch({ format: event.currentTarget.value as CustomValueFormat })}
          >
            <For each={FORMATS}>{(format) => <option value={format}>{formatLabel(format)}</option>}</For>
          </select>
        </FormField>
        <FormField id="custom-value-stats" label={t('dashboard.server.custom_values.show_in_stats', 'Show in /stats')}>
          <input
            id="custom-value-stats"
            type="checkbox"
            class="toggle"
            checked={editor.draft().showInStats}
            disabled={editor.pending()}
            onChange={(event) => editor.patch({ showInStats: event.currentTarget.checked })}
          />
        </FormField>
        <FormField
          id="custom-value-leaderboard"
          label={t('dashboard.server.custom_values.leaderboard', 'Available in /leaderboard')}
          description={
            editor.draft().isNumeric
              ? undefined
              : t('dashboard.server.custom_values.text_only', 'Only keys that carried a number can be ranked.')
          }
        >
          <input
            id="custom-value-leaderboard"
            type="checkbox"
            class="toggle"
            checked={editor.draft().leaderboard}
            disabled={editor.pending() || !editor.draft().isNumeric}
            onChange={(event) => editor.patch({ leaderboard: event.currentTarget.checked })}
          />
        </FormField>
        <FormActions
          dirty={editor.dirty()}
          pending={editor.pending()}
          disabled={!available() || !editor.valid()}
          error={editor.error()}
          onSave={() => void submit()}
          onCancel={() => {
            editor.discard()
            closeDialog('edit_custom_value_modal')
          }}
        />
      </AdminModal>
      <AdminPanel
        title={t('dashboard.server.custom_values.title', 'Custom values')}
        description={t(
          'dashboard.server.custom_values.description',
          'Values your game server reports for each player, such as DarkRP money and job, Pointshop 2 points or values set with gmIntSetCustomValue. Choose how they are named and shown in /stats, the status message and /leaderboard.',
        )}
        type="none"
        icon="tag"
      >
        <p class="settings-notice">
          <Icon name="info" size={16} />
          {t(
            'dashboard.server.custom_values.discovery_help',
            'A key appears here once a player carrying it leaves the server. Add {cv.key} to the status player list template to show it there.',
          )}
        </p>
        <div class="settings-table">
          <table class="table w-full">
            <thead>
              <tr>
                <th>{t('dashboard.server.custom_values.key', 'Key')}</th>
                <th>{t('dashboard.server.custom_values.label', 'Name shown on Discord')}</th>
                <th>{t('dashboard.server.custom_values.format', 'Format')}</th>
                <th class="text-center">{t('dashboard.server.custom_values.show_in_stats', 'Show in /stats')}</th>
                <th class="text-center">
                  {t('dashboard.server.custom_values.leaderboard', 'Available in /leaderboard')}
                </th>
                <th>{t('dashboard.server.custom_values.last_seen', 'Last reported')}</th>
                <th>{t('dashboard.server.team_roles.actions', 'Actions')}</th>
              </tr>
            </thead>
            <tbody>
              <TableState
                colSpan={7}
                loading={settings.loading}
                error={settings.error}
                empty={available() && settings().length === 0}
                emptyLabel={t('dashboard.server.custom_values.empty', 'No custom value has been reported yet.')}
                onRetry={() => void refetch()}
              >
                <For each={available() ? settings() : []}>
                  {(row) => (
                    <tr>
                      <td>
                        <code>{row.key}</code>
                      </td>
                      <td>
                        <Show when={row.label || row.emoji} fallback={<span class="text-base-content/60">—</span>}>
                          {[row.emoji, row.label].filter(Boolean).join(' ')}
                        </Show>
                      </td>
                      <td>{formatLabel(row.format)}</td>
                      <td class="text-center">
                        <BooleanStatus value={row.showInStats} />
                      </td>
                      <td class="text-center">
                        <Show
                          when={row.isNumeric}
                          fallback={
                            <span class="text-base-content/60">
                              {t('dashboard.server.custom_values.text_value', 'Text')}
                            </span>
                          }
                        >
                          <BooleanStatus value={row.leaderboard} />
                        </Show>
                      </td>
                      <td>
                        <DateTime value={row.lastSeenAt} />
                      </td>
                      <td>
                        <IconButton
                          label={t('dashboard.server.custom_values.edit', 'Edit custom value')}
                          icon="pencil"
                          disabled={editor.pending()}
                          onClick={() => edit(row)}
                        />
                      </td>
                    </tr>
                  )}
                </For>
              </TableState>
            </tbody>
          </table>
        </div>
      </AdminPanel>
    </>
  )
}

export default ServerCustomValues
