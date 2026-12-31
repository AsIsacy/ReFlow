import { createSignal } from 'solid-js'
import { getSyncValue } from './storage'
import { Messages, StorageKey, LevelKey, WordInfoMap } from '../constant'
import { debounce } from '../lib/utils'
import { triggerSyncJob } from './backup/sync'
import type { OpenAICredentialsPayload, OpenAICredentialsState } from '../message'

const DEFAULT_DICTS = {
  collins: true,
  longman: true,
  google: false,
  haici: false,
  openai: false
}

export type DictName = keyof typeof DEFAULT_DICTS
export const VALID_DICT_NAMES = new Set<string>(Object.keys(DEFAULT_DICTS))

export const VALID_MOUSE_KEYS = ['NONE', 'ctrlKey', 'altKey', 'shiftKey', 'metaKey'] as const
export type MouseKey = (typeof VALID_MOUSE_KEYS)[number]

export const DEFAULT_OPENAI_API_PROXY = 'https://api.openai.com/v1/chat/completions'

export const MarkStyles = [
  'none',
  'background',
  'background-underline',
  'text',
  'underline',
  'double-underline',
  'wavy',
  'dotted',
  'dashed'
] as const

export const DEFAULT_SETTINGS = {
  colors: ['#9FB0EF', '#C175D8'],
  markStyle: 'none' as (typeof MarkStyles)[number],
  blacklist: [] as string[],
  dictTabs: DEFAULT_DICTS,
  dictOrder: Object.keys(DEFAULT_DICTS) as DictName[],
  showCnTrans: true,
  autoPronounce: false,
  showBadgeCount: false,
  preload: true,
  mouseKey: 'NONE' as MouseKey,
  mouseHideDelay: 200,
  volume: 95,
  autoPauseYoutubeVideo: false,
  levels: ['p', 'm', 'h', '4', '6', 'g', 'o'] as LevelKey[],
  openai: {
    model: 'gpt-3.5-turbo',
    prompt: 'explain the word ${word} in the sentence "${context}" with grade 2 English words',
    customModel: ''
  }
}

export type SettingType = typeof DEFAULT_SETTINGS

export function isValidHexColor(raw: unknown): raw is string {
  return typeof raw === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw.trim())
}

export function isValidOpenAIApiProxy(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return true
    }
    return false
  } catch {
    return false
  }
}

const isSettingsEqual = (newSettings: SettingType, oldSettings: SettingType) =>
  JSON.stringify(newSettings) === JSON.stringify(oldSettings)

export const [settings, setSettings] = createSignal(
  JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as SettingType,
  { equals: isSettingsEqual }
)

let pendingSettingPatch: Partial<SettingType> = {}

function isBackgroundContext(): boolean {
  return typeof window === 'undefined'
}

// MAX_WRITE_OPERATIONS_PER_MINUTE: 120
const syncSettingsDebounce = debounce(() => {
  const patch = pendingSettingPatch
  pendingSettingPatch = {}
  if (Object.keys(patch).length === 0) return

  if (isBackgroundContext()) {
    applySettingsPatchInBackground(patch)
      .then(() => triggerSyncJob())
      .catch(console.error)
    return
  }

  // Delegate all sync.settings writes to the background service worker's single serialized queue
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    chrome.runtime
      .sendMessage({ __reflow_bg_op: Messages.update_settings, patch })
      .catch(e => console.error('[settings] failed to persist settings via background:', e))
  }
}, 100)

export async function setSetting<T extends keyof SettingType>(key: T, value: SettingType[T]) {
  setSettings({ ...settings(), [key]: value })
  pendingSettingPatch = { ...pendingSettingPatch, [key]: value }
  syncSettingsDebounce()
}

export function sanitizeSettingsForSync(input?: Record<string, any>): SettingType {
  const clone: Record<string, any> =
    input && typeof input === 'object' && !Array.isArray(input) ? JSON.parse(JSON.stringify(input)) : {}
  const filled = fillUpNewDefaultSettingFiled(clone, JSON.parse(JSON.stringify(DEFAULT_SETTINGS))) as Record<
    string,
    any
  >
  delete filled.githubToken
  delete filled.githubGistId
  if (filled.openai && typeof filled.openai === 'object') {
    delete filled.openai.apiKey
    delete filled.openai.apiProxy
  }
  // Defensive color normalization so invalid colors never crash content scripts
  if (!Array.isArray(filled.colors) || filled.colors.length < 2) {
    filled.colors = [...DEFAULT_SETTINGS.colors]
  } else {
    filled.colors = [
      isValidHexColor(filled.colors[0]) ? filled.colors[0] : DEFAULT_SETTINGS.colors[0],
      isValidHexColor(filled.colors[1]) ? filled.colors[1] : DEFAULT_SETTINGS.colors[1]
    ]
  }
  return filled as SettingType
}

function hasUnmigratedLegacyFields(raw?: Record<string, any>): boolean {
  if (!raw || typeof raw !== 'object') return false
  return Boolean(
    'githubToken' in raw ||
      'githubGistId' in raw ||
      (raw.openai && typeof raw.openai === 'object' && ('apiKey' in raw.openai || 'apiProxy' in raw.openai))
  )
}

/**
 * Single serialized queue in the background service worker for ALL:
 * - OpenAI credential mutations & proxy approvals
 * - Legacy sync-credential migrations (strictly isolated on legacy `StorageKey.settings`)
 * - Regular preference writes (`applySettingsPatchInBackground`, `replaceSettingsInBackground`, `mergeSetting`)
 *   persisted strictly to the credential-free `StorageKey.settings_v2` key.
 */
export const LEGACY_MIGRATION_RETRY_ALARM = 'RETRY_LEGACY_CREDENTIAL_MIGRATION'
let credentialOpChain: Promise<unknown> = Promise.resolve()

export function runCredentialOperation<T>(task: () => Promise<T>): Promise<T> {
  const next = credentialOpChain.catch(() => {}).then(task)
  credentialOpChain = next.catch(() => {})
  return next
}

function scheduleLegacyMigrationRetry() {
  if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
    try {
      const result = chrome.alarms.create(LEGACY_MIGRATION_RETRY_ALARM, { delayInMinutes: 1 }) as any
      if (result && typeof result.catch === 'function') {
        result.catch(() => {})
      }
    } catch {
      // Ignore alarm scheduling errors in non-extension test environments
    }
  }
}

export async function readSyncedSettings(): Promise<SettingType> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync) {
    return sanitizeSettingsForSync(undefined)
  }
  const res = await chrome.storage.sync.get([StorageKey.settings_v2, StorageKey.settings])
  if (res[StorageKey.settings_v2] && typeof res[StorageKey.settings_v2] === 'object') {
    return sanitizeSettingsForSync(res[StorageKey.settings_v2])
  }
  return sanitizeSettingsForSync(res[StorageKey.settings])
}

export async function getOpenAICredentialsState(): Promise<OpenAICredentialsState> {
  const locals = await chrome.storage.local.get([
    StorageKey.openai_api_key,
    StorageKey.openai_api_proxy,
    StorageKey.openai_pending_proxy
  ])
  const rawProxy = typeof locals[StorageKey.openai_api_proxy] === 'string' ? locals[StorageKey.openai_api_proxy] : ''
  const rawPending =
    typeof locals[StorageKey.openai_pending_proxy] === 'string' ? locals[StorageKey.openai_pending_proxy] : ''

  return {
    apiKey: typeof locals[StorageKey.openai_api_key] === 'string' ? locals[StorageKey.openai_api_key] : '',
    apiProxy: rawProxy && isValidOpenAIApiProxy(rawProxy) ? rawProxy : DEFAULT_OPENAI_API_PROXY,
    pendingProxy: rawPending && isValidOpenAIApiProxy(rawPending) ? rawPending : ''
  }
}

export function applyOpenAICredentialsUpdate(payload: OpenAICredentialsPayload): Promise<OpenAICredentialsState> {
  return runCredentialOperation(async () => {
    const current = await getOpenAICredentialsState()
    const toSet: Record<string, any> = {}
    const toRemove: string[] = []

    let nextKey = current.apiKey
    let nextProxy = current.apiProxy
    let nextPending = current.pendingProxy

    if (payload.apiKey !== undefined) {
      const trimmedKey = payload.apiKey.trim()
      if (!payload.onlyIfEmpty || !current.apiKey) {
        nextKey = trimmedKey
        if (trimmedKey) {
          toSet[StorageKey.openai_api_key] = trimmedKey
        } else {
          toRemove.push(StorageKey.openai_api_key)
        }
      }
    }

    if (payload.approvePendingProxy !== undefined) {
      const expected = payload.approvePendingProxy.trim()
      if (!expected || !current.pendingProxy || current.pendingProxy !== expected) {
        throw new Error('Pending proxy changed before approval. Please review and confirm the current proxy URL.')
      }
      if (!isValidOpenAIApiProxy(current.pendingProxy)) {
        throw new Error('Pending proxy URL is invalid.')
      }
      nextProxy = current.pendingProxy
      nextPending = ''
      if (nextProxy === DEFAULT_OPENAI_API_PROXY) {
        toRemove.push(StorageKey.openai_api_proxy)
      } else {
        toSet[StorageKey.openai_api_proxy] = nextProxy
      }
      toRemove.push(StorageKey.openai_pending_proxy)
    } else if (payload.dismissPendingProxy !== undefined) {
      const expected = payload.dismissPendingProxy.trim()
      if (expected && current.pendingProxy && current.pendingProxy !== expected) {
        throw new Error('Pending proxy changed before dismissal. Please review the current proxy URL.')
      }
      nextPending = ''
      toRemove.push(StorageKey.openai_pending_proxy)
    }

    if (payload.apiProxy !== undefined) {
      const trimmedProxy = payload.apiProxy.trim()
      if (!trimmedProxy || trimmedProxy === DEFAULT_OPENAI_API_PROXY) {
        nextProxy = DEFAULT_OPENAI_API_PROXY
        nextPending = ''
        toRemove.push(StorageKey.openai_api_proxy, StorageKey.openai_pending_proxy)
      } else {
        if (!isValidOpenAIApiProxy(trimmedProxy)) {
          throw new Error('OpenAI API proxy must use HTTPS (or http://localhost / http://127.0.0.1).')
        }
        nextProxy = trimmedProxy
        nextPending = ''
        toSet[StorageKey.openai_api_proxy] = trimmedProxy
        toRemove.push(StorageKey.openai_pending_proxy)
      }
    }

    if (Object.keys(toSet).length > 0) {
      await chrome.storage.local.set(toSet)
    }
    if (toRemove.length > 0) {
      await chrome.storage.local.remove(Array.from(new Set(toRemove)))
    }

    return {
      apiKey: nextKey,
      apiProxy: nextProxy,
      pendingProxy: nextPending
    }
  })
}

/**
 * Internal helper — MUST be called inside `runCredentialOperation`.
 * Strictly operates on the legacy `StorageKey.settings` key so modern preference writes
 * to `StorageKey.settings_v2` can never race with or overwrite legacy credentials arriving
 * from older devices over Chrome Sync.
 * Loops up to 5 passes; if unmigrated legacy fields keep arriving after 5 passes, leaves
 * them untouched in `StorageKey.settings` and schedules a retry alarm.
 */
async function migrateLegacyCredentialsLocked(): Promise<{ pending: boolean }> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync || !chrome.storage?.local) {
    return { pending: false }
  }

  for (let pass = 0; pass < 5; pass++) {
    const rawSettings = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
    if (!hasUnmigratedLegacyFields(rawSettings)) return { pending: false }

    const legacyApiKey = typeof rawSettings!.openai?.apiKey === 'string' ? rawSettings!.openai.apiKey.trim() : ''
    const legacyApiProxy =
      typeof rawSettings!.openai?.apiProxy === 'string' ? rawSettings!.openai.apiProxy.trim() : ''
    const legacyGithubToken =
      typeof rawSettings!.githubToken === 'string' ? rawSettings!.githubToken.trim() : ''
    const legacyGithubGistId =
      typeof rawSettings!.githubGistId === 'string' ? rawSettings!.githubGistId.trim() : ''

    const currentLocal = await getOpenAICredentialsState()
    const localToSet: Record<string, any> = {}

    if (legacyApiKey && !currentLocal.apiKey) {
      localToSet[StorageKey.openai_api_key] = legacyApiKey
    }

    // Park migrated custom HTTPS proxy as pending so user must explicitly approve the exact URL.
    if (
      legacyApiProxy &&
      legacyApiProxy !== DEFAULT_OPENAI_API_PROXY &&
      isValidOpenAIApiProxy(legacyApiProxy) &&
      currentLocal.apiProxy === DEFAULT_OPENAI_API_PROXY &&
      currentLocal.pendingProxy !== legacyApiProxy
    ) {
      localToSet[StorageKey.openai_pending_proxy] = legacyApiProxy
    }

    if (Object.keys(localToSet).length > 0) {
      await chrome.storage.local.set(localToSet)
      if (localToSet[StorageKey.openai_api_key]) {
        const verified = await getOpenAICredentialsState()
        if (verified.apiKey !== localToSet[StorageKey.openai_api_key]) {
          throw new Error('Failed to verify local OpenAI API key persistence before scrubbing sync settings')
        }
      }
    }

    if (legacyGithubToken && !(await getGithubToken())) {
      await setGithubToken(legacyGithubToken)
    }

    if (legacyGithubGistId && !(await getGithubGistId())) {
      await setGithubGistId(legacyGithubGistId)
    }

    // Re-read latest legacy sync.settings and ONLY scrub fields matching exact values we migrated.
    const latestRaw = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
    if (!latestRaw || typeof latestRaw !== 'object') return { pending: false }

    const nextSync: Record<string, any> = JSON.parse(JSON.stringify(latestRaw))
    let changed = false

    if ('githubToken' in nextSync) {
      const cur = typeof nextSync.githubToken === 'string' ? nextSync.githubToken.trim() : ''
      if (cur === legacyGithubToken) {
        delete nextSync.githubToken
        changed = true
      }
    }
    if ('githubGistId' in nextSync) {
      const cur = typeof nextSync.githubGistId === 'string' ? nextSync.githubGistId.trim() : ''
      if (cur === legacyGithubGistId) {
        delete nextSync.githubGistId
        changed = true
      }
    }
    if (nextSync.openai && typeof nextSync.openai === 'object') {
      if ('apiKey' in nextSync.openai) {
        const cur = typeof nextSync.openai.apiKey === 'string' ? nextSync.openai.apiKey.trim() : ''
        if (cur === legacyApiKey) {
          delete nextSync.openai.apiKey
          changed = true
        }
      }
      if ('apiProxy' in nextSync.openai) {
        const cur = typeof nextSync.openai.apiProxy === 'string' ? nextSync.openai.apiProxy.trim() : ''
        if (cur === legacyApiProxy) {
          delete nextSync.openai.apiProxy
          changed = true
        }
      }
    }

    if (changed) {
      await chrome.storage.sync.set({ [StorageKey.settings]: nextSync })
    }

    if (!hasUnmigratedLegacyFields(nextSync)) {
      return { pending: false }
    }
    // Otherwise another legacy credential arrived mid-migration; loop to migrate it.
  }

  const remaining = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
  if (hasUnmigratedLegacyFields(remaining)) {
    scheduleLegacyMigrationRetry()
    return { pending: true }
  }
  return { pending: false }
}

export function migrateLegacyCredentialsFromSync(): Promise<{ pending: boolean }> {
  return runCredentialOperation(async () => {
    return await migrateLegacyCredentialsLocked()
  })
}

/**
 * Single authoritative background writer for modern credential-free settings (`StorageKey.settings_v2`).
 * Never writes to the legacy `StorageKey.settings` key so late-arriving credentials from older
 * Chrome Sync devices can never be clobbered by preference edits.
 */
export function applySettingsPatchInBackground(
  patch: Partial<SettingType>,
  updateTime: number = Date.now()
): Promise<SettingType> {
  return runCredentialOperation(async () => {
    await migrateLegacyCredentialsLocked()
    const existingV2 = await getSyncValue(StorageKey.settings_v2)
    const base = await readSyncedSettings()
    const merged: Record<string, any> = {
      ...base,
      ...patch
    }
    if (patch.openai && typeof patch.openai === 'object') {
      merged.openai = {
        ...base.openai,
        ...patch.openai
      }
    }
    const sanitized = sanitizeSettingsForSync(merged)
    setSettings(sanitized)
    if (!existingV2 || !isSettingsEqual(sanitized, base)) {
      await chrome.storage.sync.set({
        [StorageKey.settings_v2]: sanitized,
        [StorageKey.settings_update_timestamp]: updateTime
      })
    }
    return sanitized
  })
}

export function replaceSettingsInBackground(
  values: Record<string, any>,
  updateTime: number = Date.now()
): Promise<SettingType> {
  return runCredentialOperation(async () => {
    await migrateLegacyCredentialsLocked()
    const sanitized = sanitizeSettingsForSync(values)
    setSettings(sanitized)
    await chrome.storage.sync.set({
      [StorageKey.settings_v2]: sanitized,
      [StorageKey.settings_update_timestamp]: updateTime
    })
    return sanitized
  })
}

export async function resotreSettings(values: Record<string, any>) {
  await replaceSettingsInBackground(values ?? DEFAULT_SETTINGS)
}

export function mergeSetting(
  _staleSyncedSettings: Record<string, any>,
  gdriveSettings: Record<string, any>,
  _staleSyncedSettingTime: number = 0,
  gdriveSettingTime: number = 0
): Promise<readonly [SettingType, number]> {
  return runCredentialOperation(async () => {
    // Re-read the latest live settings & timestamp INSIDE the serialized queue so
    // any local edits made while the cloud backup was downloading are never overwritten.
    await migrateLegacyCredentialsLocked()
    const existingV2 = await getSyncValue(StorageKey.settings_v2)
    const liveSyncTime = (await getSyncValue(StorageKey.settings_update_timestamp)) ?? 0
    const liveSanitized = await readSyncedSettings()

    let mergedSettings: SettingType = JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
    const settingsList =
      gdriveSettingTime > liveSyncTime ? [liveSanitized, gdriveSettings] : [gdriveSettings, liveSanitized]

    for (const _settings of settingsList) {
      Object.assign(mergedSettings, sanitizeSettingsForSync(_settings))
    }
    mergedSettings = sanitizeSettingsForSync(mergedSettings)

    const changed = !existingV2 || !isSettingsEqual(mergedSettings, liveSanitized)
    const updateTime = changed ? Math.max(Date.now(), liveSyncTime, gdriveSettingTime) : Math.max(liveSyncTime, gdriveSettingTime)
    if (changed) {
      await chrome.storage.sync.set({
        [StorageKey.settings_v2]: mergedSettings,
        [StorageKey.settings_update_timestamp]: updateTime
      })
    }
    setSettings(mergedSettings)
    return [mergedSettings, updateTime] as const
  })
}

// fill up new setting field deeply
function fillUpNewDefaultSettingFiled(target: Record<string, any>, source: Record<string, any>) {
  for (const key in source) {
    if (!Object.prototype.hasOwnProperty.call(target, key) || target[key] === undefined || target[key] === null) {
      target[key] = source[key]
    } else {
      if (typeof source[key] === 'object' && !Array.isArray(source[key])) {
        if (typeof target[key] !== 'object' || Array.isArray(target[key])) {
          target[key] = source[key]
        } else {
          fillUpNewDefaultSettingFiled(target[key], source[key])
        }
      }
      if (Array.isArray(source[key]) && key === 'dictOrder') {
        if (!Array.isArray(target[key])) {
          target[key] = [...source[key]]
        } else {
          source[key].forEach((sk: string) => {
            if (!target[key].includes(sk)) {
              target[key].push(sk)
            }
          })
          target[key] = target[key].filter((tk: string) => source[key].includes(tk))
        }
      }
    }
  }
  return target
}

export async function getSelectedDicts(dict: WordInfoMap) {
  const levels = settings().levels
  const newDict: WordInfoMap = {}
  for (const word in dict) {
    const level = dict[word].l ?? 'o'
    if (levels.includes(level)) {
      newDict[word] = dict[word]
    }
  }
  return newDict
}

export function initSettings() {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync) return

  readSyncedSettings().then(syncedSettings => {
    setSettings(syncedSettings)
  })

  const applySettingChange = (oldValue: any, newValue: any) => {
    setSettings(sanitizeSettingsForSync(newValue))

    // update context script after settings changed
    if (typeof window !== 'undefined' && location?.protocol != 'chrome-extension:') {
      if (
        JSON.stringify(oldValue?.levels) !== JSON.stringify(newValue?.levels) ||
        oldValue?.showCnTrans !== newValue?.showCnTrans
      ) {
        window.__updateDicts?.()
      }
    }
  }

  const listener = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
    if (namespace !== 'sync') return
    if (changes[StorageKey.settings_v2]) {
      const { oldValue, newValue } = changes[StorageKey.settings_v2]
      applySettingChange(oldValue, newValue)
    } else if (changes[StorageKey.settings]) {
      const { oldValue, newValue } = changes[StorageKey.settings]
      getSyncValue(StorageKey.settings_v2).then(v2 => {
        if (!v2) {
          applySettingChange(oldValue, newValue)
        }
      })
    }
  }

  chrome.storage.onChanged.addListener(listener)
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      chrome.storage.onChanged.removeListener(listener)
    })
  }
}

initSettings()

export async function getOpenAIApiKey(): Promise<string> {
  return (await getOpenAICredentialsState()).apiKey
}

export async function getOpenAIApiProxy(): Promise<string> {
  return (await getOpenAICredentialsState()).apiProxy
}

export async function getGithubToken(): Promise<string> {
  const result = await chrome.storage.sync.get(StorageKey.github_token)
  return result[StorageKey.github_token] || ''
}

export async function setGithubToken(token: string): Promise<void> {
  if (token) {
    await chrome.storage.sync.set({ [StorageKey.github_token]: token })
  } else {
    await chrome.storage.sync.remove(StorageKey.github_token)
  }
}

export async function getGithubGistId(): Promise<string> {
  const result = await chrome.storage.sync.get(StorageKey.github_gist_id)
  return result[StorageKey.github_gist_id] || ''
}

export async function setGithubGistId(gistId: string): Promise<void> {
  if (gistId) {
    await chrome.storage.sync.set({ [StorageKey.github_gist_id]: gistId })
  } else {
    await chrome.storage.sync.remove(StorageKey.github_gist_id)
  }
}
