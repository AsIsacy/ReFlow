import { StorageKey, WordMap, WordInfoMap, ContextMap, WordMutationLog, ContextTombstoneMap, Levels } from '../../constant'
import {
  mergeKnowns,
  mergeContexts,
  cleanupContexts,
  getAllKnownSync,
  getAllContextIds,
  getLocalValue,
  runStorageOperation,
  sanitizeContextsForExport,
  sanitizeTombstones,
  shardUnindexedWords,
  syncUpKnowns
} from '../storage'
import {
  SettingType,
  MarkStyles,
  VALID_DICT_NAMES,
  VALID_MOUSE_KEYS,
  isValidHexColor,
  mergeSetting,
  sanitizeSettingsForSync,
  replaceSettingsInBackground,
  applyOpenAICredentialsUpdate,
  getGithubToken,
  getGithubGistId
} from '../settings'
import * as GDrive from './drive'
import { getGistData, updateGist } from './github'

export type BackupData = {
  known: WordMap
  context: ContextMap
  settings: SettingType
  knwon_update_timestamp: number
  context_update_timestamp: number
  settings_update_timestamp: number
  known_mutations?: WordMutationLog
  context_tombstones?: ContextTombstoneMap
}

const VALID_LEVEL_KEYS = new Set<string>(Levels.map(([k]) => k))

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isValidBlacklistPattern(item: unknown): item is string {
  if (typeof item !== 'string') return false
  const trimmed = item.trim()
  if (!trimmed || /[\s/\\?#]/.test(trimmed)) return false
  if (typeof (globalThis as any).URLPattern === 'function') {
    try {
      new (globalThis as any).URLPattern({
        hostname: `{*.}?${trimmed.replace(/:.*$/, '')}`
      })
    } catch {
      return false
    }
  }
  return true
}

export function validateBackupData(raw: unknown): BackupData {
  if (!isPlainObject(raw)) {
    throw new Error('Backup root must be a JSON object.')
  }

  if (!isPlainObject(raw[StorageKey.known])) {
    throw new Error('Backup is missing a valid "known" object.')
  }
  for (const [word, val] of Object.entries(raw[StorageKey.known])) {
    if (typeof word !== 'string' || !word || (typeof val !== 'string' && typeof val !== 'number')) {
      throw new Error(`Invalid known word entry "${word}".`)
    }
  }

  const rawContext = raw[StorageKey.context]
  if (rawContext !== undefined) {
    if (!isPlainObject(rawContext)) {
      throw new Error('Backup "context" must be an object.')
    }
    for (const [word, items] of Object.entries(rawContext)) {
      if (!Array.isArray(items)) {
        throw new Error(`Backup contexts for "${word}" must be an array.`)
      }
      for (const item of items) {
        if (
          !isPlainObject(item) ||
          typeof item.word !== 'string' ||
          typeof item.text !== 'string' ||
          typeof item.url !== 'string' ||
          typeof item.title !== 'string' ||
          !isFiniteNumber(item.timestamp)
        ) {
          throw new Error(`Invalid context entry for "${word}".`)
        }
        if (item.id !== undefined && typeof item.id !== 'string') {
          throw new Error(`Invalid context id for "${word}".`)
        }
        if (item.updatedAt !== undefined && !isFiniteNumber(item.updatedAt)) {
          throw new Error(`Invalid context updatedAt for "${word}".`)
        }
        if (item.favicon !== undefined && typeof item.favicon !== 'string') {
          throw new Error(`Invalid context favicon for "${word}".`)
        }
        if (
          item.aliases !== undefined &&
          (!Array.isArray(item.aliases) || !item.aliases.every((a: unknown) => typeof a === 'string'))
        ) {
          throw new Error(`Invalid context aliases for "${word}".`)
        }
      }
    }
  }

  const rawSettings = raw[StorageKey.settings]
  if (rawSettings !== undefined) {
    if (!isPlainObject(rawSettings)) {
      throw new Error('Backup "settings" must be an object.')
    }
    if (
      rawSettings.levels !== undefined &&
      (!Array.isArray(rawSettings.levels) ||
        !rawSettings.levels.every((l: unknown) => typeof l === 'string' && VALID_LEVEL_KEYS.has(l)))
    ) {
      throw new Error('Backup "settings.levels" must be an array of valid level keys.')
    }
    if (
      rawSettings.blacklist !== undefined &&
      (!Array.isArray(rawSettings.blacklist) || !rawSettings.blacklist.every(isValidBlacklistPattern))
    ) {
      throw new Error('Backup "settings.blacklist" must be an array of valid hostname patterns.')
    }
    if (rawSettings.colors !== undefined) {
      if (
        !Array.isArray(rawSettings.colors) ||
        rawSettings.colors.length !== 2 ||
        !rawSettings.colors.every(isValidHexColor)
      ) {
        throw new Error('Backup "settings.colors" must contain two valid HEX colors (#RGB or #RRGGBB).')
      }
    }
    if (
      rawSettings.dictOrder !== undefined &&
      (!Array.isArray(rawSettings.dictOrder) ||
        !rawSettings.dictOrder.every((d: unknown) => typeof d === 'string' && VALID_DICT_NAMES.has(d)))
    ) {
      throw new Error('Backup "settings.dictOrder" must contain valid dictionary names.')
    }
    if (rawSettings.dictTabs !== undefined) {
      if (
        !isPlainObject(rawSettings.dictTabs) ||
        !Object.entries(rawSettings.dictTabs).every(([k, v]) => VALID_DICT_NAMES.has(k) && typeof v === 'boolean')
      ) {
        throw new Error('Backup "settings.dictTabs" must map valid dict names to booleans.')
      }
    }
    if (
      rawSettings.markStyle !== undefined &&
      (typeof rawSettings.markStyle !== 'string' || !(MarkStyles as readonly string[]).includes(rawSettings.markStyle))
    ) {
      throw new Error('Backup "settings.markStyle" must be a valid mark style.')
    }
    if (
      rawSettings.mouseKey !== undefined &&
      (typeof rawSettings.mouseKey !== 'string' ||
        !(VALID_MOUSE_KEYS as readonly string[]).includes(rawSettings.mouseKey))
    ) {
      throw new Error('Backup "settings.mouseKey" must be a valid control key.')
    }
    for (const boolKey of ['showCnTrans', 'autoPronounce', 'showBadgeCount', 'preload', 'autoPauseYoutubeVideo']) {
      if (rawSettings[boolKey] !== undefined && typeof rawSettings[boolKey] !== 'boolean') {
        throw new Error(`Backup "settings.${boolKey}" must be a boolean.`)
      }
    }
    for (const numKey of ['mouseHideDelay', 'volume']) {
      if (rawSettings[numKey] !== undefined && !isFiniteNumber(rawSettings[numKey])) {
        throw new Error(`Backup "settings.${numKey}" must be a finite number.`)
      }
    }
    if (rawSettings.openai !== undefined) {
      if (!isPlainObject(rawSettings.openai)) {
        throw new Error('Backup "settings.openai" must be an object.')
      }
      for (const strKey of ['model', 'prompt', 'customModel', 'apiKey', 'apiProxy']) {
        if (rawSettings.openai[strKey] !== undefined && typeof rawSettings.openai[strKey] !== 'string') {
          throw new Error(`Backup "settings.openai.${strKey}" must be a string.`)
        }
      }
    }
  }

  for (const tsKey of [
    StorageKey.knwon_update_timestamp,
    StorageKey.context_update_timestamp,
    StorageKey.settings_update_timestamp
  ]) {
    if (raw[tsKey] !== undefined && !isFiniteNumber(raw[tsKey])) {
      throw new Error(`Backup "${tsKey}" must be a finite number.`)
    }
  }

  const rawMutations = raw[StorageKey.known_mutations]
  if (rawMutations !== undefined) {
    if (!isPlainObject(rawMutations)) {
      throw new Error('Backup "known_mutations" must be an object.')
    }
    for (const [word, entry] of Object.entries(rawMutations)) {
      if (
        !isPlainObject(entry) ||
        (entry.state !== 'known' && entry.state !== 'unknown') ||
        !isFiniteNumber(entry.timestamp)
      ) {
        throw new Error(`Invalid known_mutations entry for "${word}".`)
      }
    }
  }

  const rawTombstones = raw[StorageKey.context_tombstones]
  if (rawTombstones !== undefined) {
    if (!isPlainObject(rawTombstones)) {
      throw new Error('Backup "context_tombstones" must be an object.')
    }
    for (const [id, ts] of Object.entries(rawTombstones)) {
      if (typeof id !== 'string' || !isFiniteNumber(ts)) {
        throw new Error(`Invalid context_tombstones entry for "${id}".`)
      }
    }
  }

  return raw as BackupData
}

/**
 * Authoritative background manual backup restore (full replacement semantics).
 * 1. Validates complete JSON, normalizes words via loaded dictionary, and preflights
 *    unindexed shard capacity BEFORE mutating any credentials, settings, or storage.
 * 2. Writes known-word bitmaps/shards first (most quota-sensitive), then commits contexts
 *    with tombstones for all replaced local contexts (and aliases) so subsequent cloud sync
 *    never resurrects replaced data, and finally updates settings & legacy local API key
 *    with rollback on failure.
 */
export async function restoreBackupInBackground(rawJson: string): Promise<WordMap> {
  if (typeof rawJson !== 'string') {
    throw new Error('Backup payload must be a JSON string.')
  }
  const parsed = JSON.parse(rawJson)
  const backup = validateBackupData(parsed)

  const dict = (await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined
  if (!dict || Object.keys(dict).length === 0) {
    throw new Error('Dictionary is not ready yet; cannot restore backup.')
  }

  // Normalize restored known words by dictionary lemma & preflight unindexed shard bounds before ANY write
  const targetKnown: WordMap = {}
  const targetUnindexed: string[] = []
  for (const rawWord of Object.keys(backup[StorageKey.known] ?? {})) {
    const origin = dict[rawWord]?.o ?? rawWord
    if (!origin) continue
    targetKnown[origin] = 'o'
    if (dict[origin]?.i === undefined) {
      targetUnindexed.push(origin)
    }
  }
  shardUnindexedWords(targetUnindexed)

  const legacyKey =
    typeof (backup[StorageKey.settings] as any)?.openai?.apiKey === 'string'
      ? (backup[StorageKey.settings] as any).openai.apiKey.trim()
      : ''

  return runStorageOperation(async () => {
    const restoreTime = Date.now()
    const currentKnownRaw = await getAllKnownSync(dict)
    const currentKnown: WordMap = {}
    for (const rawWord of Object.keys(currentKnownRaw)) {
      const origin = dict[rawWord]?.o ?? rawWord
      if (origin) currentKnown[origin] = 'o'
    }

    const prevLocal = await chrome.storage.local.get([
      StorageKey.context,
      StorageKey.context_tombstones,
      StorageKey.known_mutations,
      StorageKey.context_update_timestamp
    ])
    const prevContexts: ContextMap = prevLocal[StorageKey.context] ?? {}
    const prevTombstones: ContextTombstoneMap = sanitizeTombstones(prevLocal[StorageKey.context_tombstones])

    const diffWords = Array.from(new Set([...Object.keys(currentKnown), ...Object.keys(targetKnown)])).filter(
      w => (w in currentKnown) !== (w in targetKnown)
    )

    // Authoritative mutation timestamps for full replacement: every restored word & removed word
    // gets >= restoreTime so subsequent automatic cloud sync respects the user's explicit restore.
    const nextMutations: WordMutationLog = {}
    const wordTimestamps: Record<string, number> = {}
    for (const word of Object.keys(targetKnown)) {
      const importedTs = backup[StorageKey.known_mutations]?.[word]?.timestamp ?? 0
      const ts = Math.max(restoreTime, importedTs)
      nextMutations[word] = { state: 'known', timestamp: ts }
      wordTimestamps[word] = ts
    }
    for (const word of Object.keys(currentKnown)) {
      if (!(word in targetKnown)) {
        nextMutations[word] = { state: 'unknown', timestamp: restoreTime }
        wordTimestamps[word] = restoreTime
      }
    }
    for (const [rawWord, entry] of Object.entries(backup[StorageKey.known_mutations] ?? {})) {
      const origin = dict[rawWord]?.o ?? rawWord
      if (!origin || origin in nextMutations) continue
      if (entry.state === 'unknown') {
        nextMutations[origin] = { state: 'unknown', timestamp: entry.timestamp }
      }
    }

    // Prepare restored contexts (bump updatedAt >= restoreTime) & tombstone every replaced local context + aliases
    const rawRestoredContexts = sanitizeContextsForExport(cleanupContexts(backup[StorageKey.context] ?? {}, targetKnown))
    const restoredContextIds = new Set<string>()
    const nextContexts: ContextMap = {}
    for (const [rawWord, list] of Object.entries(rawRestoredContexts)) {
      const origin = dict[rawWord]?.o ?? rawWord
      if (!origin || origin in targetKnown) continue
      const stamped = list.map(item => {
        for (const id of getAllContextIds(item)) {
          restoredContextIds.add(id)
        }
        return {
          ...item,
          word: origin,
          updatedAt: Math.max(item.updatedAt ?? item.timestamp, restoreTime)
        }
      })
      if (stamped.length > 0) {
        nextContexts[origin] = [...(nextContexts[origin] ?? []), ...stamped]
      }
    }

    const nextTombstones: ContextTombstoneMap = {
      ...prevTombstones,
      ...sanitizeTombstones(backup[StorageKey.context_tombstones])
    }
    for (const list of Object.values(prevContexts)) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const ids = getAllContextIds(item)
        if (!ids.some(id => restoredContextIds.has(id))) {
          for (const id of ids) {
            nextTombstones[id] = Math.max(nextTombstones[id] ?? 0, restoreTime)
          }
        }
      }
    }

    // Step 1: Commit known-word bitmaps/shards FIRST (most likely to fail on sync quota)
    if (diffWords.length > 0) {
      await syncUpKnowns(diffWords, targetKnown, restoreTime, { isProjection: true, wordTimestamps })
    }

    try {
      // Step 2: Commit local contexts, tombstones & mutation log
      await chrome.storage.local.set({
        [StorageKey.context]: nextContexts,
        [StorageKey.context_tombstones]: nextTombstones,
        [StorageKey.known_mutations]: nextMutations,
        [StorageKey.context_update_timestamp]: restoreTime
      })

      // Step 3: Commit settings & optional legacy local API key
      await replaceSettingsInBackground(backup[StorageKey.settings] ?? {}, restoreTime)
      if (legacyKey) {
        await applyOpenAICredentialsUpdate({ apiKey: legacyKey, onlyIfEmpty: true })
      }
    } catch (err) {
      // Roll back bitmaps and local state if downstream settings/local commit fails
      try {
        if (diffWords.length > 0) {
          await syncUpKnowns(diffWords, currentKnown, restoreTime, { isProjection: true })
        }
        await chrome.storage.local.set({
          [StorageKey.context]: prevContexts,
          [StorageKey.context_tombstones]: prevTombstones,
          [StorageKey.known_mutations]: prevLocal[StorageKey.known_mutations] ?? {},
          [StorageKey.context_update_timestamp]: prevLocal[StorageKey.context_update_timestamp] ?? 0
        })
      } catch (rollbackErr) {
        console.error('[backup] rollback failed after restore error:', rollbackErr)
      }
      throw err
    }

    return targetKnown
  })
}

export async function getBackupData(): Promise<BackupData> {
  const locals = await chrome.storage.local.get([
    StorageKey.context,
    StorageKey.context_update_timestamp,
    StorageKey.known_mutations,
    StorageKey.context_tombstones
  ])
  const syncs = await chrome.storage.sync.get([
    StorageKey.settings,
    StorageKey.knwon_update_timestamp,
    StorageKey.settings_update_timestamp
  ])
  const knowns = await getAllKnownSync()
  const sanitizedSettings = sanitizeSettingsForSync(syncs[StorageKey.settings])
  const sanitizedContexts = sanitizeContextsForExport(cleanupContexts(locals[StorageKey.context] || {}, knowns))
  const sanitizedTombstones = sanitizeTombstones(locals[StorageKey.context_tombstones])

  return {
    [StorageKey.known]: knowns,
    [StorageKey.settings]: sanitizedSettings,
    [StorageKey.context]: sanitizedContexts,
    [StorageKey.knwon_update_timestamp]: syncs[StorageKey.knwon_update_timestamp] ?? 0,
    [StorageKey.settings_update_timestamp]: syncs[StorageKey.settings_update_timestamp] ?? 0,
    [StorageKey.context_update_timestamp]: locals[StorageKey.context_update_timestamp] ?? 0,
    [StorageKey.known_mutations]: locals[StorageKey.known_mutations] ?? {},
    [StorageKey.context_tombstones]: sanitizedTombstones
  }
}

export async function getMergedData(appData: BackupData, remoteRaw: unknown): Promise<BackupData> {
  const remoteData = validateBackupData(remoteRaw)

  return runStorageOperation(async () => {
    const [mergedSettings, setting_update_time] = await mergeSetting(
      appData[StorageKey.settings] ?? {},
      remoteData[StorageKey.settings] ?? {},
      appData[StorageKey.settings_update_timestamp],
      remoteData[StorageKey.settings_update_timestamp]
    )
    const [mergedKnowns, knwon_update_timestamp, mergedKnownMutations] = await mergeKnowns(
      remoteData[StorageKey.known],
      remoteData[StorageKey.knwon_update_timestamp],
      remoteData[StorageKey.known_mutations]
    )
    const [mergedContexts, context_update_timestamp, mergedContextTombstones] = await mergeContexts(
      remoteData[StorageKey.context],
      remoteData[StorageKey.context_update_timestamp],
      remoteData[StorageKey.context_tombstones]
    )

    return {
      [StorageKey.known]: mergedKnowns,
      [StorageKey.context]: sanitizeContextsForExport(cleanupContexts(mergedContexts, mergedKnowns)),
      [StorageKey.settings]: mergedSettings,
      [StorageKey.settings_update_timestamp]: setting_update_time,
      [StorageKey.knwon_update_timestamp]: knwon_update_timestamp,
      [StorageKey.context_update_timestamp]: context_update_timestamp,
      [StorageKey.known_mutations]: mergedKnownMutations,
      [StorageKey.context_tombstones]: sanitizeTombstones(mergedContextTombstones)
    }
  })
}

export async function isGoogleDriveSyncEnabled(): Promise<boolean> {
  const locals = await chrome.storage.local.get([StorageKey.gdrive_sync_enabled, StorageKey.latest_sync_time])
  if (typeof locals[StorageKey.gdrive_sync_enabled] === 'boolean') {
    return locals[StorageKey.gdrive_sync_enabled]
  }
  return Boolean(locals[StorageKey.latest_sync_time])
}

export async function isGithubGistSyncEnabled(): Promise<boolean> {
  const [latest, token, gistId] = await Promise.all([
    getLocalValue(StorageKey.latest_gist_sync_time),
    getGithubToken(),
    getGithubGistId()
  ])
  return Boolean(latest && token && gistId)
}

export async function _syncWithDrive(interactive: boolean = true) {
  await GDrive.auth(interactive)
  let dirId = await GDrive.findDirId()
  let fileId = ''
  if (!dirId) {
    dirId = await GDrive.createFolder(GDrive.FOLDER_NAME)
  } else {
    fileId = await GDrive.findFileId(dirId)
  }

  if (fileId) {
    const appData = await getBackupData()
    const gdriveData = await GDrive.downloadFile(fileId)
    const mergedData =
      isPlainObject(gdriveData) && Object.keys(gdriveData).length === 0
        ? appData
        : await getMergedData(appData, gdriveData)
    const file = new File([JSON.stringify(mergedData)], GDrive.FILE_NAME, { type: 'application/json' })
    await GDrive.uploadFile(file, 'application/json', dirId, fileId)
  } else {
    const localData = await getBackupData()
    const file = new File([JSON.stringify(localData)], GDrive.FILE_NAME, { type: 'application/json' })
    await GDrive.uploadFile(file, 'application/json', dirId)
  }
}

let inFlightDriveSync: Promise<number> | null = null

export async function syncWithDrive(interactive: boolean): Promise<number> {
  if (!interactive && !(await isGoogleDriveSyncEnabled())) {
    return 0
  }
  if (inFlightDriveSync) {
    return inFlightDriveSync
  }

  inFlightDriveSync = (async () => {
    try {
      await _syncWithDrive(interactive)
      const latest_sync_time = Date.now()
      await chrome.storage.local.set({
        [StorageKey.gdrive_sync_enabled]: true,
        [StorageKey.latest_sync_time]: latest_sync_time,
        [StorageKey.sync_failed_message]: ''
      })
      return latest_sync_time
    } catch (e: any) {
      await chrome.storage.local.set({ [StorageKey.sync_failed_message]: e?.message || 'Sync failed' })
      throw e
    } finally {
      inFlightDriveSync = null
    }
  })()

  return inFlightDriveSync
}

export async function _syncWithGist(token: string, gistId: string) {
  const appData = await getBackupData()
  const gistData = await getGistData(token, gistId)
  const mergedData =
    isPlainObject(gistData) && Object.keys(gistData).length === 0
      ? appData
      : await getMergedData(appData, gistData)
  await updateGist(token, gistId, mergedData)
}

const inFlightGistSyncs = new Map<string, Promise<number>>()

export async function syncWithGist(token: string, gistId: string): Promise<number> {
  const lockKey = gistId.trim()
  const existing = inFlightGistSyncs.get(lockKey)
  if (existing) {
    return existing
  }

  const run = (async () => {
    try {
      await _syncWithGist(token, gistId)
      const latest_gist_sync_time = Date.now()
      await chrome.storage.local.set({
        [StorageKey.latest_gist_sync_time]: latest_gist_sync_time,
        [StorageKey.gist_sync_failed_message]: ''
      })
      return latest_gist_sync_time
    } catch (e: any) {
      await chrome.storage.local.set({ [StorageKey.gist_sync_failed_message]: e?.message || 'Sync failed' })
      throw e
    } finally {
      inFlightGistSyncs.delete(lockKey)
    }
  })()

  inFlightGistSyncs.set(lockKey, run)
  return run
}

export const SYNC_ALARM_NAME = 'SYNC_WITH_GDRIVE'
export const GIST_SYNC_ALARM_NAME = 'SYNC_WITH_GIST'

export async function triggerGoogleDriveSyncJob() {
  if (!(await isGoogleDriveSyncEnabled())) return
  await chrome.alarms.create(SYNC_ALARM_NAME, {
    delayInMinutes: 1
  })
}

export async function triggerGithubGistSyncJob() {
  if (!(await isGithubGistSyncEnabled())) return
  await chrome.alarms.create(GIST_SYNC_ALARM_NAME, {
    delayInMinutes: 1
  })
}

export async function triggerSyncJob() {
  await Promise.allSettled([triggerGoogleDriveSyncJob(), triggerGithubGistSyncJob()])
}

if (typeof chrome !== 'undefined' && chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(async ({ name }) => {
    if (name === SYNC_ALARM_NAME) {
      if (!(await isGoogleDriveSyncEnabled())) return
      try {
        await syncWithDrive(false)
      } catch (e) {
        console.error('[sync] Google Drive scheduled sync failed:', e)
      }
    }
    if (name === GIST_SYNC_ALARM_NAME) {
      if (!(await isGithubGistSyncEnabled())) return
      const token = await getGithubToken()
      const gistId = await getGithubGistId()
      if (token && gistId) {
        try {
          await syncWithGist(token, gistId)
        } catch (e) {
          console.error('[sync] GitHub Gist scheduled sync failed:', e)
        }
      }
    }
  })
}
