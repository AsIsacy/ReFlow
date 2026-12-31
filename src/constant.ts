export const Levels = [
  ['p', 'Primary School'],
  ['m', 'Middle School'],
  ['h', 'High School'],
  ['4', 'CET-4'],
  ['6', 'CET-6'],
  ['g', 'GRE 8000'],
  ['o', '∞']
] as const

export type LevelKey = (typeof Levels)[number][0]

export type WordInfo = {
  o: string
  l: LevelKey
  t?: string
  i?: number
}
export type WordInfoMap = Record<string, WordInfo>

export type WordMap = Record<string, LevelKey>

export type WordContext = {
  id?: string
  aliases?: string[]
  url: string
  title: string
  text: string
  word: string
  timestamp: number
  updatedAt?: number
  favicon?: string
}

export type WordMutationLog = Record<string, { state: 'known' | 'unknown'; timestamp: number }>
export type ContextTombstoneMap = Record<string, number>

export type ContextMap = Record<string, WordContext[]>

export const classes = {
  card: 'word_card',
  zen_mode: '__zen_mode',
  excluded: '__excluded'
}

export enum StorageKey {
  // local storage keys
  'dict' = 'dict',
  'context' = 'context',
  'context_update_timestamp' = 'context_update_timestamp',
  // sync storage keys
  'known' = 'known',
  'settings' = 'settings',
  'settings_v2' = 'settings_v2',
  'knwon_update_timestamp' = 'knwon_update_timestamp',
  'settings_update_timestamp' = 'settings_update_timestamp',
  'latest_sync_time' = 'latest_sync_time',
  'sync_failed_message' = 'sync_failed_message',
  'mobile_auth_token' = 'mobile_auth_token',
  'latest_gist_sync_time' = 'latest_gist_sync_time',
  'gist_sync_failed_message' = 'gist_sync_failed_message',
  'local_knowns_log' = 'local_knowns_log',
  'version' = 'version',
  'github_token' = 'github_token',
  'github_gist_id' = 'github_gist_id',
  'openai_api_key' = 'openai_api_key',
  'openai_api_proxy' = 'openai_api_proxy',
  'openai_pending_proxy' = 'openai_pending_proxy',
  'openai_legacy_import_state' = 'openai_legacy_import_state',
  'gdrive_sync_enabled' = 'gdrive_sync_enabled',
  'known_mutations' = 'known_mutations',
  'inferred_known_mutations' = 'inferred_known_mutations',
  'pending_sync_flips' = 'pending_sync_flips',
  'last_committed_unindexed' = 'last_committed_unindexed',
  'last_applied_commit_tx' = 'last_applied_commit_tx',
  'known_sync_ops' = 'known_sync_ops',
  'known_sync_commit' = 'known_sync_commit',
  'context_tombstones' = 'context_tombstones',
  'unindexed_known' = 'unindexed_known'
}

export enum Messages {
  'set_known' = 'set_known',
  'set_all_known' = 'set_all_known',
  'set_unknown' = 'set_unknown',
  'add_context' = 'add_context',
  'delete_context' = 'delete_context',
  'edit_context' = 'edit_context',
  'app_available' = 'app_available',
  'play_audio' = 'play_audio',
  'fetch_html' = 'fetch_html',
  'ai_explain' = 'ai_explain',
  'set_openai_credentials' = 'set_openai_credentials',
  'update_settings' = 'update_settings',
  'restore_backup' = 'restore_backup',
  'sync_drive' = 'sync_drive',
  'sync_gist' = 'sync_gist'
}

export const invalidTags = [
  'SCRIPT',
  'STYLE',
  'VIDEO',
  'SVG',
  'CODE',
  'NOSCRIPT',
  'NOFRAMES',
  'INPUT',
  'TEXTAREA',
  'ABBR',
  'AREA',
  'PRE',
  'AUDIO',
  'CANVAS',
  'HEAD',
  'MAP',
  'META',
  'OBJECT',
  'WH-ROOT',
  'W-MARK-T'
]

export const wordRegex = /^[a-z]+$/i
// match Chinese characters but not in brackets
export const cnRegex = /[\u4E00-\u9FA5…]+(?![^(]*(\)|\）))/
