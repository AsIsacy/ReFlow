import { createSignal } from 'solid-js'
import { getSyncValue } from './storage'
import { StorageKey, LevelKey, WordInfoMap } from '../constant'
import { debounce } from '../lib/utils'
import { triggerSyncJob } from './backup/sync'

const DEFAULT_DICTS = {
  collins: true,
  longman: true,
  google: false,
  haici: false,
  openai: false
}

export type DictName = keyof typeof DEFAULT_DICTS
export type MouseKey = 'NONE' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'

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

// MAX_WRITE_OPERATIONS_PER_MINUTE: 120
const syncSettingsDebounce = debounce(() => {
  syncSettings()
  triggerSyncJob()
}, 100)

export async function setSetting<T extends keyof SettingType>(key: T, value: SettingType[T]) {
  setSettings({ ...settings(), [key]: value })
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
  return filled as SettingType
}

let legacyMigrationChain: Promise<void> = Promise.resolve()

/**
 * Serialized migration executed exclusively by the background service worker.
 * Migrates legacy credentials embedded inside chrome.storage.sync.settings into
 * their dedicated storage keys before scrubbing them from sync.settings.
 */
export function migrateLegacyCredentialsFromSync(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync || !chrome.storage?.local) {
    return Promise.resolve()
  }

  legacyMigrationChain = legacyMigrationChain
    .catch(() => {})
    .then(async () => {
      const rawSettings = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
      if (!rawSettings || typeof rawSettings !== 'object') return

      const legacyApiKey = typeof rawSettings.openai?.apiKey === 'string' ? rawSettings.openai.apiKey.trim() : ''
      const legacyApiProxy =
        typeof rawSettings.openai?.apiProxy === 'string' ? rawSettings.openai.apiProxy.trim() : ''
      const legacyGithubToken =
        typeof rawSettings.githubToken === 'string' ? rawSettings.githubToken.trim() : ''
      const legacyGithubGistId =
        typeof rawSettings.githubGistId === 'string' ? rawSettings.githubGistId.trim() : ''

      const hasLegacyFields =
        'githubToken' in rawSettings ||
        'githubGistId' in rawSettings ||
        (rawSettings.openai && ('apiKey' in rawSettings.openai || 'apiProxy' in rawSettings.openai))

      if (!hasLegacyFields) return

      if (legacyApiKey) {
        const existingLocalKey = await getOpenAIApiKey()
        if (!existingLocalKey) {
          await setOpenAIApiKey(legacyApiKey)
          const verified = await getOpenAIApiKey()
          if (verified !== legacyApiKey) {
            throw new Error('Failed to verify local OpenAI API key persistence before scrubbing sync settings')
          }
        }
      }

      if (legacyApiProxy && isValidOpenAIApiProxy(legacyApiProxy)) {
        const existingLocalProxy = await getStoredOpenAIApiProxy()
        if (!existingLocalProxy) {
          await setOpenAIApiProxy(legacyApiProxy)
        }
      }

      if (legacyGithubToken) {
        const existingToken = await getGithubToken()
        if (!existingToken) {
          await setGithubToken(legacyGithubToken)
        }
      }

      if (legacyGithubGistId) {
        const existingGistId = await getGithubGistId()
        if (!existingGistId) {
          await setGithubGistId(legacyGithubGistId)
        }
      }

      // Re-read the latest sync settings to avoid clobbering concurrent preference edits
      const latestRaw = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
      if (!latestRaw || typeof latestRaw !== 'object') return

      const cleaned = sanitizeSettingsForSync(latestRaw)
      await chrome.storage.sync.set({
        [StorageKey.settings]: cleaned
      })
    })

  return legacyMigrationChain
}

export async function syncSettings(updateTime?: number) {
  try {
    const sanitized = sanitizeSettingsForSync(settings())
    const oldSettings = await getSyncValue(StorageKey.settings)
    if (isSettingsEqual(sanitized, oldSettings)) return
    await chrome.storage.sync.set({
      [StorageKey.settings]: sanitized,
      [StorageKey.settings_update_timestamp]: updateTime ?? Date.now()
    })
  } catch (e) {
    console.error(e)
  }
}

export async function resotreSettings(values: Record<string, any>) {
  values = values ?? DEFAULT_SETTINGS
  // Migrate legacy embedded API key only when no local key is already configured.
  // Never silently accept an untrusted apiProxy from a backup file.
  const legacyKey = typeof values?.openai?.apiKey === 'string' ? values.openai.apiKey.trim() : ''
  if (legacyKey && !(await getOpenAIApiKey())) {
    await setOpenAIApiKey(legacyKey)
  }
  const sanitized = sanitizeSettingsForSync(values)
  setSettings(sanitized)
  await syncSettings()
}

export async function mergeSetting(
  syncedSettings: Record<string, any>,
  gdriveSettings: Record<string, any>,
  syncedSettingTime: number = 0,
  gdriveSettingTime: number = 0
) {
  let mergedSettings: SettingType = JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
  const updateTime = Date.now()
  const settingsList =
    gdriveSettingTime > syncedSettingTime ? [syncedSettings, gdriveSettings] : [gdriveSettings, syncedSettings]

  for (const _settings of settingsList) {
    Object.assign(mergedSettings, sanitizeSettingsForSync(_settings))
  }
  mergedSettings = sanitizeSettingsForSync(mergedSettings)
  setSettings(mergedSettings)
  await syncSettings(updateTime)
  return [mergedSettings, updateTime] as const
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

  getSyncValue(StorageKey.settings).then(syncedSettings => {
    setSettings(sanitizeSettingsForSync(syncedSettings))
  })

  const listener = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
    if (namespace === 'sync' && changes[StorageKey.settings]) {
      const { oldValue, newValue } = changes[StorageKey.settings]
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
  const result = await chrome.storage.local.get(StorageKey.openai_api_key)
  return result[StorageKey.openai_api_key] || ''
}

export async function setOpenAIApiKey(apiKey: string): Promise<void> {
  const trimmed = apiKey.trim()
  if (trimmed) {
    await chrome.storage.local.set({ [StorageKey.openai_api_key]: trimmed })
  } else {
    await chrome.storage.local.remove(StorageKey.openai_api_key)
  }
}

async function getStoredOpenAIApiProxy(): Promise<string> {
  const result = await chrome.storage.local.get(StorageKey.openai_api_proxy)
  return result[StorageKey.openai_api_proxy] || ''
}

export async function getOpenAIApiProxy(): Promise<string> {
  const stored = await getStoredOpenAIApiProxy()
  if (stored && isValidOpenAIApiProxy(stored)) {
    return stored
  }
  return DEFAULT_OPENAI_API_PROXY
}

export async function setOpenAIApiProxy(proxy: string): Promise<void> {
  const trimmed = proxy.trim()
  if (!trimmed || trimmed === DEFAULT_OPENAI_API_PROXY) {
    await chrome.storage.local.remove(StorageKey.openai_api_proxy)
    return
  }
  if (!isValidOpenAIApiProxy(trimmed)) {
    throw new Error('OpenAI API proxy must use HTTPS (or http://localhost / http://127.0.0.1).')
  }
  await chrome.storage.local.set({ [StorageKey.openai_api_proxy]: trimmed })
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
