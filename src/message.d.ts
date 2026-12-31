import { ProtocolWithReturn } from 'webext-bridge'
import { Messages, WordContext } from './constant'
import type { SettingType } from './lib/settings'

export type OpenAICredentialsPayload = {
  apiKey?: string
  apiProxy?: string
  /** Exact pending proxy URL displayed in UI; must match stored pendingProxy to approve. */
  approvePendingProxy?: string
  /** Exact pending proxy URL displayed in UI; must match stored pendingProxy to dismiss. */
  dismissPendingProxy?: string
  /**
   * Explicit user-attested retirement of deprecated `chrome.storage.sync.settings` credentials.
   * Requires both exact displayed snapshot hash AND explicit confirmation that legacy (< v1.2.5)
   * writers on this Chrome Sync profile have been upgraded or signed out.
   */
  purgeLegacySyncCredentials?: {
    expectedSnapshotHash: string
    confirmLegacyDevicesUpgraded: boolean
  }
  onlyIfEmpty?: boolean
}

export type OpenAICredentialsState = {
  apiKey: string
  apiProxy: string
  pendingProxy: string
  hasLegacySyncCredentials: boolean
  legacySyncSnapshotHash: string
}

export type SettingsPatchPayload = {
  patch: Partial<SettingType>
  updateTime?: number
}

declare module 'webext-bridge' {
  export interface ProtocolMap {
    [Messages.set_known]: { word: string }
    [Messages.set_all_known]: { words: string[] }
    [Messages.set_unknown]: { word: string }
    [Messages.add_context]: { word: string; context: WordContext }
    [Messages.edit_context]: { word: string; context: WordContext; oldText: string }
    [Messages.delete_context]: { word: string; context: WordContext }
    [Messages.app_available]: { app_available: boolean }
    [Messages.play_audio]: { audio: string | null; word?: string }
    [Messages.fetch_html]: ProtocolWithReturn<
      { url: string; isPreload?: boolean },
      string | { isError: boolean; message: string }
    >
    [Messages.ai_explain]: ProtocolWithReturn<{ word: string; text: string }, string>
    [Messages.set_openai_credentials]: ProtocolWithReturn<
      OpenAICredentialsPayload,
      { ok: true; state: OpenAICredentialsState } | { ok: false; error: string; state: OpenAICredentialsState }
    >
    [Messages.update_settings]: ProtocolWithReturn<SettingsPatchPayload, SettingType>
    [Messages.restore_backup]: ProtocolWithReturn<
      { rawJson: string },
      { ok: true } | { ok: false; error: string }
    >
    [Messages.sync_drive]: ProtocolWithReturn<
      { interactive: boolean },
      { ok: true; time: number } | { ok: false; error: string }
    >
    [Messages.sync_gist]: ProtocolWithReturn<
      { token: string; gistId: string },
      { ok: true; time: number } | { ok: false; error: string }
    >
  }
}
