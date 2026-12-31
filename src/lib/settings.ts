import { createSignal } from 'solid-js'
import { getSyncValue } from './storage'
import { StorageKey, LevelKey, WordInfoMap } from '../constant'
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

function hasUnmigratedLegacyFields(raw?: Record<string, any>): boolean {
  if (!raw || typeof raw !== 'object') return false
  return Boolean(
    'githubToken' in raw ||
      'githubGistId' in raw ||
      (raw.openai && typeof raw.openai === 'object' && ('apiKey' in raw.openai || 'apiProxy' in raw.openai))
  )
}

/**
 * Single serialized queue for ALL OpenAI credential & legacy sync-credential mutations
 * inside the background service worker (and unit tests).
 */
let credentialOpChain: Promise<unknown> = Promise.resolve()

export function runCredentialOperation<T>(task: () => Promise<T>): Promise<T> {
  const next = credentialOpChain.catch(() => {}).then(task)
  credentialOpChain = next.catch(() => {})
  return next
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

    if (payload.approvePendingProxy && current.pendingProxy && isValidOpenAIApiProxy(current.pendingProxy)) {
      nextProxy = current.pendingProxy
      nextPending = ''
      if (nextProxy === DEFAULT_OPENAI_API_PROXY) {
        toRemove.push(StorageKey.openai_api_proxy)
      } else {
        toSet[StorageKey.openai_api_proxy] = nextProxy
      }
      toRemove.push(StorageKey.openai_pending_proxy)
    } else if (payload.dismissPendingProxy) {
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
 * Serialized migration executed exclusively by the background service worker.
 * Shares the same queue as manual credential edits, stores migrated custom proxies
 * as pending (requiring explicit local approval), and only scrubs sync fields whose
 * exact migrated values were verified locally.
 */
export function migrateLegacyCredentialsFromSync(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync || !chrome.storage?.local) {
    return Promise.resolve()
  }

  return runCredentialOperation(async () => {
    const rawSettings = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
    if (!hasUnmigratedLegacyFields(rawSettings)) return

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

    // Never silently activate a synced custom proxy; park it as pending for explicit local approval.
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

    // Re-read the latest sync settings and ONLY scrub legacy fields matching what we just handled.
    const latestRaw = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
    if (!latestRaw || typeof latestRaw !== 'object') return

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
      await chrome.storage.sync.set({
        [StorageKey.settings]: nextSync
      })
    }
  })
}

export async function syncSettings(updateTime?: number) {
  try {
    const sanitized = sanitizeSettingsForSync(settings())
    const oldSettings = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
    if (isSettingsEqual(sanitized, sanitizeSettingsForSync(oldSettings)) && !hasUnmigratedLegacyFields(oldSettings)) {
      return
    }

    // Preserve any unmigrated legacy credential fields so background migration can move them first.
    const toPersist: Record<string, any> = JSON.parse(JSON.stringify(sanitized))
    if (hasUnmigratedLegacyFields(oldSettings)) {
      if ('githubToken' in oldSettings!) toPersist.githubToken = oldSettings!.githubToken
      if ('githubGistId' in oldSettings!) toPersist.githubGistId = oldSettings!.githubGistId
      if (oldSettings!.openai && typeof oldSettings!.openai === 'object') {
        if ('apiKey' in oldSettings!.openai) toPersist.openai.apiKey = oldSettings!.openai.apiKey
        if ('apiProxy' in oldSettings!.openai) toPersist.openai.apiProxy = oldSettings!.openai.apiProxy
      }
    }

    await chrome.storage.sync.set({
      [StorageKey.settings]: toPersist,
      [StorageKey.settings_update_timestamp]: updateTime ?? Date.now()
    })
  } catch (e) {
    console.error(e)
  }
}

export async function resotreSettings(values: Record<string, any>) {
  values = values ?? DEFAULT_SETTINGS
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
