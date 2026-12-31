import { StorageKey, WordMap, WordInfoMap, ContextMap, WordMutationLog, ContextTombstoneMap, Levels } from '../../constant'
import {
  mergeKnowns,
  mergeContexts,
  cleanupContexts,
  getAllKnownSync,
  getAllContextIds,
  getLocalValue,
  migrateToBitmap,
  planKnownWordsSyncPatch,
  recordProjectionWrites,
  runStorageOperation,
  sanitizeContextsForExport,
  sanitizeTombstones,
  shardUnindexedWords
} from '../storage'
import {
  SettingType,
  SettingsV2Envelope,
  MarkStyles,
  VALID_DICT_NAMES,
  VALID_MOUSE_KEYS,
  isValidHexColor,
  mergeSetting,
  readSyncedSettingsWithTimestamp,
  runCredentialOperation,
  sanitizeSettingsForSync,
  settings as currentSettingsSignal,
  setSettings,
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

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length
  }
  return str.length * 2
}

/**
 * Authoritative background manual backup restore (full replacement semantics).
 * 1. Validates complete JSON, normalizes words via loaded dictionary, and preflights
 *    unindexed shard & sync item byte limits BEFORE mutating any storage.
 * 2. Runs under the global lock order (`runStorageOperation` -> `runCredentialOperation`)
 *    and captures exact pre-restore snapshots of every touched local and sync key.
 * 3. Commits local state (including optional legacy local API key) BEFORE touching
 *    `chrome.storage.sync` so a local failure never publishes unfinished restore operations
 *    to other devices; then commits ALL sync keys (bitmaps, unindexed shards, sync ops,
 *    metadata, settings_v2, timestamps) in a single `chrome.storage.sync.set` call, with
 *    exact snapshot rollback for both sync and local on any failure.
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

  return runStorageOperation(() =>
    runCredentialOperation(async () => {
      await migrateToBitmap(dict)

      const currentKnownRaw = await getAllKnownSync(dict)
      const currentKnown: WordMap = {}
      for (const rawWord of Object.keys(currentKnownRaw)) {
        const origin = dict[rawWord]?.o ?? rawWord
        if (origin) currentKnown[origin] = 'o'
      }

      const touchedLocalKeys = [
        StorageKey.context,
        StorageKey.context_tombstones,
        StorageKey.known_mutations,
        StorageKey.inferred_known_mutations,
        StorageKey.pending_sync_flips,
        StorageKey.last_committed_unindexed,
        StorageKey.last_applied_commit_tx,
        StorageKey.context_update_timestamp,
        StorageKey.openai_api_key
      ]
      const rawPrevLocal = await chrome.storage.local.get(touchedLocalKeys)
      const prevLocal: Record<string, any> = JSON.parse(JSON.stringify(rawPrevLocal))
      const prevSettingsSignal = currentSettingsSignal()

      const prevContexts: ContextMap = prevLocal[StorageKey.context] ?? {}
      const prevTombstones: ContextTombstoneMap = sanitizeTombstones(prevLocal[StorageKey.context_tombstones])
      const rawPrevMutations: WordMutationLog = prevLocal[StorageKey.known_mutations] ?? {}

      const normalizeMutations = (log?: WordMutationLog): WordMutationLog => {
        const out: WordMutationLog = {}
        if (!log) return out
        for (const [rawWord, entry] of Object.entries(log)) {
          const origin = dict[rawWord]?.o ?? rawWord
          if (!origin || !entry || (entry.state !== 'known' && entry.state !== 'unknown')) continue
          const ts = isFiniteNumber(entry.timestamp) ? entry.timestamp : 0
          const prev = out[origin]
          if (!prev || ts > prev.timestamp || (ts === prev.timestamp && entry.state === 'unknown')) {
            out[origin] = { state: entry.state, timestamp: ts }
          }
        }
        return out
      }

      const prevMutations = normalizeMutations(rawPrevMutations)
      const backupMutations = normalizeMutations(backup[StorageKey.known_mutations])

      // Pick a single authoritative restoreTime >= Date.now() and strictly above any touched word's
      // prior/backup mutation timestamp so large restores (1,500+ words) share a single `commit.defaultTs`
      // without needing per-word exception ops.
      let maxTouchedMutationTs = 0
      for (const word of new Set([...Object.keys(targetKnown), ...Object.keys(currentKnown)])) {
        const pTs = prevMutations[word]?.timestamp ?? 0
        const bTs = backupMutations[word]?.timestamp ?? 0
        if (pTs > maxTouchedMutationTs) maxTouchedMutationTs = pTs
        if (bTs > maxTouchedMutationTs) maxTouchedMutationTs = bTs
      }
      const restoreTime = Math.max(Date.now(), maxTouchedMutationTs + 1)

      const wordChanges: Record<string, 'known' | 'unknown'> = {}
      for (const word of new Set([...Object.keys(currentKnown), ...Object.keys(targetKnown)])) {
        if ((word in currentKnown) !== (word in targetKnown)) {
          wordChanges[word] = word in targetKnown ? 'known' : 'unknown'
        }
      }

      // Build authoritative mutation log:
      // 1. Every word in targetKnown gets known @ restoreTime
      // 2. Every word removed from currentKnown gets unknown @ restoreTime
      // 3. Every word absent from targetKnown preserves existing local & backup `unknown` records (max ts)
      //    so restoring an unrelated backup never forgets earlier deletions and resurrects words on cloud sync.
      const nextMutations: WordMutationLog = {}
      const wordTimestamps: Record<string, number> = {}
      for (const word of Object.keys(targetKnown)) {
        nextMutations[word] = { state: 'known', timestamp: restoreTime }
        wordTimestamps[word] = restoreTime
      }
      for (const word of Object.keys(currentKnown)) {
        if (!(word in targetKnown)) {
          nextMutations[word] = { state: 'unknown', timestamp: restoreTime }
          wordTimestamps[word] = restoreTime
        }
      }
      const absentUnknownWords = new Set<string>([
        ...Object.keys(prevMutations),
        ...Object.keys(backupMutations)
      ])
      for (const word of absentUnknownWords) {
        if (word in nextMutations) continue
        const prevUnknownTs = prevMutations[word]?.state === 'unknown' ? prevMutations[word].timestamp : -1
        const backupUnknownTs = backupMutations[word]?.state === 'unknown' ? backupMutations[word].timestamp : -1
        const maxUnknownTs = Math.max(prevUnknownTs, backupUnknownTs)
        if (maxUnknownTs >= 0) {
          nextMutations[word] = { state: 'unknown', timestamp: maxUnknownTs }
        }
      }

      // Merge context tombstones by Math.max so an older backup never downgrades newer local tombstones
      const nextTombstones: ContextTombstoneMap = { ...prevTombstones }
      for (const [id, ts] of Object.entries(sanitizeTombstones(backup[StorageKey.context_tombstones]))) {
        if (!nextTombstones[id] || ts > nextTombstones[id]) {
          nextTombstones[id] = ts
        }
      }

      // Prepare restored contexts (updatedAt >= restoreTime & > any existing tombstone) and tombstone replaced local contexts
      const rawRestoredContexts = sanitizeContextsForExport(cleanupContexts(backup[StorageKey.context] ?? {}, targetKnown))
      const restoredContextIds = new Set<string>()
      const nextContexts: ContextMap = {}
      for (const [rawWord, list] of Object.entries(rawRestoredContexts)) {
        const origin = dict[rawWord]?.o ?? rawWord
        if (!origin || origin in targetKnown) continue
        const stamped = list.map(item => {
          const ids = getAllContextIds(item)
          let maxExistingTombstone = 0
          for (const id of ids) {
            restoredContextIds.add(id)
            if (nextTombstones[id] && nextTombstones[id] > maxExistingTombstone) {
              maxExistingTombstone = nextTombstones[id]
            }
          }
          return {
            ...item,
            word: origin,
            updatedAt: Math.max(item.updatedAt ?? item.timestamp, restoreTime, maxExistingTombstone + 1)
          }
        })
        if (stamped.length > 0) {
          nextContexts[origin] = [...(nextContexts[origin] ?? []), ...stamped]
        }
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

      // Plan TWO-PHASE sync commit & snapshot exact prior sync values BEFORE mutating anything:
      // - Phase 1 writes uncommitted bitmaps/shards/staged ops + runs removals
      // - Phase 2 publishes `known_sync_commit`, `knwon_update_timestamp`, and `settings_v2`
      //   ONLY AFTER Phase 1 succeeds, so a failed remove never publishes committed ops or settings to other devices.
      const knownSyncPlan =
        Object.keys(wordChanges).length > 0
          ? await planKnownWordsSyncPatch(wordChanges, dict, restoreTime, { isProjection: true, wordTimestamps })
          : {
              phase1Write: {},
              phase1Remove: [],
              phase2Commit: {},
              finalUnindexedWords: Array.from(new Set(targetUnindexed)).sort(),
              hasChanges: false
            }

      const sanitizedSettings = sanitizeSettingsForSync(backup[StorageKey.settings] ?? {})
      const settingsV2Envelope: SettingsV2Envelope = {
        data: sanitizedSettings,
        updatedAt: restoreTime
      }
      const phase1Write: Record<string, any> = { ...knownSyncPlan.phase1Write }
      const phase1Remove: string[] = [...knownSyncPlan.phase1Remove]
      const phase2Commit: Record<string, any> = {
        ...knownSyncPlan.phase2Commit,
        [StorageKey.settings_v2]: settingsV2Envelope
      }

      for (const [k, v] of Object.entries({ ...phase1Write, ...phase2Commit })) {
        const bytes = utf8ByteLength(JSON.stringify(v))
        if (bytes > 8192) {
          throw new Error(`Restore payload exceeds Chrome Sync per-item quota for key "${k}" (${bytes} bytes).`)
        }
      }

      const touchedSyncKeys = Array.from(
        new Set([...Object.keys(phase1Write), ...phase1Remove, ...Object.keys(phase2Commit)])
      )
      const rawPrevSync = await chrome.storage.sync.get(touchedSyncKeys)
      const prevSync: Record<string, any> = JSON.parse(JSON.stringify(rawPrevSync))

      const existingLocalApiKey =
        typeof prevLocal[StorageKey.openai_api_key] === 'string' ? prevLocal[StorageKey.openai_api_key].trim() : ''
      const shouldWriteLegacyKey = Boolean(legacyKey && !existingLocalApiKey)

      let syncPhase1Written = false
      let syncPhase2Committed = false
      try {
        // Step 1: Commit ALL local state first so a local/credential error NEVER touches chrome.storage.sync
        await chrome.storage.local.set({
          [StorageKey.context]: nextContexts,
          [StorageKey.context_tombstones]: nextTombstones,
          [StorageKey.known_mutations]: nextMutations,
          [StorageKey.inferred_known_mutations]: {},
          [StorageKey.pending_sync_flips]: {},
          [StorageKey.last_committed_unindexed]: knownSyncPlan.finalUnindexedWords,
          [StorageKey.context_update_timestamp]: restoreTime
        })
        if (shouldWriteLegacyKey) {
          await chrome.storage.local.set({ [StorageKey.openai_api_key]: legacyKey })
        }

        // Step 2 (Phase 1): Write uncommitted bitmaps/shards/staged ops & remove obsolete shards
        if (Object.keys(phase1Write).length > 0) {
          recordProjectionWrites(phase1Write, phase1Remove)
          await chrome.storage.sync.set(phase1Write)
          syncPhase1Written = true
        }
        if (phase1Remove.length > 0) {
          await chrome.storage.sync.remove(phase1Remove)
        }

        // Step 3 (Phase 2): Commit marker + settings_v2 (ONLY after all Phase 1 writes & removals succeeded)
        recordProjectionWrites(phase2Commit)
        await chrome.storage.sync.set(phase2Commit)
        syncPhase2Committed = true
        const committedTxId = phase2Commit[StorageKey.known_sync_commit]?.txId
        if (typeof committedTxId === 'string' && committedTxId) {
          await chrome.storage.local.set({ [StorageKey.last_applied_commit_tx]: committedTxId })
        }

        setSettings(sanitizedSettings)
      } catch (err) {
        if (syncPhase1Written || syncPhase2Committed) {
          try {
            const rollbackSyncSet: Record<string, any> = {}
            const rollbackSyncRemove: string[] = []
            for (const key of touchedSyncKeys) {
              if (Object.prototype.hasOwnProperty.call(prevSync, key)) {
                rollbackSyncSet[key] = prevSync[key]
              } else {
                rollbackSyncRemove.push(key)
              }
            }
            recordProjectionWrites(rollbackSyncSet, rollbackSyncRemove)
            if (Object.keys(rollbackSyncSet).length > 0) {
              await chrome.storage.sync.set(rollbackSyncSet)
            }
            if (rollbackSyncRemove.length > 0) {
              await chrome.storage.sync.remove(rollbackSyncRemove)
            }
          } catch (rollbackSyncErr) {
            console.error('[backup] sync rollback failed after restore error:', rollbackSyncErr)
          }
        }

        try {
          const rollbackLocalSet: Record<string, any> = {}
          const rollbackLocalRemove: string[] = []
          for (const key of touchedLocalKeys) {
            if (Object.prototype.hasOwnProperty.call(prevLocal, key)) {
              rollbackLocalSet[key] = prevLocal[key]
            } else {
              rollbackLocalRemove.push(key)
            }
          }
          if (Object.keys(rollbackLocalSet).length > 0) {
            await chrome.storage.local.set(rollbackLocalSet)
          }
          if (rollbackLocalRemove.length > 0) {
            await chrome.storage.local.remove(rollbackLocalRemove)
          }
        } catch (rollbackLocalErr) {
          console.error('[backup] local rollback failed after restore error:', rollbackLocalErr)
        }
        setSettings(prevSettingsSignal)
        throw err
      }

      return targetKnown
    })
  )
}

export async function getBackupData(): Promise<BackupData> {
  const locals = await chrome.storage.local.get([
    StorageKey.context,
    StorageKey.context_update_timestamp,
    StorageKey.known_mutations,
    StorageKey.context_tombstones
  ])
  const syncs = await chrome.storage.sync.get([StorageKey.knwon_update_timestamp])
  const knowns = await getAllKnownSync()
  const { settings: sanitizedSettings, updatedAt: settingsUpdateTimestamp } = await readSyncedSettingsWithTimestamp()
  const sanitizedContexts = sanitizeContextsForExport(cleanupContexts(locals[StorageKey.context] || {}, knowns))
  const sanitizedTombstones = sanitizeTombstones(locals[StorageKey.context_tombstones])

  return {
    [StorageKey.known]: knowns,
    [StorageKey.settings]: sanitizedSettings,
    [StorageKey.context]: sanitizedContexts,
    [StorageKey.knwon_update_timestamp]: syncs[StorageKey.knwon_update_timestamp] ?? 0,
    [StorageKey.settings_update_timestamp]: settingsUpdateTimestamp,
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
