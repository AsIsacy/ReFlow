import { ProtocolWithReturn } from 'webext-bridge'
import { Messages, WordContext } from './constant'

export type OpenAICredentialsPayload = {
  apiKey?: string
  apiProxy?: string
  approvePendingProxy?: boolean
  dismissPendingProxy?: boolean
  onlyIfEmpty?: boolean
}

export type OpenAICredentialsState = {
  apiKey: string
  apiProxy: string
  pendingProxy: string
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
    [Messages.set_openai_credentials]: ProtocolWithReturn<OpenAICredentialsPayload, OpenAICredentialsState>
    [Messages.sync_drive]: ProtocolWithReturn<{ interactive: boolean }, { ok: true; time: number } | { ok: false; error: string }>
    [Messages.sync_gist]: ProtocolWithReturn<
      { token: string; gistId: string },
      { ok: true; time: number } | { ok: false; error: string }
    >
  }
}
