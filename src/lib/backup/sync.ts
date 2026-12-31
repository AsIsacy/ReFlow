import { StorageKey, WordMap, ContextMap, WordMutationLog, ContextTombstoneMap } from '../../constant'
import { mergeKnowns, mergeContexts, cleanupContexts, getAllKnownSync, getLocalValue } from '../storage'
import { SettingType, mergeSetting, sanitizeSettingsForSync, getGithubToken, getGithubGistId } from '../settings'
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

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateBackupData(raw: unknown): BackupData {
  if (!isPlainObject(raw)) {
    throw new Error('Backup root must be a JSON object.')
  }

  if (!isPlainObject(raw[StorageKey.known])) {
    throw new Error('Backup is missing a valid "known" object.')
  }
  for (const [word, val] of Object.entries(raw[StorageKey.known])) {
    if (typeof word !== 'string' || (typeof val !== 'string' && typeof val !== 'number')) {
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
          typeof item.timestamp !== 'number'
        ) {
          throw new Error(`Invalid context entry for "${word}".`)
        }
      }
    }
  }

  const rawSettings = raw[StorageKey.settings]
  if (rawSettings !== undefined) {
    if (!isPlainObject(rawSettings)) {
      throw new Error('Backup "settings" must be an object.')
    }
    if (rawSettings.levels !== undefined && !Array.isArray(rawSettings.levels)) {
      throw new Error('Backup "settings.levels" must be an array.')
    }
    if (rawSettings.blacklist !== undefined && !Array.isArray(rawSettings.blacklist)) {
      throw new Error('Backup "settings.blacklist" must be an array.')
    }
    if (rawSettings.colors !== undefined) {
      if (
        !Array.isArray(rawSettings.colors) ||
        rawSettings.colors.length < 2 ||
        !rawSettings.colors.every((c: unknown) => typeof c === 'string')
      ) {
        throw new Error('Backup "settings.colors" must be an array of color strings.')
      }
    }
    if (rawSettings.dictOrder !== undefined && !Array.isArray(rawSettings.dictOrder)) {
      throw new Error('Backup "settings.dictOrder" must be an array.')
    }
    if (rawSettings.dictTabs !== undefined && !isPlainObject(rawSettings.dictTabs)) {
      throw new Error('Backup "settings.dictTabs" must be an object.')
    }
    if (rawSettings.openai !== undefined && !isPlainObject(rawSettings.openai)) {
      throw new Error('Backup "settings.openai" must be an object.')
    }
  }

  if (raw[StorageKey.known_mutations] !== undefined && !isPlainObject(raw[StorageKey.known_mutations])) {
    throw new Error('Backup "known_mutations" must be an object.')
  }
  if (raw[StorageKey.context_tombstones] !== undefined && !isPlainObject(raw[StorageKey.context_tombstones])) {
    throw new Error('Backup "context_tombstones" must be an object.')
  }

  return raw as BackupData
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

  return {
    [StorageKey.known]: knowns,
    [StorageKey.settings]: sanitizedSettings,
    [StorageKey.context]: cleanupContexts(locals[StorageKey.context] || {}, knowns),
    [StorageKey.knwon_update_timestamp]: syncs[StorageKey.knwon_update_timestamp] ?? 0,
    [StorageKey.settings_update_timestamp]: syncs[StorageKey.settings_update_timestamp] ?? 0,
    [StorageKey.context_update_timestamp]: locals[StorageKey.context_update_timestamp] ?? 0,
    [StorageKey.known_mutations]: locals[StorageKey.known_mutations] ?? {},
    [StorageKey.context_tombstones]: locals[StorageKey.context_tombstones] ?? {}
  }
}

export async function getMergedData(appData: BackupData, remoteData: BackupData): Promise<BackupData> {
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
    [StorageKey.context]: cleanupContexts(mergedContexts, mergedKnowns),
    [StorageKey.settings]: mergedSettings,
    [StorageKey.settings_update_timestamp]: setting_update_time,
    [StorageKey.knwon_update_timestamp]: knwon_update_timestamp,
    [StorageKey.context_update_timestamp]: context_update_timestamp,
    [StorageKey.known_mutations]: mergedKnownMutations,
    [StorageKey.context_tombstones]: mergedContextTombstones
  }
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
    // merge and sync
    const appData = await getBackupData()
    const gdriveData = (await GDrive.downloadFile(fileId)) as BackupData
    const mergedData = await getMergedData(appData, gdriveData)
    const file = new File([JSON.stringify(mergedData)], GDrive.FILE_NAME, { type: 'application/json' })
    await GDrive.uploadFile(file, 'application/json', dirId, fileId)
  } else {
    // just upload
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
  const mergedData = await getMergedData(appData, gistData)
  await updateGist(token, gistId, mergedData)
}

let inFlightGistSync: Promise<number> | null = null

export async function syncWithGist(token: string, gistId: string): Promise<number> {
  if (inFlightGistSync) {
    return inFlightGistSync
  }

  inFlightGistSync = (async () => {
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
      inFlightGistSync = null
    }
  })()

  return inFlightGistSync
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
