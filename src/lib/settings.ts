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
    apiKey: '',
    apiProxy: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-3.5-turbo',
    prompt: 'explain the word ${word} in the sentence "${context}" with grade 2 English words',
    customModel: ''
  }
}

export type SettingType = typeof DEFAULT_SETTINGS

const isSettingsEqual = (newSettings: SettingType, oldSettings: SettingType) =>
  JSON.stringify(newSettings) === JSON.stringify(oldSettings)

export const [settings, setSettings] = createSignal({ ...DEFAULT_SETTINGS }, { equals: isSettingsEqual })

// MAX_WRITE_OPERATIONS_PER_MINUTE: 120
const syncSettingsDebounce = debounce(() => {
  syncSettings()
  triggerSyncJob()
}, 100)

export async function setSetting<T extends keyof SettingType>(key: T, value: SettingType[T]) {
  setSettings({ ...settings(), [key]: value })
  syncSettingsDebounce()
}

export function sanitizeSettingsForSync(input?: Partial<SettingType>): SettingType {
  const clone: Record<string, any> = JSON.parse(JSON.stringify(input ?? DEFAULT_SETTINGS))
  const filled = fillUpNewDefaultSettingFiled(clone, JSON.parse(JSON.stringify(DEFAULT_SETTINGS))) as SettingType
  delete (filled as any).githubToken
  delete (filled as any).githubGistId
  if (filled.openai) {
    filled.openai = { ...filled.openai, apiKey: '' }
  }
  return filled
}

export async function migrateLegacyOpenAIApiKey(rawSettings?: Record<string, any>): Promise<string> {
  const legacyKey = rawSettings?.openai?.apiKey?.trim()
  if (!legacyKey) return ''
  const existing = await getOpenAIApiKey()
  if (!existing) {
    await setOpenAIApiKey(legacyKey)
  }
  return existing || legacyKey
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

export async function resotreSettings(values: SettingType) {
  values = values ?? DEFAULT_SETTINGS
  await migrateLegacyOpenAIApiKey(values as Record<string, any>)
  const sanitized = sanitizeSettingsForSync(values)
  setSettings(sanitized)
  await syncSettings()
}

export async function mergeSetting(
  syncedSettings: SettingType,
  gdriveSettings: SettingType,
  syncedSettingTime: number = 0,
  gdriveSettingTime: number = 0
) {
  let mergedSettings: SettingType = JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
  const updateTime = Date.now()
  const settingsList =
    gdriveSettingTime > syncedSettingTime ? [syncedSettings, gdriveSettings] : [gdriveSettings, syncedSettings]

  for (const _settings of settingsList) {
    await migrateLegacyOpenAIApiKey(_settings as Record<string, any>)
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
    if (!target.hasOwnProperty(key)) {
      target[key] = source[key]
    } else {
      if (typeof source[key] === 'object' && !Array.isArray(source[key])) {
        fillUpNewDefaultSettingFiled(target[key], source[key])
      }
      if (Array.isArray(source[key]) && key === 'dictOrder') {
        source[key].forEach((sk: string) => {
          if (!target[key].includes(sk)) {
            target[key].push(sk)
          }
        })
        target[key].forEach((tk: string) => {
          if (!source[key].includes(tk)) {
            target[key].splice(target[key].indexOf(tk), 1)
          }
        })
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

  getSyncValue(StorageKey.settings).then(async syncedSettings => {
    const rawSettings = syncedSettings ?? DEFAULT_SETTINGS
    const migratedKey = await migrateLegacyOpenAIApiKey(rawSettings)
    const sanitized = sanitizeSettingsForSync(rawSettings)
    setSettings(sanitized)
    if (migratedKey && syncedSettings?.openai?.apiKey) {
      await syncSettings()
    }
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
