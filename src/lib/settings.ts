import { createSignal } from 'solid-js'
import { deterministicHash128, getSyncValue } from './storage'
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

export function computeLegacyCredentialsSnapshotHash(raw?: Record<string, any>): string {
  if (!hasUnmigratedLegacyFields(raw)) return ''
  const normalized = {
    apiKey: typeof raw!.openai?.apiKey === 'string' ? raw!.openai.apiKey.trim() : '',
    apiProxy: typeof raw!.openai?.apiProxy === 'string' ? raw!.openai.apiProxy.trim() : '',
    githubToken: typeof raw!.githubToken === 'string' ? raw!.githubToken.trim() : '',
    githubGistId: typeof raw!.githubGistId === 'string' ? raw!.githubGistId.trim() : ''
  }
  return deterministicHash128(JSON.stringify(normalized))
}

type LegacyCredentialImportState = {
  keyClearedByUser?: boolean
  importedKeyHashes?: string[]
  dismissedProxies?: string[]
}

async function getLegacyImportState(): Promise<LegacyCredentialImportState> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return {}
  const res = await chrome.storage.local.get(StorageKey.openai_legacy_import_state)
  const raw = res[StorageKey.openai_legacy_import_state]
  return raw && typeof raw === 'object' ? { ...raw } : {}
}

async function saveLegacyImportState(state: LegacyCredentialImportState): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return
  await chrome.storage.local.set({ [StorageKey.openai_legacy_import_state]: state })
}

export type SettingsV2Envelope = {
  data: SettingType
  updatedAt: number
}

export function unwrapSettingsV2(raw: unknown): Record<string, any> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, any>
  if ('data' in obj && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    return obj.data as Record<string, any>
  }
  return obj
}

/**
 * Single serialized queue in the background service worker for ALL:
 * - OpenAI credential mutations, proxy approvals & explicit legacy sync credential cleanup
 * - Read-only legacy sync-credential import
 * - Modern preference writes (`applySettingsPatchInBackground`, `replaceSettingsInBackground`, `mergeSetting`)
 *   persisted strictly to the self-versioned, credential-free `StorageKey.settings_v2` envelope.
 */
let credentialOpChain: Promise<unknown> = Promise.resolve()

export function runCredentialOperation<T>(task: () => Promise<T>): Promise<T> {
  const next = credentialOpChain.catch(() => {}).then(task)
  credentialOpChain = next.catch(() => {})
  return next
}

export async function readSyncedSettingsWithTimestamp(): Promise<{
  settings: SettingType
  updatedAt: number
  hasV2: boolean
}> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync) {
    return { settings: sanitizeSettingsForSync(undefined), updatedAt: 0, hasV2: false }
  }
  const res = await chrome.storage.sync.get([
    StorageKey.settings_v2,
    StorageKey.settings,
    StorageKey.settings_update_timestamp
  ])
  const rawV2 = res[StorageKey.settings_v2]
  if (rawV2 && typeof rawV2 === 'object' && !Array.isArray(rawV2)) {
    if ('data' in rawV2 && rawV2.data && typeof rawV2.data === 'object' && typeof rawV2.updatedAt === 'number') {
      return {
        settings: sanitizeSettingsForSync(rawV2.data),
        updatedAt: rawV2.updatedAt,
        hasV2: true
      }
    }
    return {
      settings: sanitizeSettingsForSync(rawV2),
      updatedAt:
        typeof res[StorageKey.settings_update_timestamp] === 'number'
          ? res[StorageKey.settings_update_timestamp]
          : 0,
      hasV2: true
    }
  }
  return {
    settings: sanitizeSettingsForSync(res[StorageKey.settings]),
    updatedAt:
      typeof res[StorageKey.settings_update_timestamp] === 'number'
        ? res[StorageKey.settings_update_timestamp]
        : 0,
    hasV2: false
  }
}

export async function readSyncedSettings(): Promise<SettingType> {
  return (await readSyncedSettingsWithTimestamp()).settings
}

export async function getOpenAICredentialsState(): Promise<OpenAICredentialsState> {
  const locals = await chrome.storage.local.get([
    StorageKey.openai_api_key,
    StorageKey.openai_api_proxy,
    StorageKey.openai_pending_proxy
  ])
  const rawLegacy =
    typeof chrome !== 'undefined' && chrome.storage?.sync
      ? ((await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined)
      : undefined
  const rawProxy = typeof locals[StorageKey.openai_api_proxy] === 'string' ? locals[StorageKey.openai_api_proxy] : ''
  const rawPending =
    typeof locals[StorageKey.openai_pending_proxy] === 'string' ? locals[StorageKey.openai_pending_proxy] : ''
  const legacySyncSnapshotHash = computeLegacyCredentialsSnapshotHash(rawLegacy)

  return {
    apiKey: typeof locals[StorageKey.openai_api_key] === 'string' ? locals[StorageKey.openai_api_key] : '',
    apiProxy: rawProxy && isValidOpenAIApiProxy(rawProxy) ? rawProxy : DEFAULT_OPENAI_API_PROXY,
    pendingProxy: rawPending && isValidOpenAIApiProxy(rawPending) ? rawPending : '',
    hasLegacySyncCredentials: Boolean(legacySyncSnapshotHash),
    legacySyncSnapshotHash
  }
}

export function applyOpenAICredentialsUpdate(payload: OpenAICredentialsPayload): Promise<OpenAICredentialsState> {
  return runCredentialOperation(async () => {
    if (payload.purgeLegacySyncCredentials !== undefined) {
      await purgeLegacyCredentialsLocked(payload.purgeLegacySyncCredentials)
    }

    const current = await getOpenAICredentialsState()
    const importState = await getLegacyImportState()
    let importStateChanged = false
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
          if (importState.keyClearedByUser) {
            importState.keyClearedByUser = false
            importStateChanged = true
          }
        } else {
          toRemove.push(StorageKey.openai_api_key)
          // Remember explicit user clear so read-only auto-import never silently re-imports a legacy key
          importState.keyClearedByUser = true
          importStateChanged = true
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
        throw new Error('Pending proxy changed before dismissal. Please review and confirm the current proxy URL.')
      }
      const dismissedUrl = expected || current.pendingProxy
      if (dismissedUrl) {
        const dismissed = new Set(importState.dismissedProxies ?? [])
        dismissed.add(dismissedUrl)
        importState.dismissedProxies = Array.from(dismissed)
        importStateChanged = true
      }
      nextPending = ''
      toRemove.push(StorageKey.openai_pending_proxy)
    }

    if (payload.apiProxy !== undefined) {
      const trimmedProxy = payload.apiProxy.trim()
      if (current.pendingProxy && current.pendingProxy !== trimmedProxy) {
        const dismissed = new Set(importState.dismissedProxies ?? [])
        dismissed.add(current.pendingProxy)
        importState.dismissedProxies = Array.from(dismissed)
        importStateChanged = true
      }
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

    if (importStateChanged) {
      toSet[StorageKey.openai_legacy_import_state] = importState
    }

    if (Object.keys(toSet).length > 0) {
      await chrome.storage.local.set(toSet)
    }
    if (toRemove.length > 0) {
      await chrome.storage.local.remove(Array.from(new Set(toRemove)))
    }

    const updated = await getOpenAICredentialsState()
    return {
      apiKey: nextKey,
      apiProxy: nextProxy,
      pendingProxy: nextPending,
      hasLegacySyncCredentials: updated.hasLegacySyncCredentials,
      legacySyncSnapshotHash: updated.legacySyncSnapshotHash
    }
  })
}

/**
 * Strictly READ-ONLY on legacy `chrome.storage.sync.settings`.
 * Copies legacy credentials into local / dedicated keys on first encounter while respecting
 * explicit local clear (`keyClearedByUser` / `importedKeyHashes`) and proxy dismissal (`dismissedProxies`)
 * decisions so cleared keys and dismissed proxies never silently bounce back.
 */
async function importLegacyCredentialsLocked(options?: {
  rawSettingsOverride?: Record<string, any>
}): Promise<{ hasLegacySyncCredentials: boolean }> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync || !chrome.storage?.local) {
    return { hasLegacySyncCredentials: false }
  }

  const rawSettings =
    options?.rawSettingsOverride ??
    ((await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined)
  if (!hasUnmigratedLegacyFields(rawSettings)) {
    return { hasLegacySyncCredentials: false }
  }

  const legacyApiKey = typeof rawSettings!.openai?.apiKey === 'string' ? rawSettings!.openai.apiKey.trim() : ''
  const legacyApiProxy =
    typeof rawSettings!.openai?.apiProxy === 'string' ? rawSettings!.openai.apiProxy.trim() : ''
  const legacyGithubToken =
    typeof rawSettings!.githubToken === 'string' ? rawSettings!.githubToken.trim() : ''
  const legacyGithubGistId =
    typeof rawSettings!.githubGistId === 'string' ? rawSettings!.githubGistId.trim() : ''

  const currentLocal = await getOpenAICredentialsState()
  const importState = await getLegacyImportState()
  const importedHashes = new Set(importState.importedKeyHashes ?? [])
  const dismissedProxies = new Set(importState.dismissedProxies ?? [])
  let importStateChanged = false

  const localToSet: Record<string, any> = {}

  if (legacyApiKey && !currentLocal.apiKey && !importState.keyClearedByUser) {
    const keyHash = deterministicHash128(legacyApiKey)
    if (!importedHashes.has(keyHash)) {
      localToSet[StorageKey.openai_api_key] = legacyApiKey
      importedHashes.add(keyHash)
      importState.importedKeyHashes = Array.from(importedHashes)
      importStateChanged = true
    }
  }

  // Park migrated custom HTTPS proxy as pending unless the user already dismissed this exact URL.
  if (
    legacyApiProxy &&
    legacyApiProxy !== DEFAULT_OPENAI_API_PROXY &&
    isValidOpenAIApiProxy(legacyApiProxy) &&
    currentLocal.apiProxy === DEFAULT_OPENAI_API_PROXY &&
    currentLocal.pendingProxy !== legacyApiProxy &&
    !dismissedProxies.has(legacyApiProxy)
  ) {
    localToSet[StorageKey.openai_pending_proxy] = legacyApiProxy
  }

  if (Object.keys(localToSet).length > 0) {
    await chrome.storage.local.set(localToSet)
    if (localToSet[StorageKey.openai_api_key]) {
      const verified = await getOpenAICredentialsState()
      if (verified.apiKey !== localToSet[StorageKey.openai_api_key]) {
        throw new Error('Failed to verify local OpenAI API key persistence')
      }
    }
  }

  if (importStateChanged) {
    await saveLegacyImportState(importState)
  }

  if (legacyGithubToken && !(await getGithubToken())) {
    await setGithubToken(legacyGithubToken)
  }

  if (legacyGithubGistId && !(await getGithubGistId())) {
    await setGithubGistId(legacyGithubGistId)
  }

  return { hasLegacySyncCredentials: true }
}

/**
 * Explicit user-attested retirement of the deprecated legacy `chrome.storage.sync.settings` key.
 * Requires `confirmLegacyDevicesUpgraded: true` and `expectedSnapshotHash` matching both entry and
 * pre-removal reads, materializes `settings_v2` first so no preferences are lost, imports & verifies
 * local credentials, and retires `StorageKey.settings` via `chrome.storage.sync.remove`.
 */
async function purgeLegacyCredentialsLocked(options: {
  expectedSnapshotHash: string
  confirmLegacyDevicesUpgraded: boolean
}): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync || !chrome.storage?.local) return

  if (!options.confirmLegacyDevicesUpgraded) {
    throw new Error('Please confirm all older synced browsers (< v1.2.5) have been upgraded or signed out first.')
  }

  const rawSettings = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
  if (!hasUnmigratedLegacyFields(rawSettings)) return

  const snapshotHash = computeLegacyCredentialsSnapshotHash(rawSettings)
  if (options.expectedSnapshotHash !== snapshotHash) {
    await importLegacyCredentialsLocked({ rawSettingsOverride: rawSettings })
    throw new Error('Legacy sync credentials changed before cleanup. Please review and confirm again.')
  }

  // Ensure modern v2 preferences are materialized before retiring deprecated `StorageKey.settings`
  const { hasV2, settings: currentPrefs, updatedAt } = await readSyncedSettingsWithTimestamp()
  if (!hasV2) {
    await chrome.storage.sync.set({
      [StorageKey.settings_v2]: { data: currentPrefs, updatedAt: updatedAt || Date.now() } satisfies SettingsV2Envelope
    })
  }

  // Import & verify credentials from this exact snapshot before retiring
  await importLegacyCredentialsLocked({ rawSettingsOverride: rawSettings })

  // Re-read immediately prior to retiring: abort if any legacy credential field changed in the interim
  const latestRaw = (await getSyncValue(StorageKey.settings)) as Record<string, any> | undefined
  if (!hasUnmigratedLegacyFields(latestRaw)) return

  const latestHash = computeLegacyCredentialsSnapshotHash(latestRaw)
  if (latestHash !== snapshotHash) {
    await importLegacyCredentialsLocked({ rawSettingsOverride: latestRaw })
    throw new Error('Legacy sync credentials changed during cleanup. Please review and confirm again.')
  }

  await chrome.storage.sync.remove(StorageKey.settings)
}

export function migrateLegacyCredentialsFromSync(): Promise<{ hasLegacySyncCredentials: boolean }> {
  return runCredentialOperation(async () => {
    return await importLegacyCredentialsLocked()
  })
}

export function purgeLegacyCredentialsFromSync(options: {
  expectedSnapshotHash: string
  confirmLegacyDevicesUpgraded: boolean
}): Promise<void> {
  return runCredentialOperation(async () => {
    await purgeLegacyCredentialsLocked(options)
  })
}

/**
 * Single authoritative background writer for modern credential-free settings (`StorageKey.settings_v2`).
 * Embeds `updatedAt` directly inside the v2 envelope so legacy `settings_update_timestamp` writes
 * from older devices can never distort v2 preference version comparisons.
 */
export function applySettingsPatchInBackground(
  patch: Partial<SettingType>,
  updateTime: number = Date.now()
): Promise<SettingType> {
  return runCredentialOperation(async () => {
    await importLegacyCredentialsLocked()
    const { settings: base, hasV2 } = await readSyncedSettingsWithTimestamp()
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
    if (!hasV2 || !isSettingsEqual(sanitized, base)) {
      await chrome.storage.sync.set({
        [StorageKey.settings_v2]: { data: sanitized, updatedAt: updateTime } satisfies SettingsV2Envelope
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
    await importLegacyCredentialsLocked()
    const sanitized = sanitizeSettingsForSync(values)
    setSettings(sanitized)
    await chrome.storage.sync.set({
      [StorageKey.settings_v2]: { data: sanitized, updatedAt: updateTime } satisfies SettingsV2Envelope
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
    // Re-read the latest live settings & v2 timestamp INSIDE the serialized queue so
    // any local edits made while the cloud backup was downloading are never overwritten,
    // and legacy `settings_update_timestamp` writes never mask v2 timestamps.
    await importLegacyCredentialsLocked()
    const { settings: liveSanitized, updatedAt: liveSyncTime, hasV2 } = await readSyncedSettingsWithTimestamp()

    let mergedSettings: SettingType = JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
    const settingsList =
      gdriveSettingTime > liveSyncTime ? [liveSanitized, gdriveSettings] : [gdriveSettings, liveSanitized]

    for (const _settings of settingsList) {
      Object.assign(mergedSettings, sanitizeSettingsForSync(_settings))
    }
    mergedSettings = sanitizeSettingsForSync(mergedSettings)

    const changed = !hasV2 || !isSettingsEqual(mergedSettings, liveSanitized)
    const updateTime = changed
      ? Math.max(Date.now(), liveSyncTime, gdriveSettingTime)
      : Math.max(liveSyncTime, gdriveSettingTime)
    if (changed) {
      await chrome.storage.sync.set({
        [StorageKey.settings_v2]: { data: mergedSettings, updatedAt: updateTime } satisfies SettingsV2Envelope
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
      const oldVal = unwrapSettingsV2(changes[StorageKey.settings_v2].oldValue)
      const newVal = unwrapSettingsV2(changes[StorageKey.settings_v2].newValue)
      applySettingChange(oldVal, newVal)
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
